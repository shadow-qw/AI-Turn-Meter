const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const vscode = require('vscode');

function readDaemonToken() {
  try {
    const envTok = process.env.AI_TURN_METER_TOKEN;
    if (typeof envTok === 'string' && envTok.trim()) return envTok.trim();
    const stateDir =
      process.env.AI_TURN_METER_STATE_DIR || path.join(os.homedir(), '.local', 'share', 'ai-turn-meter');
    const tokPath = path.join(stateDir, 'daemon.token');
    if (!fs.existsSync(tokPath)) return null;
    const raw = fs.readFileSync(tokPath, 'utf8').trim();
    return raw || null;
  } catch {
    return null;
  }
}

function isLoopbackHostname(hostname) {
  const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  return h === '127.0.0.1' || h === 'localhost' || h === '::1';
}

function authHeaders(parsedUrl) {
  if (!parsedUrl || !isLoopbackHostname(parsedUrl.hostname)) {
    return {};
  }
  const tok = readDaemonToken();
  return tok ? { 'x-atm-token': tok } : {};
}

function detectHostTool(appName) {
  const low = String(appName || '').toLowerCase();
  if (low.includes('cursor')) return 'cursor';
  if (low.includes('codebuddy')) return 'codebuddy';
  if (low.includes('devin')) return 'devin';
  if (low.includes('antigravity')) return 'antigravity';
  return null;
}

function fmtTokens(n) {
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return 'N/A';
  if (n < 1000) return String(Math.round(n));
  if (n < 999_950) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`;
  if (n < 999_995_000) return `${(n / 1_000_000).toFixed(2).replace(/\.?0+$/, '')}M`;
  return `${(n / 1_000_000_000).toFixed(2).replace(/\.?0+$/, '')}B`;
}

function fmtTps(tps) {
  if (typeof tps !== 'number' || !Number.isFinite(tps) || tps <= 0) return 'N/A tok/s';
  const val = tps >= 100 ? Math.round(tps) : Number(tps.toFixed(1).replace(/\.0$/, ''));
  return `${val} tok/s`;
}

const MAX_HTTP_BODY_BYTES = 2 * 1024 * 1024;
const MAX_SSE_BUFFER_CHARS = 512 * 1024;

function httpGetJson(urlStr) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(urlStr);
    } catch (err) {
      reject(err);
      return;
    }
    const transport = parsed.protocol === 'https:' ? https : http;
    const req = transport.get(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: `${parsed.pathname}${parsed.search}`,
        headers: authHeaders(parsed),
        timeout: 1500,
      },
      (res) => {
        let body = '';
        let tooLarge = false;
        res.setEncoding('utf8');
        res.on('data', (c) => {
          if (tooLarge) return;
          if (body.length + c.length > MAX_HTTP_BODY_BYTES) {
            tooLarge = true;
            req.destroy(new Error('response body too large'));
            return;
          }
          body += c;
        });
        res.on('end', () => {
          if (tooLarge) return;
          if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}`));
          try {
            resolve(JSON.parse(body));
          } catch (err) {
            reject(err);
          }
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy(new Error('timeout'));
    });
  });
}

function buildTooltip(turn) {
  const md = new vscode.MarkdownString(undefined, true);
  md.isTrusted = false;
  if (!turn) {
    md.appendMarkdown('**AI Turn Meter**\n\n等待本窗口完成首轮对话。');
    return md;
  }

  const cacheRate =
    turn.cacheRatePct !== null && turn.cacheRatePct !== undefined
      ? `${Number(turn.cacheRatePct).toFixed(1).replace(/\.0$/, '')}%`
      : '--';
  const modelText = turn.model && turn.model !== 'unknown' ? turn.model : turn.toolLabel || turn.tool;

  md.appendMarkdown(`**${modelText}** · ${turn.callCount || 1} 次调用\n\n`);
  md.appendMarkdown(`| 输入 | 输出 | 缓存率 | 速度 |\n| :---: | :---: | :---: | :---: |\n| **${fmtTokens(turn.totalInputTokens)}** | **${fmtTokens(turn.outputTokens)}** | **${cacheRate}** | **${fmtTps(turn.tps)}** |\n`);
  if (turn.sessionTotal) {
    md.appendMarkdown(
      `\n---\n会话 (${turn.sessionTotal.turnCount} 轮)：输入 ${fmtTokens(turn.sessionTotal.totalInputTokens)} · 输出 ${fmtTokens(turn.sessionTotal.outputTokens)}`
    );
  }
  return md;
}

function activate(context) {
  const statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusItem.command = 'aiTurnMeter.showRecent';
  statusItem.text = '$(pulse) 等待首轮回复';
  statusItem.tooltip = buildTooltip(null);
  statusItem.show();
  context.subscriptions.push(statusItem);

  const POLL_CONNECTED_MS = 30_000;
  const POLL_DISCONNECTED_MS = 5_000;
  const SSE_REFRESH_DEBOUNCE_MS = 300;
  const SSE_RECONNECT_BASE_MS = 3_000;
  const SSE_RECONNECT_MAX_MS = 30_000;
  const SSE_WATCHDOG_MS = 45_000;

  let sseReq = null;
  let sseGeneration = 0;
  let sseConnected = false;
  let reconnectAttempts = 0;
  let reconnectTimer = null;
  let sseWatchdogTimer = null;
  let refreshDebounceTimer = null;
  let pollTimer = null;
  let refreshSeq = 0;
  let currentPollIntervalMs = 0;
  let disposed = false;

  function clearSseWatchdog() {
    if (sseWatchdogTimer) {
      clearTimeout(sseWatchdogTimer);
      sseWatchdogTimer = null;
    }
  }

  function resetSseWatchdog(gen, req) {
    clearSseWatchdog();
    sseWatchdogTimer = setTimeout(() => {
      sseWatchdogTimer = null;
      if (disposed || gen !== sseGeneration) return;
      try {
        req.destroy(new Error('sse keepalive timeout'));
      } catch {}
      handleSseDisconnect(gen);
    }, SSE_WATCHDOG_MS);
  }

  function getConfig() {
    const cfg = vscode.workspace.getConfiguration('aiTurnMeter');
    const baseUrl = String(cfg.get('daemonUrl') || 'http://127.0.0.1:47831').replace(/\/$/, '');
    const filter = String(cfg.get('toolFilter') || 'auto');
    const tool = filter === 'auto' ? detectHostTool(vscode.env.appName) : filter;
    const rawWsPath = vscode.workspace.workspaceFolders?.[0]?.uri?.fsPath || '';
    const workspacePath = rawWsPath.length > 1 ? rawWsPath.replace(/\/+$/, '') : rawWsPath;
    const workspaceHash = workspacePath
      ? crypto.createHash('md5').update(workspacePath).digest('hex')
      : '';
    return { baseUrl, tool, workspacePath, workspaceHash };
  }

  function renderTurn(turn, disabled = false) {
    if (disposed) return;
    if (disabled) {
      statusItem.hide();
      return;
    }
    statusItem.show();
    if (!turn) {
      statusItem.text = '$(pulse) 等待首轮回复';
      statusItem.tooltip = buildTooltip(null);
      return;
    }
    statusItem.text = `$(pulse) ${turn.inlineText}`;
    statusItem.tooltip = buildTooltip(turn);
  }

  async function refreshOnce() {
    if (disposed) return;
    const seq = ++refreshSeq;
    const { baseUrl, tool, workspacePath, workspaceHash } = getConfig();
    const qs = new URLSearchParams();
    if (tool) qs.set('tool', tool);
    if (workspacePath) qs.set('workspace', workspacePath);
    if (workspaceHash) qs.set('workspaceHash', workspaceHash);
    try {
      const data = await httpGetJson(`${baseUrl}/v1/match?${qs.toString()}`);
      if (disposed || seq !== refreshSeq) return;
      renderTurn(data.turn || null, Boolean(data.disabled));
    } catch {
      if (disposed || seq !== refreshSeq) return;
      statusItem.show();
      statusItem.text = '$(pulse) Daemon 未连接';
      statusItem.tooltip = `无法连接本机 ${baseUrl}`;
    }
  }

  function updatePollInterval() {
    if (disposed) return;
    const targetMs = sseConnected ? POLL_CONNECTED_MS : POLL_DISCONNECTED_MS;
    if (pollTimer && currentPollIntervalMs === targetMs) return;
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    currentPollIntervalMs = targetMs;
    pollTimer = setInterval(() => refreshOnce().catch(() => {}), targetMs);
  }

  function scheduleDebouncedRefresh() {
    if (disposed) return;
    if (refreshDebounceTimer) clearTimeout(refreshDebounceTimer);
    refreshDebounceTimer = setTimeout(() => {
      refreshDebounceTimer = null;
      if (!disposed) refreshOnce().catch(() => {});
    }, SSE_REFRESH_DEBOUNCE_MS);
  }

  function handleSseDisconnect(gen) {
    if (disposed || gen !== sseGeneration) return;
    clearSseWatchdog();
    sseConnected = false;
    updatePollInterval();
    scheduleReconnect(gen);
  }

  function connectSse() {
    if (disposed) return;
    const gen = ++sseGeneration;
    clearSseWatchdog();
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    sseConnected = false;
    updatePollInterval();
    if (sseReq) {
      const prevReq = sseReq;
      sseReq = null;
      try {
        prevReq.destroy();
      } catch {}
    }
    const { baseUrl } = getConfig();
    try {
      const parsed = new URL(`${baseUrl}/events`);
      const transport = parsed.protocol === 'https:' ? https : http;
      let responseReceived = false;
      const req = transport.get(
        {
          hostname: parsed.hostname,
          port: parsed.port,
          path: `${parsed.pathname}${parsed.search}`,
          headers: authHeaders(parsed),
        },
        (res) => {
          responseReceived = true;
          if (disposed || gen !== sseGeneration) {
            res.resume();
            return;
          }
          if (res.statusCode !== 200) {
            res.resume();
            handleSseDisconnect(gen);
            return;
          }
          reconnectAttempts = 0;
          sseConnected = true;
          updatePollInterval();
          resetSseWatchdog(gen, req);
          let buf = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            if (disposed || gen !== sseGeneration) return;
            resetSseWatchdog(gen, req);
            buf += chunk;
            if (buf.length > MAX_SSE_BUFFER_CHARS) {
              buf = '';
              req.destroy(new Error('sse buffer overflow'));
              handleSseDisconnect(gen);
              return;
            }
            const parts = buf.split(/\r?\n\r?\n/);
            buf = parts.pop() || '';
            let shouldRefresh = false;
            for (const part of parts) {
              if (part.includes('event: state') || part.includes('event: turn')) {
                shouldRefresh = true;
              }
            }
            if (shouldRefresh) {
              scheduleDebouncedRefresh();
            }
          });
          res.on('end', () => handleSseDisconnect(gen));
          res.on('close', () => handleSseDisconnect(gen));
          res.on('error', () => handleSseDisconnect(gen));
        }
      );
      sseReq = req;
      req.on('error', () => handleSseDisconnect(gen));
      req.on('close', () => {
        if (!responseReceived) handleSseDisconnect(gen);
      });
    } catch {
      handleSseDisconnect(gen);
    }
  }

  function scheduleReconnect(gen) {
    if (disposed || gen !== sseGeneration || reconnectTimer) return;
    const baseDelay = Math.min(SSE_RECONNECT_MAX_MS, SSE_RECONNECT_BASE_MS * 2 ** Math.min(reconnectAttempts, 4));
    reconnectAttempts += 1;
    const delayMs = Math.round(baseDelay * (0.85 + Math.random() * 0.3));
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (disposed || gen !== sseGeneration) return;
      refreshOnce().catch(() => {});
      connectSse();
    }, delayMs);
  }

  context.subscriptions.push(
    vscode.commands.registerCommand('aiTurnMeter.refresh', () => {
      refreshOnce().catch(() => {});
    }),
    vscode.commands.registerCommand('aiTurnMeter.showRecent', async () => {
      const { baseUrl, tool } = getConfig();
      try {
        const qs = new URLSearchParams({ limit: '15' });
        if (tool) qs.set('tool', tool);
        qs.set('excludeCloud', '1');
        const data = await httpGetJson(`${baseUrl}/v1/turns?${qs.toString()}`);
        const turns = (Array.isArray(data.turns) ? data.turns : []).filter(
          (t) => t && t.host !== 'cursor-cloud'
        );
        if (turns.length === 0) {
          vscode.window.showInformationMessage('AI Turn Meter: 暂无记录，等待新一轮对话完成。');
          return;
        }
        const items = turns.map((t) => ({
          label: `${t.toolLabel || t.tool} · ${t.inlineText}`,
          description: [
            t.model && t.model !== 'unknown' ? t.model : null,
            typeof t.completedAtMs === 'number' && Number.isFinite(t.completedAtMs)
              ? new Date(t.completedAtMs).toLocaleTimeString()
              : null,
          ]
            .filter(Boolean)
            .join(' · '),
          detail: `新 ${fmtTokens(t.uncachedInputTokens)} · 缓存 ${fmtTokens(t.cacheReadTokens)}${t.tpsMethodLabel ? ` · ${t.tpsMethodLabel}` : ''}${t.sessionTotal ? ` · 会话(${t.sessionTotal.turnCount}轮): 输入 ${fmtTokens(t.sessionTotal.totalInputTokens)} / 输出 ${fmtTokens(t.sessionTotal.outputTokens)}` : ''}`,
        }));
        await vscode.window.showQuickPick(items, {
          title: 'AI Turn Meter — 最近轮次明细',
          placeHolder: '按 Esc 关闭',
        });
      } catch {
        vscode.window.showWarningMessage(`AI Turn Meter: 无法连接本机 Daemon (${baseUrl})`);
      }
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('aiTurnMeter')) {
        refreshOnce().catch(() => {});
        connectSse();
      }
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      refreshOnce().catch(() => {});
    })
  );

  refreshOnce().catch(() => {});
  connectSse();

  context.subscriptions.push({
    dispose() {
      disposed = true;
      sseGeneration += 1;
      sseConnected = false;
      clearSseWatchdog();
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (refreshDebounceTimer) {
        clearTimeout(refreshDebounceTimer);
        refreshDebounceTimer = null;
      }
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      try {
        sseReq?.destroy();
      } catch {}
      sseReq = null;
    },
  });
}

function deactivate() {}

module.exports = { activate, deactivate, isLoopbackHostname, authHeaders, fmtTokens };
