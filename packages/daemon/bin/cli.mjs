#!/usr/bin/env node
/**
 * Unified CLI for Wick (formerly AI Turn Meter):
 *   ai-turn-meter status
 *   ai-turn-meter cost [--days=1|7|30|all] [--tool=<tool>] [--json]
 *   ai-turn-meter doctor
 *   ai-turn-meter install [--dry-run] [--no-link] [--no-daemon]
 *   ai-turn-meter uninstall [--dry-run]
 *   ai-turn-meter open <codex|cursor|codebuddy|antigravity|devin|all>
 *   ai-turn-meter ssh-info [host]
 *   ai-turn-meter ssh-apply <host> [--remote]
 *   ai-turn-meter app-autostart <enable|disable|status>
 *   ai-turn-meter daemon [--port=47831] [--once] [--json]
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  APP_SPECS,
  DEFAULT_DAEMON_PORT,
  hasAppHelpersRunning,
  inspectAppsStatusAsync,
  isAppRunning,
  isCdpHttpReady,
  isPortListening,
  readActivePort,
  readRunningProcessArgs,
  resolveAppPaths,
} from '../src/apps.mjs';
import { formatTokens, formatTps } from '../src/format.mjs';
import { buildDefaultToolFlags, TOOL_KEYS } from '../src/tools.mjs';
import { AUTH_TOKEN_HEADER, defaultTokenPath, readDaemonToken, readIngestToken } from '../src/auth.mjs';

function cliAuthHeaders() {
  const token = readDaemonToken();
  return token ? { [AUTH_TOKEN_HEADER]: token } : {};
}
import { normalizeProxyUrl, resolveClaudeProxyConfig } from '../src/net.mjs';
import {
  applyLocalSshConfig,
  applyRemoteCursorHooks,
  buildRemoteHooksConfig,
  buildRemoteSshOneLiner,
  buildRemoteToolSetup,
  inspectClaudeStatusline,
  installAll,
  installClaudeStatusline,
  installLaunchAgent,
  isAppAutostartEnabled,
  needsExperimentalSqliteFlag,
  resolveInstalledAppExe,
  resolvePackageRoot,
  runDoctor,
  setAppAutostart,
  uninstallAll,
  uninstallClaudeStatusline,
  uninstallLaunchAgent,
} from '../src/installer.mjs';
import { readStdinJson, renderStatusline } from '../src/statusline.mjs';

const PORT = DEFAULT_DAEMON_PORT;

function ensureSqliteRuntime() {
  const hasSqliteFlag =
    process.execArgv.includes('--experimental-sqlite') ||
    String(process.env.NODE_OPTIONS || '').includes('--experimental-sqlite');
  if (
    needsExperimentalSqliteFlag(process.versions.node) &&
    !hasSqliteFlag &&
    process.env.AI_TURN_METER_SQLITE_REEXEC !== '1'
  ) {
    const res = spawnSync(
      process.execPath,
      ['--experimental-sqlite', '--disable-warning=ExperimentalWarning', ...process.execArgv, ...process.argv.slice(1)],
      {
        stdio: 'inherit',
        env: { ...process.env, AI_TURN_METER_SQLITE_REEXEC: '1' },
      }
    );
    process.exit(res.status ?? 1);
  }
}

function getPkgVersion() {
  try {
    const pkg = JSON.parse(readFileSync(join(resolvePackageRoot(), 'package.json'), 'utf8'));
    return pkg.version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

export function readFlagValue(flags, prefix) {
  const f = Array.isArray(flags) ? flags.find((a) => typeof a === 'string' && a.startsWith(prefix)) : null;
  return f ? f.slice(prefix.length) : null;
}

export function parseDaemonPortFlag(flags, fallbackPort = PORT) {
  const raw = readFlagValue(flags, '--port=');
  if (raw === null) return fallbackPort;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) return null;
  return parsed;
}

function readLocalPublicConfig() {
  const toolKeys = TOOL_KEYS;
  const defaultProxy = resolveClaudeProxyConfig({});
  const defaults = {
    enabled: true,
    tools: buildDefaultToolFlags(true),
    inlineEnabled: true,
    inlineTools: buildDefaultToolFlags(true),
    hasCursorCookie: false,
    hasClaudeCookie: false,
    claudeProxyUrl: null,
    effectiveClaudeProxyUrl: defaultProxy.proxyUrl || null,
    claudeProxySource: defaultProxy.source,
    claudeQuotaEnabled: false,
  };
  try {
    const cfgPath = join(dirname(defaultTokenPath()), 'config.json');
    if (!existsSync(cfgPath)) return defaults;
    const raw = JSON.parse(readFileSync(cfgPath, 'utf8'));
    const tools = { ...defaults.tools };
    const inlineTools = { ...defaults.inlineTools };
    for (const k of toolKeys) {
      if (typeof raw?.tools?.[k] === 'boolean') tools[k] = raw.tools[k];
      if (typeof raw?.inlineTools?.[k] === 'boolean') inlineTools[k] = raw.inlineTools[k];
    }
    if (raw?.tools && typeof raw.tools === 'object') {
      for (const [k, v] of Object.entries(raw.tools)) {
        if (typeof k === 'string' && k.startsWith('ext:') && typeof v === 'boolean') {
          tools[k] = v;
        }
      }
    }
    const cookie = typeof raw?.cursorCookie === 'string' ? raw.cursorCookie.trim() : '';
    const claudeCookie = typeof raw?.claudeCookie === 'string' ? raw.claudeCookie.trim() : '';
    const claudeProxyUrl = normalizeProxyUrl(raw?.claudeProxyUrl);
    const claudeProxy = resolveClaudeProxyConfig({ claudeProxyUrl });
    return {
      enabled: typeof raw?.enabled === 'boolean' ? raw.enabled : true,
      tools,
      inlineEnabled: typeof raw?.inlineEnabled === 'boolean' ? raw.inlineEnabled : true,
      inlineTools,
      hasCursorCookie: Boolean(cookie),
      hasClaudeCookie: Boolean(claudeCookie),
      claudeProxyUrl: claudeProxyUrl || null,
      effectiveClaudeProxyUrl: claudeProxy.proxyUrl || null,
      claudeProxySource: claudeProxy.source,
      claudeQuotaEnabled: raw?.claudeQuotaEnabled === true,
    };
  } catch {
    return defaults;
  }
}

function printHelp() {
  console.log(`wick (ai-turn-meter) v${getPkgVersion()}

Usage:
  wick [status]                         查看后台守护进程、CDP 与各客户端最近一轮指标
  wick providers [import|remove|auth]   管理本地外部数据源插件（列表、导入 .mjs、移除或配置凭证）
  wick cost [--days=7]                  查看今日/本周/历史 Token 用量与 API 等效费用估算
  wick search [--q=...]                 检索历史轮次（支持 --tool= --model= --workspace= --from= --to= --limit=）
  wick statusline [--format=]           输出单行终端状态栏（支持 Claude Code stdin JSON 及 --install-claude）
  wick mcp                              以只读 stdio MCP Server 模式运行
  wick pricing [--refresh]              查看定价源状态、未定价模型与 custom-pricing.json 路径
  wick export [--format=csv]            导出数据（--granularity=daily|sessions|turns --days=30 --out=path）
  wick receipt [--date=...]             打印超市小票风每日账单（支持 --scope=day|week|month --group=model|tool|project --currency=both|usd|cny --rate=7 --svg=out.svg）
  wick fingerprint [--target=codex|claude|codebuddy|cursor|<id>] [--model=.]  通过 lm.ikale.io 指纹引擎发送 3 次请求检测模型真伪
  wick doctor                           检查 Node、LaunchAgent、Cursor Hooks、Claude 插件、VSIX 与 CDP 状态
  wick install                          安装或更新 LaunchAgent、Cursor Hooks、Claude 插件、VSIX 与 CLI 软链
    --dry-run                           仅预览安装步骤，不写入文件
    --no-link                           跳过 ~/.local/bin/{ai-turn-meter,wick} 软链
    --no-daemon                         跳过 LaunchAgent 注册与拉起
  wick uninstall [--dry-run]            卸载 LaunchAgent、VSIX、Cursor Hooks、Claude 插件与 CLI 软链
  wick open <target|all>                带调试口打开客户端，可用 --no-restart 保留正在运行的实例
  wick dock-launcher <target>           创建或定位 Antigravity、Cursor、Devin 的程序坞启动器
  wick open <target...|all> --pending   批量重开已运行、启用消息旁 TPS 且尚未接入的客户端
  wick ssh-info [host]                  输出 Remote-SSH 所需的 RemoteForward、Cursor/Claude/Codex 配置命令 (--tool=)
  wick ssh-apply <host>                 一键将 RemoteForward 写入本机 ~/.ssh/config（加 --remote 同步写远端）
  wick app-autostart <action>           管理菜单栏应用开机自启 (enable|disable|status)
  wick daemon [--port=47831]            在前台直接启动守护进程
  wick daemon --once [--json]           启动一次并输出状态后退出（--json 时 stdout 只保留 JSON）

Note: \`ai-turn-meter\` remains available as a full compatibility alias.`);
}

async function cmdStatus(jsonMode = false) {
  let snapshot = null;
  try {
    const res = await fetch(`http://127.0.0.1:${PORT}/v1/apps?refresh=1`, { signal: AbortSignal.timeout(4000), headers: cliAuthHeaders() });
    if (res.ok) snapshot = await res.json();
  } catch {}
  let state = snapshot?.state ?? null;
  if (!snapshot) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/v1/state`, { signal: AbortSignal.timeout(1500), headers: cliAuthHeaders() });
      if (res.ok) state = await res.json();
    } catch {}
  }
  const online = Boolean(snapshot?.online || state);
  const apps = snapshot?.apps ?? await inspectAppsStatusAsync({ byTool: state?.byTool });

  if (jsonMode) {
    const config = state?.config || readLocalPublicConfig();
    console.log(
      JSON.stringify({
        version: getPkgVersion(),
        port: PORT,
        online,
        config,
        apps,
        externalProviders: snapshot?.externalProviders ?? null,
        providersDir: snapshot?.providersDir ?? null,
        state,
      })
    );
    return;
  }

  if (!online) {
    console.error(`Daemon offline (http://127.0.0.1:${PORT})`);
    process.exit(1);
  }
  console.log(`Daemon: online (http://127.0.0.1:${PORT})`);
  for (const [key, app] of Object.entries(apps)) {
    const cdpLabel = !app.installed
      ? '未安装'
      : APP_SPECS[key]?.supportsCdp === false
        ? '免CDP'
        : app.cdpPort
          ? `CDP:${app.cdpPort}`
          : key === 'antigravity'
            ? 'CDP未检测到'
            : 'CDP未启用';
    const t = app.latestTurn;
    const counts = app.inlinePages?.map(p => p ? `${p.mountedCount}/${p.replyCount}` : '待确认').join('、');
    console.log(`- ${key.padEnd(11)} [${cdpLabel}${counts ? ` · 胶囊/回复栏 ${counts}` : ''}]  ${t ? `${t.model} | ${t.inlineText}` : '暂无记录'}`);
  }
}

export function formatDoctorReport(report, cliVersion = getPkgVersion()) {
  const mark = (ok) => (ok ? 'OK  ' : 'FAIL');
  const resolvedCliVersion = report.cliVersion || cliVersion;
  const lines = [];
  lines.push(`Wick v${resolvedCliVersion} Doctor`);
  lines.push(`- [${mark(report.node.ok)}] Node.js v${report.node.version} (node:sqlite=${report.node.sqlite})`);

  const daemonVersion = report.daemon?.version || null;
  const daemonMismatch = Boolean(
    report.daemon?.ok &&
      (report.daemonVersionMismatch ?? daemonVersion !== resolvedCliVersion)
  );
  const daemonMark = !report.daemon?.ok ? 'FAIL' : daemonMismatch ? 'WARN' : 'OK  ';
  const daemonDetail = report.daemon?.pid
    ? ` (pid ${report.daemon.pid}${daemonVersion ? `, v${daemonVersion}` : ''})`
    : daemonVersion
      ? ` (v${daemonVersion})`
      : '';
  const daemonWarnSuffix = daemonMismatch
    ? ` [版本不一致: CLI v${resolvedCliVersion}，请运行 ai-turn-meter install 更新]`
    : '';
  lines.push(
    `- [${daemonMark}] Daemon http://127.0.0.1:${report.daemon.port}${daemonDetail}${daemonWarnSuffix}`
  );

  const laReady = Boolean(report.launchAgent?.plistExists && report.launchAgent?.launchAgentLoaded);
  const laRootDrift = Boolean(
    laReady && !report.launchAgent?.pointsToCurrentRoot && !report.launchAgent?.managedByApp
  );
  const laMark = !laReady ? 'FAIL' : laRootDrift ? 'WARN' : 'OK  ';
  const laWarnSuffix = laRootDrift
    ? ` [指向其他路径: ${report.launchAgent.programDaemonPath || 'unknown'}，非当前 ${report.packageRoot || ''}]`
    : '';
  lines.push(`- [${laMark}] LaunchAgent (${report.launchAgent.plistPath})${laWarnSuffix}`);

  lines.push(
    `- [${mark(report.cursorHooks.validVersion && report.cursorHooks.configured)}] Cursor Hooks (${report.cursorHooks.path}, versionOk=${report.cursorHooks.validVersion})`
  );
  for (const item of report.claudePlugin || []) {
    let pluginMark;
    let detail;
    if (!item.configRootExists) {
      pluginMark = 'SKIP';
      detail = '未安装 Claude';
    } else if (!item.sourceAvailable) {
      pluginMark = 'SKIP';
      detail = '当前包不含插件';
    } else if (!item.installed) {
      if (report.claudePluginEnabled === false) {
        pluginMark = 'SKIP';
        detail = '已在设置中关闭';
      } else {
        pluginMark = 'FAIL';
        detail = '未安装，请运行 ai-turn-meter install';
      }
    } else if (!item.managed) {
      pluginMark = 'WARN';
      detail = '目录存在但非 ai-turn-meter 安装，未接管';
    } else if (item.packageVersion && item.packageVersion !== resolvedCliVersion) {
      pluginMark = 'WARN';
      detail = `v${item.packageVersion} (CLI:${resolvedCliVersion}，请运行 ai-turn-meter install 更新)`;
    } else {
      pluginMark = 'OK  ';
      detail = item.packageVersion ? `v${item.packageVersion}` : '已安装';
    }
    lines.push(`- [${pluginMark}] Claude 插件 ${item.name} (${item.path} | ${detail})`);
  }
  for (const [key, app] of Object.entries(report.apps || {})) {
    const parts = [app.installed ? app.appPath : '未安装'];
    let appMark = app.installed ? 'INFO' : 'SKIP';
    if (app.installed) {
      parts.push(
        APP_SPECS[key]?.supportsCdp === false
          ? '免CDP'
          : app.cdpPort
            ? `CDP:${app.cdpPort}`
            : 'CDP未启用'
      );
      if (key === 'cursor' || key === 'codebuddy') {
        const vsixMismatch = Boolean(
          app.vsixVersionMismatch ?? (app.vsixVersion && app.vsixVersion !== resolvedCliVersion)
        );
        if (vsixMismatch) {
          appMark = 'WARN';
          parts.push(`VSIX:${app.vsixVersion} (CLI:${resolvedCliVersion}，请运行 ai-turn-meter install 更新)`);
        } else {
          parts.push(app.vsixVersion ? `VSIX:${app.vsixVersion}` : 'VSIX未安装');
        }
      }
    }
    lines.push(`- [${appMark}] ${key.padEnd(11)} ${parts.join(' | ')}`);
  }

  const cdpHealth = report.daemon?.cdp;
  if (cdpHealth && typeof cdpHealth === 'object' && Object.keys(cdpHealth).length > 0) {
    lines.push('- [INFO] CDP 内嵌注入');
    for (const [key, item] of Object.entries(cdpHealth)) {
      const pushes = Number(item?.pushAttempts) || 0;
      const pushFailures = Number(item?.pushFailures) || 0;
      const targetAttempts = Number(item?.targetAttempts) || 0;
      const targetFailures = Number(item?.targetFailures) || 0;
      const targets = Number(item?.lastTargetCount) || 0;
      const injected = Number(item?.injectedTargets) || 0;
      const watchersTotal = Number(item?.watchersTotal) || 0;
      const watchersOpen = Number(item?.watchersOpen) || 0;
      const failedRecently =
        typeof item?.lastFailureAtMs === 'number' &&
        (!item?.lastSuccessAtMs || item.lastFailureAtMs > item.lastSuccessAtMs);
      const mark = failedRecently || (targetAttempts > 0 && targetFailures >= targetAttempts) ? 'WARN' : pushes > 0 ? 'OK  ' : 'SKIP';
      const err = item?.lastError ? ` | 错误: ${item.lastError}` : '';
      lines.push(
        `  - [${mark}] ${key.padEnd(11)} pushes=${pushes} fail=${pushFailures} | targets=${injected}/${targets} targetFail=${targetFailures} | watchers=${watchersOpen}/${watchersTotal}${err}`
      );
    }
  }

  const sqliteHealth = report.daemon?.sqlite;
  if (sqliteHealth && typeof sqliteHealth === 'object' && sqliteHealth.operations) {
    lines.push('- [INFO] SQLite 同步操作');
    const preferred = [
      'upsertTurn',
      'upsertTurnsBatch',
      'syncFileTurns',
      'deleteTurns',
      'deleteTurnByUid',
      'ensureRollupsReady',
      'getState',
      'getUsageSummary',
      'getReceiptData',
      'getRecentSessions',
      'getRecentTurns',
    ];
    const names = [...new Set([...preferred, ...Object.keys(sqliteHealth.operations || {})])];
    for (const name of names) {
      const op = sqliteHealth.operations?.[name];
      if (!op || !op.calls) continue;
      const maxMs = Number(op.maxDurationMs) || 0;
      const avgMs = Number(op.avgDurationMs) || 0;
      const slowCalls = Number(op.slowCalls) || 0;
      const errors = Number(op.errors) || 0;
      const rows = Number(op.totalRows) || 0;
      const sqliteMark = errors > 0 || slowCalls > 0 || maxMs >= 100 ? 'WARN' : 'OK  ';
      const work = typeof op.workRuns === 'number' && op.workRuns !== op.calls ? ` work=${op.workRuns}` : '';
      lines.push(
        `  - [${sqliteMark}] ${name.padEnd(20)} calls=${op.calls}${work} rows=${rows} avg=${avgMs.toFixed(2)}ms max=${maxMs.toFixed(2)}ms slow=${slowCalls} errors=${errors}`
      );
    }
    const last = sqliteHealth.lastOperation;
    if (last?.name) {
      const lastMs = Number(last.durationMs) || 0;
      lines.push(`  - [INFO] last=${last.name} ${lastMs.toFixed(2)}ms rows=${last.rows ?? 0}`);
    }
  }

  const scanHealth = report.daemon?.adapters;
  if (scanHealth && typeof scanHealth === 'object' && Object.keys(scanHealth).length > 0) {
    lines.push('- [INFO] 数据源扫描');
    for (const [key, item] of Object.entries(scanHealth)) {
      const scanCount = Number(item?.scanCount) || 0;
      const errorCount = Number(item?.errorCount) || 0;
      const changed = typeof item?.lastChangedCount === 'number' ? `${item.lastChangedCount} 条变更` : '无变更计数';
      const fileParts = [];
      if (typeof item?.lastFilesParsed === 'number') fileParts.push(`parsed=${item.lastFilesParsed}`);
      if (typeof item?.lastFilesSkipped === 'number') fileParts.push(`skipped=${item.lastFilesSkipped}`);
      if (typeof item?.lastFilesFailed === 'number') fileParts.push(`failed=${item.lastFilesFailed}`);
      if (typeof item?.lastTurnsParsed === 'number') fileParts.push(`turns=${item.lastTurnsParsed}`);
      const files = fileParts.length > 0 ? ` | 文件 ${fileParts.join('/')}` : '';
      const errorFiles = Array.isArray(item?.lastErrorFiles) ? item.lastErrorFiles : [];
      const errorFileText = errorFiles.length > 0
        ? ` | 错误文件=${errorFiles.length}:${errorFiles.map((fp) => String(fp).split('/').pop()).join(',')}`
        : '';
      const running = item?.running ? '扫描中' : item?.lastSuccessAtMs ? '最近成功' : '尚未成功';
      const scanMark = item?.lastError ? 'WARN' : scanCount > 0 ? 'OK  ' : 'SKIP';
      const err = item?.lastError ? ` | 错误: ${item.lastError}` : '';
      lines.push(
        `  - [${scanMark}] ${key.padEnd(11)} scans=${scanCount} errors=${errorCount} | ${running} | ${changed}${files}${errorFileText}${err}`
      );
    }
  }
  return lines;
}

async function cmdDoctor(jsonMode = false) {
  const report = await runDoctor({ port: PORT });
  if (jsonMode) {
    console.log(JSON.stringify({ version: report.cliVersion || getPkgVersion(), ...report }));
    return;
  }
  for (const line of formatDoctorReport(report)) {
    console.log(line);
  }
}

const PROXY_ENV_VARS = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
];

const CA_CERT_ENV_VARS = [
  'SSL_CERT_FILE',
  'NODE_EXTRA_CA_CERTS',
  'CURL_CA_BUNDLE',
  'GIT_SSL_CAINFO',
  'GRPC_DEFAULT_SSL_ROOTS_FILE_PATH',
  'AWS_CA_BUNDLE',
  'PIP_CERT',
  'REQUESTS_CA_BUNDLE',
  'npm_config_cafile',
];

const TEMP_CA_VALUE_RE = /proxy_cert_|^\/(?:private\/)?(?:tmp|var\/folders)\//i;

export function buildCleanLaunchEnv(baseEnv = process.env) {
  const env = { ...baseEnv };
  delete env.AI_TURN_METER_STABLE_ROOT;
  delete env.AI_TURN_METER_NODE_BIN;
  delete env.AI_TURN_METER_MANAGED_BY;
  // Inherited from Electron-hosted CLIs (Devin/Cursor shells). It would make the launched
  // app binary behave like plain Node instead of Electron.
  delete env.ELECTRON_RUN_AS_NODE;
  for (const k of Object.keys(env)) {
    if (k.startsWith('ANTIGRAVITY_')) {
      delete env[k];
    }
  }
  for (const k of PROXY_ENV_VARS) {
    delete env[k];
  }
  for (const k of CA_CERT_ENV_VARS) {
    if (typeof env[k] === 'string' && TEMP_CA_VALUE_RE.test(env[k])) {
      delete env[k];
    }
  }
  return env;
}

const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function openSingleApp(
  target,
  {
    exitOnError = true,
    restartIfRunning = true,
    withInline = true,
    onlyPending = false,
    execFileSyncFn = execFileSync,
    resolveAppPathsFn = resolveAppPaths,
    readActivePortFn = readActivePort,
    isCdpHttpReadyFn = isCdpHttpReady,
    readRunningProcessArgsFn = readRunningProcessArgs,
    isAppRunningFn = isAppRunning,
    hasAppHelpersRunningFn = hasAppHelpersRunning,
    isPortListeningFn = isPortListening,
    sleepFn = sleepMs,
    baseEnv = process.env,
  } = {}
) {
  const fail = (message) => {
    console.error(message);
    if (exitOnError) process.exit(1);
    return false;
  };

  const baseSpec = Object.hasOwn(APP_SPECS, target) ? APP_SPECS[target] : null;
  if (!baseSpec) {
    return fail(`Unknown app "${target}". Choose: codex | claude | cursor | codebuddy | antigravity | devin | all`);
  }
  const spec = resolveAppPathsFn(baseSpec);
  if (!spec.installed || !spec.appPath) {
    if (onlyPending) return true;
    return fail(`Not installed: ${spec.bundleName}`);
  }
  const launchEnv = buildCleanLaunchEnv(baseEnv);
  const open = (args) => {
    try {
      execFileSyncFn('open', args, { env: launchEnv, timeout: 5000, stdio: ['ignore', 'ignore', 'pipe'] });
      return true;
    } catch {
      return fail(`无法打开 ${spec.name}`);
    }
  };
  if (spec.supportsCdp === false || !withInline) {
    if (onlyPending) return true;
    if (!open(['-a', spec.appPath])) return false;
    console.log(`Opened ${spec.name}`);
    return true;
  }
  let running = isAppRunningFn(spec);
  if (onlyPending && !running) return true;
  if (running && !restartIfRunning) return open(['-a', spec.appPath]);

  const activePort = readActivePortFn(spec);
  const hasReadyTarget = running && (
    (activePort && await isCdpHttpReadyFn(activePort)) ||
    (activePort && activePort !== spec.port && isPortListeningFn(spec.port) && await isCdpHttpReadyFn(spec.port))
  );
  if (hasReadyTarget) return onlyPending || open(['-a', spec.appPath]);

  if (activePort || isPortListeningFn(spec.port)) {
    if (!restartIfRunning) return open(['-a', spec.appPath]);
    return fail(`${spec.name} 的端口 ${activePort || spec.port} 正在监听，但暂未发现可用页面。请打开一个对话窗口后刷新状态。`);
  }

  // Re-check after probing: a client could have been opened or closed while discovery was running.
  running = isAppRunningFn(spec);
  if (onlyPending && !running) return true;
  if (running && !restartIfRunning) return open(['-a', spec.appPath]);
  const preservedArgs = running ? readRunningProcessArgsFn(spec) : [];

  if (running) {
    let quitErr = '';
    const deadline = Date.now() + 8000;
    try {
      execFileSyncFn('osascript', ['-e', `tell application "${spec.name}" to quit`], {
        encoding: 'utf8',
        stdio: ['ignore', 'ignore', 'pipe'],
        timeout: 8000,
      });
    } catch (e) {
      quitErr = String(e?.stderr || e?.message || '').trim();
    }
    while ((running = isAppRunningFn(spec)) && Date.now() < deadline) {
      await sleepFn(250);
    }
    if (running) {
      const hint = quitErr
        ? `（${quitErr.slice(0, 80)}）`
        : '（可能存在未保存文件、确认弹窗或系统未授权自动化退出）';
      return fail(
        `${spec.name} 未在 8 秒内退出${hint}，请先按 ⌘Q 手动退出 ${spec.name}，再重试开启`
      );
    }
    const helperDeadline = Date.now() + 2000;
    while (Date.now() < helperDeadline && hasAppHelpersRunningFn(spec)) {
      await sleepFn(150);
    }
    await sleepFn(250);
  }

  const launchArgs = [...preservedArgs, `--remote-debugging-port=${spec.port}`];
  const launchMode = onlyPending ? '-gna' : restartIfRunning ? '-na' : '-a';
  if (!open([launchMode, spec.appPath, '--args', ...launchArgs])) return false;

  const cdpDeadline = Date.now() + 10000;
  let ready = false;
  while (Date.now() < cdpDeadline) {
    if (isPortListeningFn(spec.port) && (await isCdpHttpReadyFn(spec.port))) {
      ready = true;
      break;
    }
    await sleepFn(250);
  }
  if (ready) {
    // Re-check after 1.6s so a background watchdog relaunch that drops `--remote-debugging-port` is caught honestly.
    await sleepFn(1600);
    ready = isPortListeningFn(spec.port) && (await isCdpHttpReadyFn(spec.port));
  }
  if (!ready) {
    const detail = isAppRunningFn(spec)
      ? `${spec.name} 已打开，但未找到可接入的对话页面。请打开对话窗口后刷新状态。`
      : `${spec.name} 未能带调试口启动（端口 ${spec.port}）`;
    return fail(detail);
  }

  console.log(`Launched ${spec.name} with CDP on 127.0.0.1:${spec.port}`);
  return true;
}

function inlineRequested(config, key) {
  return config.enabled !== false && config.inlineEnabled !== false &&
    config.tools?.[key] !== false && config.inlineTools?.[key] !== false;
}

export async function openPendingApps(targets, { config = readLocalPublicConfig(), openApp = openSingleApp } = {}) {
  let allOk = true;
  for (const key of new Set(targets)) {
    const spec = Object.hasOwn(APP_SPECS, key) ? APP_SPECS[key] : null;
    if (!spec || spec.supportsCdp === false || !inlineRequested(config, key)) continue;
    if (!await openApp(key, { exitOnError: false, onlyPending: true })) allOk = false;
  }
  return allOk;
}

async function cmdOpen(targets, flags) {
  const [target] = targets;
  if (flags.includes('--pending')) {
    if (!target) {
      console.error('请指定待接入客户端，或使用 ai-turn-meter open all --pending');
      process.exitCode = 1;
      return;
    }
    if (!await openPendingApps(target === 'all' ? Object.keys(APP_SPECS) : targets)) process.exitCode = 1;
    return;
  }
  const restartIfRunning = !flags.includes('--no-restart');
  const cfg = readLocalPublicConfig();
  if (target === 'all') {
    let allOk = true;
    for (const k of Object.keys(APP_SPECS)) {
      if (cfg.tools?.[k] === false) continue;
      if (APP_SPECS[k]?.supportsCdp === false) continue;
      if (resolveAppPaths(APP_SPECS[k]).installed) {
        const ok = await openSingleApp(k, { exitOnError: false, restartIfRunning,
          withInline: !flags.includes('--respect-settings') || inlineRequested(cfg, k) });
        if (!ok) allOk = false;
      }
    }
    if (!allOk) process.exit(1);
    return;
  }
  await openSingleApp(target, { restartIfRunning, withInline: !flags.includes('--respect-settings') || inlineRequested(cfg, target) });
}

function fmtUsd(val) {
  if (typeof val !== 'number' || !Number.isFinite(val)) return 'N/A';
  if (val === 0) return '$0.00';
  if (val < 0.01) return `$${val.toFixed(4)}`;
  return `$${val.toFixed(2)}`;
}

async function cmdCost(flags, jsonMode = false) {
  const rawDays = readFlagValue(flags, '--days=') ?? '7';
  const rawTool = readFlagValue(flags, '--tool=');
  const days = rawDays === 'all' || rawDays === '0' ? 0 : Math.max(1, Math.round(Number(rawDays) || 7));
  const tool = rawTool ? rawTool.trim() || null : null;

  let usage = null;
  try {
    const qs = new URLSearchParams({ days: String(days) });
    if (tool) qs.set('tool', tool);
    const res = await fetch(`http://127.0.0.1:${PORT}/v1/usage?${qs.toString()}`, {
      signal: AbortSignal.timeout(2000),
      headers: cliAuthHeaders(),
    });
    if (res.ok) usage = await res.json();
  } catch {}

  if (!usage) {
    ensureSqliteRuntime();
    const { TurnStore } = await import('../src/store.mjs');
    const { getAllQuotas } = await import('../src/quota.mjs');
    const store = new TurnStore(undefined, { allowIngestReset: false });
    try {
      const localCfg = readLocalPublicConfig();
      const quotasByTool = await getAllQuotas(Date.now(), {
        claudeProxyUrl: localCfg.claudeProxyUrl,
        claudeQuotaEnabled: localCfg.claudeQuotaEnabled === true,
      }).catch(() => null);
      usage = store.getUsageSummary({ days, tool, quotasByTool });
    } finally {
      store.close();
    }
  }

  if (jsonMode) {
    console.log(JSON.stringify(usage));
    return;
  }

  const rangeLabel = days === 0 ? '全部历史' : days === 1 ? '今日' : `近 ${days} 天`;
  const t = usage.totals;
  const cacheStr = t.cacheRatePct !== null && t.cacheRatePct !== undefined ? `${t.cacheRatePct}%` : '--';
  console.log(`Wick 用量与费用汇总（${rangeLabel}${tool ? ` · ${tool}` : ''}）`);
  console.log(
    `周期合计: ${t.turnCount} 轮 / ${t.callCount} 次调用 | 输入 ${formatTokens(t.totalInputTokens)} (缓存 ${cacheStr}) | 输出 ${formatTokens(t.outputTokens)} | 均速 ${formatTps(t.avgTps)}`
  );
  console.log(
    `费用估算: ${fmtUsd(t.estimatedCostUsd)}（缓存节省 ${fmtUsd(t.cacheSavingsUsd)}）${t.unpricedTurnCount > 0 ? ` | 未定价轮次: ${t.unpricedTurnCount}` : ''}`
  );
  if (days !== 1 && usage.today) {
    console.log(
      `今日快照: ${usage.today.turnCount} 轮 | 总计 ${formatTokens(usage.today.totalTokens)} | 估算 ${fmtUsd(usage.today.estimatedCostUsd)}`
    );
  }
  if (Array.isArray(usage.byTool) && usage.byTool.length > 0) {
    console.log('\n按客户端:');
    for (const row of usage.byTool) {
      const c = row.cacheRatePct !== null && row.cacheRatePct !== undefined ? `${row.cacheRatePct}%` : '--';
      console.log(
        `- ${row.toolLabel.padEnd(11)} ${String(row.sharePct).padStart(5)}% | 输入 ${formatTokens(row.totalInputTokens)} (${c}) | 输出 ${formatTokens(row.outputTokens)} | ${fmtUsd(row.estimatedCostUsd)}`
      );
    }
  }
  if (Array.isArray(usage.byModel) && usage.byModel.length > 0) {
    console.log('\nTop 模型:');
    for (const row of usage.byModel.slice(0, 12)) {
      const c = row.cacheRatePct !== null && row.cacheRatePct !== undefined ? `${row.cacheRatePct}%` : '--';
      console.log(
        `- [${row.toolLabel}] ${row.model} | ${row.turnCount}轮 | 输入 ${formatTokens(row.totalInputTokens)} (${c}) | 输出 ${formatTokens(row.outputTokens)} | ${formatTps(row.avgTps)} | ${fmtUsd(row.estimatedCostUsd)}`
      );
    }
  }
}

async function cmdReceipt(flags, jsonMode = false) {
  const getVal = (prefix) => {
    const f = flags.find((a) => a.startsWith(prefix));
    return f ? f.slice(prefix.length).trim() : '';
  };
  const date = getVal('--date=') || null;
  const scope = getVal('--scope=') || 'day';
  const tool = getVal('--tool=') || null;
  const groupBy = getVal('--group=') || getVal('--group-by=') || 'model';
  const currency = getVal('--currency=') || 'both';
  const rateRaw = Number(getVal('--rate='));
  const usdToCny = Number.isFinite(rateRaw) && rateRaw > 0 ? rateRaw : 7;
  const theme = getVal('--theme=') === 'dark' ? 'dark' : 'paper';
  const svgPath = getVal('--svg=') || null;
  const hideProjects = flags.includes('--hide-projects');

  let receipt = null;
  try {
    const qs = new URLSearchParams({ scope, groupBy });
    if (date) qs.set('date', date);
    if (tool) qs.set('tool', tool);
    const res = await fetch(`http://127.0.0.1:${PORT}/v1/receipt?${qs.toString()}`, {
      signal: AbortSignal.timeout(2500),
      headers: cliAuthHeaders(),
    });
    if (res.ok) receipt = await res.json();
  } catch {}

  if (!receipt) {
    ensureSqliteRuntime();
    const { TurnStore } = await import('../src/store.mjs');
    const store = new TurnStore(undefined, { allowIngestReset: false });
    try {
      receipt = store.getReceiptData({ date, scope, tool, groupBy });
    } finally {
      store.close();
    }
  }

  const { renderReceiptAscii, renderReceiptSvg } = await import('../src/receipt.mjs');
  if (svgPath) {
    const svg = renderReceiptSvg(receipt, { theme, currency, usdToCny, hideProjects });
    writeFileSync(svgPath, svg, 'utf8');
    if (!jsonMode) {
      console.log(`已导出热敏小票 SVG: ${svgPath}`);
    }
  }

  if (jsonMode) {
    console.log(JSON.stringify({ receipt, svgPath }));
    return;
  }
  console.log(renderReceiptAscii(receipt, { currency, usdToCny, hideProjects }));
}

export function formatFingerprintOutput(out) {
  const lines = [];
  const r = out?.run;
  if (!r) return lines;

  const pctStr = r.score !== null && r.score !== undefined ? ` (置信度 ${r.score}%)` : '';
  lines.push(`[${r.mode || 'lmfpd'}] ${r.targetName} | 结论: ${r.verdict}${pctStr}`);
  if (r.summary) {
    lines.push(`摘要: ${r.summary}`);
  }
  const candidates = Array.isArray(r.details?.candidates) ? r.details.candidates : [];
  if (candidates.length > 0) {
    lines.push('候选模型:');
    candidates.slice(0, 5).forEach((c, idx) => {
      const p =
        typeof c.probability === 'number' ? ` (${Math.round(c.probability * 100)}%)` : '';
      lines.push(`  ${idx + 1}. ${c.displayName || c.model}${p}`);
    });
  }
  const rounds = Array.isArray(r.details?.rounds) ? r.details.rounds : [];
  if (rounds.length > 0) {
    lines.push('3 次测试详情:');
    for (const rd of rounds) {
      if (rd.ok) {
        const lat = typeof rd.latencyMs === 'number' ? ` · ${rd.latencyMs}ms` : '';
        lines.push(`  第 ${rd.index} 次: ${rd.parsedCount}/${rd.expectedCount} 数字${lat}`);
      } else {
        lines.push(`  第 ${rd.index} 次: 失败 (${rd.error || '未知错误'})`);
      }
    }
  }
  return lines;
}


async function cmdSearch(flags, jsonMode = false) {
  const getVal = (prefix) => {
    const f = flags.find((a) => a.startsWith(prefix));
    return f ? f.slice(prefix.length).trim() : '';
  };
  const qs = new URLSearchParams();
  for (const [key, flag] of [['q', '--q='], ['tool', '--tool='], ['model', '--model='], ['workspace', '--workspace='], ['from', '--from='], ['to', '--to='], ['cursor', '--cursor=']]) {
    const v = getVal(flag);
    if (v) qs.set(key, v);
  }
  qs.set('limit', getVal('--limit=') || '30');
  const includeAutomation = flags.includes('--include-automation');
  if (includeAutomation) qs.set('includeAutomation', '1');
  let body = null;
  try {
    const res = await fetch(`http://127.0.0.1:${PORT}/v1/turns/search?${qs.toString()}`, {
      signal: AbortSignal.timeout(5000),
      headers: cliAuthHeaders(),
    });
    if (res.ok) body = await res.json();
  } catch {}
  if (!body) {
    ensureSqliteRuntime();
    const { TurnStore } = await import('../src/store.mjs');
    const parseMs = (raw) => {
      if (!raw) return null;
      const asNum = Number(raw);
      if (Number.isFinite(asNum) && asNum > 0) return asNum;
      const parsed = Date.parse(raw);
      return Number.isFinite(parsed) ? parsed : null;
    };
    const store = new TurnStore(undefined, { allowIngestReset: false });
    try {
      body = store.searchTurns({
        q: getVal('--q=') || null,
        tool: getVal('--tool=') || null,
        model: getVal('--model=') || null,
        workspace: getVal('--workspace=') || null,
        fromMs: parseMs(getVal('--from=')),
        toMs: parseMs(getVal('--to=')),
        limit: Number(qs.get('limit')) || 30,
        cursor: getVal('--cursor=') || null,
        includeAutomation,
      });
    } finally {
      store.close();
    }
  }
  if (jsonMode) {
    console.log(JSON.stringify(body, null, 2));
    return;
  }
  for (const t of body.turns || []) {
    const when = t.completedAtMs ? new Date(t.completedAtMs).toISOString().slice(0, 16).replace('T', ' ') : '-';
    const cost = typeof t.costUsd === 'number' ? ` $${t.costUsd.toFixed(4)}` : '';
    const ws = t.workspacePath ? ` ${t.workspacePath}` : '';
    console.log(`${when} [${t.tool}] ${t.model || '-'} in=${t.totalInputTokens ?? 0} out=${t.outputTokens ?? 0}${cost}${ws}`);
  }
  if (body.nextCursor) console.log(`-- 更多结果: 追加 --cursor=${body.nextCursor}`);
}


async function cmdStatusline(flags, jsonMode = false) {
  const getVal = (prefix) => {
    const f = flags.find((a) => a.startsWith(prefix));
    return f ? f.slice(prefix.length).trim() : '';
  };
  const format = getVal('--format=') || null;
  const tool = getVal('--tool=') || null;
  const force = flags.includes('--force');

  if (flags.includes('--mcp')) {
    await cmdMcp();
    return;
  }
  if (flags.includes('--install-claude')) {
    const status = installClaudeStatusline({ format, force });
    if (jsonMode) {
      console.log(JSON.stringify({ ok: true, ...status }));
    } else {
      console.log(`已写入 Claude Code statusLine (${status.settingsPath}):`);
      console.log(`  ${status.command}`);
    }
    return;
  }
  if (flags.includes('--uninstall-claude')) {
    const status = uninstallClaudeStatusline();
    if (jsonMode) {
      console.log(JSON.stringify({ ok: true, ...status }));
    } else {
      console.log(status.removed ? `已从 ${status.settingsPath} 移除 Wick statusLine` : '未发现由 Wick 管理的 statusLine 配置');
    }
    return;
  }
  if (flags.includes('--inspect-claude')) {
    const status = inspectClaudeStatusline();
    if (jsonMode) {
      console.log(JSON.stringify(status));
    } else {
      console.log(`${status.settingsPath}: installed=${status.installed} managed=${status.managed}${status.command ? ` cmd=${status.command}` : ''}`);
    }
    return;
  }

  const { readStdinJson, readStatuslineFastOffline, renderStatusline } = await import('../src/statusline.mjs');
  const stdinData = await readStdinJson();
  let usage = null;
  let latestTurn = null;
  try {
    const slQs = new URLSearchParams({ days: '1' });
    if (tool && tool !== 'all') slQs.set('tool', tool);
    const slRes = await fetch(`http://127.0.0.1:${PORT}/v1/statusline?${slQs.toString()}`, {
      signal: AbortSignal.timeout(600),
      headers: cliAuthHeaders(),
    });
    if (slRes.ok) {
      const slData = await slRes.json();
      if (slData?.usage) usage = slData.usage;
      if (slData?.latestTurn !== undefined) latestTurn = slData.latestTurn;
    }
  } catch {}
  if (!usage) {
    try {
      const qs = new URLSearchParams({ days: '1', quotas: '0' });
      const [usageRes, stateRes] = await Promise.all([
        fetch(`http://127.0.0.1:${PORT}/v1/usage?${qs.toString()}`, {
          signal: AbortSignal.timeout(1500),
          headers: cliAuthHeaders(),
        }),
        fetch(`http://127.0.0.1:${PORT}/v1/state?limit=1`, {
          signal: AbortSignal.timeout(1500),
          headers: cliAuthHeaders(),
        }).catch(() => null),
      ]);
      if (usageRes.ok) usage = await usageRes.json();
      if (stateRes?.ok) {
        const st = await stateRes.json();
        latestTurn = Array.isArray(st?.recent)
          ? st.recent[0] || null
          : Array.isArray(st?.turns)
            ? st.turns[0] || null
            : null;
      }
    } catch {}
  }
  if (!usage) {
    ensureSqliteRuntime();
    const fastOffline = await readStatuslineFastOffline();
    if (fastOffline?.usage) {
      usage = fastOffline.usage;
      latestTurn = fastOffline.latestTurn ?? null;
    } else {
      const { TurnStore } = await import('../src/store.mjs');
      const store = new TurnStore(undefined, { allowIngestReset: false });
      try {
        usage = store.getUsageSummary({ days: 1 });
        latestTurn = store.getRecentTurns(1)?.[0] || null;
      } finally {
        store.close();
      }
    }
  }
  const rendered = renderStatusline({ stdinData, usage, latestTurn, format, tool });
  if (jsonMode) {
    console.log(
      JSON.stringify({
        costUsd: rendered.todayCostUsd,
        turns: rendered.turns,
        outputTokens: rendered.outputTokens,
        quotaRemainingPct: rendered.quotaRemainingPct,
        vars: rendered.vars,
        text: rendered.text,
      })
    );
  } else {
    console.log(rendered.text);
  }
}

async function cmdMcp() {
  const { runMcpServer } = await import('../src/mcp-server.mjs');
  await runMcpServer({ port: PORT, version: getPkgVersion() });
}

async function cmdFingerprint(flags, jsonMode = false) {
  const getVal = (prefix) => {
    const f = flags.find((a) => a.startsWith(prefix));
    return f ? f.slice(prefix.length).trim() : '';
  };
  const target = getVal('--target=') || 'codex';
  const model = getVal('--model=') || null;

  let out = null;
  let daemonHttpError = null;
  try {
    const token = readDaemonToken();
    const res = await fetch(`http://127.0.0.1:${PORT}/v1/fingerprint/run`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { [AUTH_TOKEN_HEADER]: token } : {}),
      },
      body: JSON.stringify({
        target,
        ...(model ? { model } : {}),
      }),
      signal: AbortSignal.timeout(240_000),
    });
    let data = null;
    try {
      data = await res.json();
    } catch {}
    if (res.ok) {
      out = data;
    } else {
      daemonHttpError = {
        status: res.status,
        error: data?.error || `Daemon 返回 HTTP ${res.status}`,
      };
    }
  } catch {
    // Connection error (e.g. ECONNREFUSED / daemon offline): fall back to offline execution below
  }

  if (daemonHttpError) {
    if (jsonMode) {
      console.log(
        JSON.stringify({ ok: false, status: daemonHttpError.status, error: daemonHttpError.error }, null, 2)
      );
    } else {
      console.error(`Daemon 检测请求失败 (HTTP ${daemonHttpError.status}): ${daemonHttpError.error}`);
    }
    process.exit(1);
  }

  if (!out) {
    ensureSqliteRuntime();
    const { TurnStore } = await import('../src/store.mjs');
    const { runLmfpdCheck } = await import('../src/fingerprint.mjs');
    const store = new TurnStore(undefined, { allowIngestReset: false });
    try {
      if (target !== 'codex' && target !== 'claude' && target !== 'codebuddy' && target !== 'cursor') {
        out = { ok: false, error: `离线模式暂不支持自定义端点 target=${target}，请先启动守护进程` };
      } else {
        const run = await runLmfpdCheck({
          targetType: target,
          endpointConfig: model ? { model } : undefined,
        });
        out = {
          ok: run.ok,
          mode: 'lmfpd',
          run: store.saveFingerprintRun(run),
          ...(run.ok ? {} : { error: run.summary }),
        };
      }
    } finally {
      store.close();
    }
  }

  if (jsonMode) {
    console.log(JSON.stringify(out, null, 2));
    return;
  }

  const lines = formatFingerprintOutput(out);
  if (lines.length === 0) {
    console.error(out?.error || '检测执行失败');
    process.exit(1);
  }
  for (const line of lines) {
    console.log(line);
  }
}

function cmdSshInfo(host = '<remote-host>', flags = [], jsonMode = false) {
  const toolFlag = flags.find((a) => a.startsWith('--tool='));
  const tool = toolFlag ? toolFlag.slice('--tool='.length).trim().toLowerCase() : 'all';
  const ingestToken = readIngestToken();
  const remoteHooks = buildRemoteHooksConfig(PORT, { token: ingestToken });
  const oneLiner = buildRemoteSshOneLiner(host, { port: PORT, token: ingestToken });
  const setup = buildRemoteToolSetup({ host, tool, port: PORT, token: ingestToken });
  if (jsonMode) {
    console.log(JSON.stringify({ host, port: PORT, remoteHooks, oneLiner, ...setup }));
    return;
  }
  console.log(`1) Add to Mac ~/.ssh/config under Host ${setup.host}:`);
  console.log(`   RemoteForward ${PORT} 127.0.0.1:${PORT}`);
  console.log('   ExitOnForwardFailure no');
  console.log('');
  if (tool === 'all' || tool === 'cursor') {
    console.log(`2) [Cursor] Write ~/.cursor/hooks.json on remote host ${setup.host}:`);
    console.log(JSON.stringify(remoteHooks, null, 2));
    console.log('   Or run one-liner on Mac:');
    console.log(`   ${oneLiner}`);
    console.log('');
  }
  if (tool === 'all' || tool === 'claude') {
    console.log(`3) [Claude Code] Merge into remote ${setup.claude.settingsPath}:`);
    console.log(setup.claude.hooksSnippet);
    console.log('');
  }
  if (tool === 'all' || tool === 'codex') {
    console.log(`4) [Codex CLI] Sync recent remote ~/.codex/sessions turns:`);
    console.log(`   ${setup.codex.syncCommand}`);
  }
}

function cmdSshApply(host, flags, dryRun = false, jsonMode = false) {
  if (!host) {
    console.error('请提供远端 Host 名称，例如: ai-turn-meter ssh-apply dev-server');
    process.exit(1);
  }
  const localRes = applyLocalSshConfig(host, { port: PORT, dryRun });
  let remoteRes = null;
  if (flags.includes('--remote') && !dryRun) {
    remoteRes = applyRemoteCursorHooks(host, { port: PORT, token: readIngestToken() });
  }
  if (jsonMode) {
    console.log(JSON.stringify({ ok: true, local: localRes, remote: remoteRes }));
    return;
  }
  console.log(
    `本机 ~/.ssh/config (${localRes.host}): ${localRes.status === 'already_configured' ? '已包含 RemoteForward，无需重复修改' : `已写入 ${localRes.path}`}`
  );
  if (remoteRes) {
    console.log(`远端 ${remoteRes.host} ~/.cursor/hooks.json: 已自动写入 (${remoteRes.output})`);
  }
}

export const APP_AUTOSTART_USAGE =
  'Usage: ai-turn-meter app-autostart <enable|disable|status> (also accepts on|true or off|false)';

export function parseAppAutostartAction(action) {
  const normalized = String(action ?? '').trim().toLowerCase();
  if (!normalized || normalized === 'status') {
    return { kind: 'status' };
  }
  if (normalized === 'enable' || normalized === 'on' || normalized === 'true') {
    return { kind: 'set', enabled: true };
  }
  if (normalized === 'disable' || normalized === 'off' || normalized === 'false') {
    return { kind: 'set', enabled: false };
  }
  return { kind: 'invalid', action: String(action) };
}

function cmdAppAutostart(action = 'status', flags = [], dryRun = false, jsonMode = false) {
  const fail = (message) => {
    if (jsonMode) {
      console.log(JSON.stringify({ ok: false, error: message, usage: APP_AUTOSTART_USAGE }));
    } else {
      console.error(message);
      console.error(APP_AUTOSTART_USAGE);
    }
    process.exit(1);
  };

  const parsed = parseAppAutostartAction(action);
  if (parsed.kind === 'invalid') {
    return fail(`Invalid app-autostart action "${parsed.action}".`);
  }

  const appPath = readFlagValue(flags, '--app=')?.trim() || null;
  const appExe = appPath ? join(appPath, 'Contents', 'MacOS', 'AITurnMeter') : resolveInstalledAppExe();

  if (parsed.kind === 'status') {
    const enabled = isAppAutostartEnabled();
    if (jsonMode) console.log(JSON.stringify({ enabled }));
    else console.log(`App autostart: ${enabled ? 'enabled' : 'disabled'}`);
    return;
  }
  const res = setAppAutostart(parsed.enabled, { appExe, dryRun });
  if (jsonMode) {
    console.log(JSON.stringify({ ok: true, ...res }));
  } else {
    console.log(`App autostart ${res.enabled ? 'enabled' : 'disabled'} (${res.plistPath})`);
  }
}

async function cmdExport(flags, jsonMode = false) {
  const format = jsonMode || readFlagValue(flags, '--format=') === 'json' ? 'json' : 'csv';
  const granularity = readFlagValue(flags, '--granularity=') || 'daily';
  const days = readFlagValue(flags, '--days=') || '30';
  const tool = readFlagValue(flags, '--tool=');
  const outPath = readFlagValue(flags, '--out=');
  const qs = new URLSearchParams({ format, granularity, days });
  if (tool) qs.set('tool', tool);

  let output = null;
  try {
    const res = await fetch(`http://127.0.0.1:${PORT}/v1/export?${qs.toString()}`, {
      signal: AbortSignal.timeout(5000),
      headers: cliAuthHeaders(),
    });
    if (res.ok) {
      output = await res.text();
    }
  } catch {}
  if (output === null) {
    ensureSqliteRuntime();
    const { TurnStore } = await import('../src/store.mjs');
    const store = new TurnStore(undefined, { allowIngestReset: false });
    try {
      const rows = store.getExportRows({
        granularity,
        days: days === 'all' || days === '0' ? 0 : Number(days) || 30,
        tool: tool || null,
      });
      if (format === 'json') {
        output = JSON.stringify({ granularity, days: Number(days) || 30, tool: tool || 'all', rows }, null, 2);
      } else {
        const csvEscape = (v) => {
          if (v === null || v === undefined) return '';
          const s = String(v);
          return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
        };
        const cols = rows.length > 0 ? Object.keys(rows[0]) : ['empty'];
        output = [cols.join(','), ...rows.map((r) => cols.map((c) => csvEscape(r[c])).join(','))].join('\n');
      }
    } finally {
      store.close();
    }
  }
  if (outPath) {
    writeFileSync(outPath, output, 'utf8');
    console.log(`已导出到 ${outPath}`);
  } else {
    process.stdout.write(output.endsWith('\n') ? output : `${output}\n`);
  }
}

async function cmdPricing(flags, jsonMode = false) {
  const refresh = flags.includes('--refresh');
  const initCustom = flags.includes('--init-custom');
  let body = null;
  try {
    if (initCustom) {
      await fetch(`http://127.0.0.1:${PORT}/v1/pricing/init-custom`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...cliAuthHeaders() },
        body: '{}',
        signal: AbortSignal.timeout(5000),
      });
    }
    const endpoint = refresh ? '/v1/pricing/refresh' : '/v1/pricing';
    const res = await fetch(`http://127.0.0.1:${PORT}${endpoint}`, {
      method: refresh ? 'POST' : 'GET',
      headers: refresh ? { 'Content-Type': 'application/json', ...cliAuthHeaders() } : cliAuthHeaders(),
      ...(refresh ? { body: '{}' } : {}),
      signal: AbortSignal.timeout(refresh ? 20_000 : 4000),
    });
    if (res.ok) body = await res.json();
  } catch {}
  if (!body) {
    ensureSqliteRuntime();
    const { defaultStateDir } = await import('../src/auth.mjs');
    const { getPricingDataMeta, loadCustomPricing, writeCustomPricingTemplateIfMissing } = await import('../src/pricing.mjs');
    const { initPricingFeed, refreshPricingFeedNow } = await import('../src/pricing-feed.mjs');
    const { TurnStore } = await import('../src/store.mjs');
    const stateDir = defaultStateDir();
    initPricingFeed({ stateDir, refresh: false });
    if (refresh) {
      await refreshPricingFeedNow({ stateDir, force: true }).catch(() => null);
    }
    const store = new TurnStore(undefined, { allowIngestReset: false });
    try {
      if (initCustom) writeCustomPricingTemplateIfMissing(store.customPricingPath);
      const customRates = store.customPricingPath ? loadCustomPricing(store.customPricingPath) : null;
      body = {
        ...getPricingDataMeta(customRates),
        customPricingPath: store.customPricingPath || null,
        customPricingExists: Boolean(store.customPricingPath && existsSync(store.customPricingPath)),
        unpricedModels: store.getUnpricedModels({ limit: 30 }),
      };
    } finally {
      store.close();
    }
  }
  if (jsonMode) {
    console.log(JSON.stringify(body, null, 2));
    return;
  }
  console.log(`Pricing v${body.version} (内置 ${body.builtInModelCount} 模型, 自定义 ${body.customModelCount} 模型)`);
  if (body.feed) {
    const dt = body.feed.fetchedAtMs ? new Date(body.feed.fetchedAtMs).toLocaleString() : '-';
    console.log(`在线同步: ${body.feed.source || 'models.dev'} · ${body.feed.modelCount} 模型 · 更新于 ${dt}`);
  } else {
    console.log('在线同步: 暂未缓存（可执行 ai-turn-meter pricing --refresh 拉取）');
  }
  console.log(`自定义定价文件: ${body.customPricingPath || '-'} (${body.customPricingExists ? '已存在' : '未创建，可加 --init-custom 生成模板'})`);
  const unpriced = Array.isArray(body.unpricedModels) ? body.unpricedModels : [];
  if (unpriced.length > 0) {
    console.log(`未定价模型 (${unpriced.length}):`);
    for (const m of unpriced.slice(0, 15)) {
      console.log(`- [${m.tool}] ${m.model} (${m.turnCount} turns)`);
    }
  } else {
    console.log('未定价模型: 0');
  }
}

async function cmdProviders(args = [], flags = [], jsonMode = false) {
  const sub = args[0] || 'list';

  if (sub === 'auth') {
    const target = args[1];
    if (!target) {
      const msg = 'Usage: wick providers auth <ext:id|id> [--token=<val>] [--extra-<key>=<val>] [--clear] [--json]';
      if (jsonMode) console.log(JSON.stringify({ ok: false, error: msg }, null, 2));
      else console.error(msg);
      process.exit(1);
    }
    const key = target.startsWith('ext:') ? target : `ext:${target}`;
    const clear = flags.includes('--clear');
    const token = readFlagValue(flags, '--token=');
    const extraJsonRaw = readFlagValue(flags, '--extra-json=');
    const extra = {};
    if (extraJsonRaw) {
      try {
        const parsed = JSON.parse(extraJsonRaw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('not object');
        }
        Object.assign(extra, parsed);
      } catch {
        const msg = 'Invalid --extra-json payload (must be a JSON object)';
        if (jsonMode) console.log(JSON.stringify({ ok: false, error: msg }, null, 2));
        else console.error(msg);
        process.exit(1);
      }
    }
    for (const f of flags) {
      if (!f.startsWith('--extra-')) continue;
      if (f.startsWith('--extra-json=')) continue;
      const eq = f.indexOf('=');
      if (eq === -1) continue;
      const k = f.slice('--extra-'.length, eq).trim();
      const v = f.slice(eq + 1);
      if (k) extra[k] = v;
    }
    if (!clear && !token && Object.keys(extra).length === 0) {
      const msg = '请提供 --token=<value>、--extra-<key>=<value> 或 --clear';
      if (jsonMode) console.log(JSON.stringify({ ok: false, error: msg }, null, 2));
      else console.error(msg);
      process.exit(1);
    }
    const credentials = {
      ...(token ? { token } : {}),
      ...(Object.keys(extra).length > 0 ? { extra } : {}),
    };
    const tok = readDaemonToken();
    let result = null;
    let daemonError = null;
    if (tok) {
      try {
        const reqUrl = clear
          ? `http://127.0.0.1:${PORT}/v1/providers/auth?key=${encodeURIComponent(key)}`
          : `http://127.0.0.1:${PORT}/v1/providers/auth`;
        const res = await fetch(reqUrl, {
          method: clear ? 'DELETE' : 'POST',
          headers: clear ? { [AUTH_TOKEN_HEADER]: tok } : { 'Content-Type': 'application/json', [AUTH_TOKEN_HEADER]: tok },
          ...(clear ? {} : { body: JSON.stringify({ key, credentials }) }),
          signal: AbortSignal.timeout(15_000),
        });
        if (res.status !== 404) {
          let data = null;
          try {
            data = await res.json();
          } catch {}
          if (!res.ok || data?.ok === false) {
            daemonError = { status: res.status, error: data?.error || `凭证操作失败 (HTTP ${res.status})` };
          } else {
            result = data;
          }
        }
      } catch {}
    }
    if (daemonError) {
      if (jsonMode) {
        console.log(JSON.stringify({ ok: false, status: daemonError.status, error: daemonError.error }, null, 2));
      } else {
        console.error(daemonError.error);
      }
      process.exit(1);
    }
    if (!result) {
      const { ExternalProviderRegistry } = await import('../src/external-providers.mjs');
      const reg = new ExternalProviderRegistry();
      if (clear) {
        reg.clearCredentials(key);
        result = { ok: true, key, cleared: true };
      } else {
        reg.setCredentials(key, credentials);
        result = { ok: true, key, saved: true };
      }
    }
    if (jsonMode) {
      console.log(JSON.stringify(result, null, 2));
    } else if (clear) {
      console.log(`已清除插件凭证: ${key}`);
    } else {
      const provErr = result?.provider?.ok === false ? result.provider.error : null;
      console.log(provErr ? `已保存插件凭证: ${key}（同步提示: ${provErr}）` : `已保存插件凭证: ${key}`);
    }
    return;
  }

  if (sub === 'import') {
    const srcPath = args[1];
    if (!srcPath) {
      console.error('Usage: ai-turn-meter providers import <path-to-plugin.mjs>');
      process.exit(1);
    }
    const content = readFileSync(srcPath, 'utf8');
    const fileName = basename(srcPath);
    const token = readDaemonToken();
    let result = null;
    let daemonError = null;
    if (token) {
      try {
        const res = await fetch(`http://127.0.0.1:${PORT}/v1/providers/import`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', [AUTH_TOKEN_HEADER]: token },
          body: JSON.stringify({ fileName, content }),
          signal: AbortSignal.timeout(10_000),
        });
        if (res.status !== 404) {
          let data = null;
          try {
            data = await res.json();
          } catch {}
          if (!res.ok || data?.ok === false) {
            daemonError = { status: res.status, error: data?.error || `导入失败 (HTTP ${res.status})` };
          } else {
            result = data;
          }
        }
      } catch {}
    }
    if (daemonError) {
      if (jsonMode) {
        console.log(JSON.stringify({ ok: false, status: daemonError.status, error: daemonError.error }, null, 2));
      } else {
        console.error(daemonError.error);
      }
      process.exit(1);
    }
    if (!result) {
      const { ExternalProviderRegistry } = await import('../src/external-providers.mjs');
      const reg = new ExternalProviderRegistry();
      try {
        const imp = await reg.importPluginSource({ fileName, content });
        result = { ok: true, imported: imp.meta, providersDir: reg.providersDir };
      } catch (err) {
        const msg = err?.message || '导入失败';
        if (jsonMode) console.log(JSON.stringify({ ok: false, error: msg }, null, 2));
        else console.error(msg);
        process.exit(1);
      }
    }
    if (jsonMode) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`已导入外部插件: ${result.imported.name} (${result.imported.key}) -> ${result.imported.filePath}`);
    }
    return;
  }

  if (sub === 'remove' || sub === 'rm' || sub === 'delete') {
    const target = args[1];
    if (!target) {
      console.error('Usage: ai-turn-meter providers remove <fileName.mjs|ext:id>');
      process.exit(1);
    }
    const qs = target.startsWith('ext:')
      ? `key=${encodeURIComponent(target)}`
      : `fileName=${encodeURIComponent(target)}`;
    const token = readDaemonToken();
    let result = null;
    let daemonError = null;
    if (token) {
      try {
        const res = await fetch(`http://127.0.0.1:${PORT}/v1/providers?${qs}`, {
          method: 'DELETE',
          headers: { [AUTH_TOKEN_HEADER]: token },
          signal: AbortSignal.timeout(6_000),
        });
        if (res.status !== 404) {
          let data = null;
          try {
            data = await res.json();
          } catch {}
          if (!res.ok || data?.ok === false) {
            daemonError = { status: res.status, error: data?.error || `移除插件失败 (HTTP ${res.status})` };
          } else {
            result = data;
          }
        }
      } catch {}
    }
    if (daemonError) {
      if (jsonMode) {
        console.log(JSON.stringify({ ok: false, status: daemonError.status, error: daemonError.error }, null, 2));
      } else {
        console.error(`移除插件失败 (HTTP ${daemonError.status}): ${daemonError.error}`);
      }
      process.exit(1);
    }
    if (!result) {
      const { ExternalProviderRegistry } = await import('../src/external-providers.mjs');
      const reg = new ExternalProviderRegistry();
      const rmRes = await reg.removePlugin(target.startsWith('ext:') ? { key: target } : { fileName: target });
      result = { ok: true, ...rmRes };
    }
    if (jsonMode) {
      console.log(JSON.stringify(result, null, 2));
      if (!result.deleted) process.exit(1);
    } else if (result.deleted) {
      console.log(`已移除插件: ${result.fileName || target}`);
    } else {
      console.error(`未找到插件: ${target}`);
      process.exit(1);
    }
    return;
  }

  const refresh = flags.includes('--refresh');
  let payload = null;
  try {
    const qs = refresh ? '?refresh=1' : '';
    const res = await fetch(`http://127.0.0.1:${PORT}/v1/providers${qs}`, {
      signal: AbortSignal.timeout(10_000),
      headers: cliAuthHeaders(),
    });
    if (res.ok) {
      payload = await res.json();
    }
  } catch {}

  if (!payload) {
    const { ExternalProviderRegistry } = await import('../src/external-providers.mjs');
    const reg = new ExternalProviderRegistry();
    const out = await reg.fetchAll({ forceRefresh: refresh });
    payload = { providersDir: out.providersDir, providers: out.providers, cards: out.cards };
  }

  if (jsonMode) {
    console.log(JSON.stringify(payload, null, 2));
    return;
  }

  console.log(`External providers directory: ${payload.providersDir}`);
  const list = Array.isArray(payload.providers) ? payload.providers : [];
  if (list.length === 0) {
    console.log('未发现外部数据源插件（可执行 ai-turn-meter providers import <file.mjs> 导入）');
    return;
  }
  for (const p of list) {
    const status = !p.enabled ? 'DISABLED' : p.ok ? 'OK' : `ERR: ${p.error || 'unknown'}`;
    console.log(`- ${p.key.padEnd(20)} ${p.name} [${p.currency || 'USD'}] (${status})  ${p.fileName}`);
  }
}

async function cmdDaemon(flags) {
  ensureSqliteRuntime();
  const onceMode = flags.includes('--once');
  const cleanJsonMode = onceMode && flags.includes('--json');
  const logLine = cleanJsonMode ? console.error : console.log;
  const port = parseDaemonPortFlag(flags, PORT);
  if (port === null) {
    console.error(`[ai-turn-meter] invalid --port value: ${readFlagValue(flags, '--port=')}`);
    process.exit(1);
  }
  const ts = () => new Date().toISOString();
  const { createMeterServer, installDaemonErrorGuards } = await import('../src/server.mjs');
  let meter;
  try {
    meter = createMeterServer({ pricingFeed: true, port });
  } catch (err) {
    console.error(`[${ts()}] [ai-turn-meter] failed to initialize daemon: ${err?.stack || err}`);
    process.exit(1);
  }

  let fatalHandled = false;
  const handleServerError = (err) => {
    if (fatalHandled) return;
    fatalHandled = true;
    if (err?.code === 'EADDRINUSE') {
      console.error(
        `[${ts()}] [ai-turn-meter] port 127.0.0.1:${port} is already in use (EADDRINUSE); another daemon may already be running. Exiting.`
      );
    } else {
      console.error(`[${ts()}] [ai-turn-meter] daemon server error: ${err?.message || err}`);
    }
    try {
      meter.store?.close?.();
    } catch {}
    process.exit(1);
  };

  meter.server.on('error', handleServerError);

  let shuttingDown = false;
  const shutdown = async (sig, exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.exitCode = exitCode;
    const forceExitTimer = setTimeout(() => process.exit(exitCode || 1), exitCode !== 0 ? 2000 : 4000);
    forceExitTimer.unref?.();
    logLine(`[${ts()}] [ai-turn-meter] received ${sig}, shutting down daemon (pid ${process.pid})...`);
    try {
      await meter.stop();
      clearTimeout(forceExitTimer);
      logLine(`[${ts()}] [ai-turn-meter] daemon stopped cleanly.`);
      process.exit(exitCode);
    } catch (err) {
      clearTimeout(forceExitTimer);
      console.error(`[${ts()}] [ai-turn-meter] error during shutdown: ${err?.message || err}`);
      process.exit(1);
    }
  };

  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      shutdown(sig);
    });
  }

  if (!onceMode) {
    installDaemonErrorGuards({
      ts,
      onFatal: () => {
        if (shuttingDown) {
          process.exit(1);
        }
        shutdown('uncaughtException', 1);
      },
    });
  }

  try {
    await meter.start();
  } catch (err) {
    handleServerError(err);
    return;
  }
  logLine(`[${ts()}] [ai-turn-meter] daemon listening on http://127.0.0.1:${port} (pid ${process.pid})`);
  if (onceMode) {
    let onceExitCode = 0;
    try {
      console.log(JSON.stringify(meter.store.getState(5), null, 2));
    } catch (err) {
      onceExitCode = 1;
      console.error(`[${ts()}] [ai-turn-meter] daemon --once failed: ${err?.stack || err}`);
    }
    process.exitCode = onceExitCode;
    const forceExitTimer = setTimeout(() => process.exit(1), 4000);
    forceExitTimer.unref?.();
    try {
      await meter.stop();
      if (onceExitCode === 0) {
        logLine(`[${ts()}] [ai-turn-meter] daemon --once complete, stopped cleanly.`);
      }
    } catch (err) {
      onceExitCode = 1;
      console.error(`[${ts()}] [ai-turn-meter] error stopping daemon --once: ${err?.stack || err}`);
    } finally {
      clearTimeout(forceExitTimer);
    }
    process.exit(onceExitCode);
  }
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]));
  } catch {
    return false;
  }
}

async function main() {
  const argv = process.argv.slice(2);
  const cmd = argv.find((a) => !a.startsWith('-'));
  const flags = argv.filter((a) => a.startsWith('-'));
  const dryRun = flags.includes('--dry-run');
  const jsonMode = flags.includes('--json');

  if (flags.includes('--version') || flags.includes('-v')) {
    console.log(getPkgVersion());
  } else if (flags.includes('--help') || flags.includes('-h') || cmd === 'help') {
    printHelp();
  } else if (cmd === 'dock-launcher') {
    const { createDockLauncher } = await import('../src/dock-launcher.mjs');
    try {
      const path = createDockLauncher(argv[argv.indexOf(cmd) + 1]);
      console.log(jsonMode ? JSON.stringify({ path }) : path);
    } catch (err) {
      console.error(err.message);
      process.exitCode = 1;
    }
  } else if (cmd === 'status' || !cmd) {
    await cmdStatus(jsonMode);
  } else if (cmd === 'providers') {
    const pIdx = argv.indexOf('providers');
    const posArgs = argv.slice(pIdx + 1).filter((a) => !a.startsWith('-'));
    await cmdProviders(posArgs, flags, jsonMode);
  } else if (cmd === 'cost') {
    await cmdCost(flags, jsonMode);
  } else if (cmd === 'search') {
    await cmdSearch(flags, jsonMode);
  } else if (cmd === 'statusline') {
    await cmdStatusline(flags, jsonMode);
  } else if (cmd === 'mcp') {
    await cmdMcp();
  } else if (cmd === 'pricing') {
    await cmdPricing(flags, jsonMode);
  } else if (cmd === 'export') {
    await cmdExport(flags, jsonMode);
  } else if (cmd === 'receipt') {
    await cmdReceipt(flags, jsonMode);
  } else if (cmd === 'fingerprint') {
    await cmdFingerprint(flags, jsonMode);
  } else if (cmd === 'doctor') {
    await cmdDoctor(jsonMode);
  } else if (cmd === 'install' || cmd === 'setup') {
    await installAll({
      dryRun,
      skipCliLink: flags.includes('--no-link'),
      skipLaunchAgent: flags.includes('--no-daemon'),
    });
  } else if (cmd === 'uninstall') {
    uninstallAll({ dryRun });
  } else if (cmd === 'start-daemon') {
    installLaunchAgent({ dryRun });
  } else if (cmd === 'stop-daemon') {
    uninstallLaunchAgent({ dryRun });
  } else if (cmd === 'app-autostart') {
    const idx = argv.indexOf('app-autostart');
    const posArgs = argv.slice(idx + 1).filter((a) => !a.startsWith('-'));
    const action = posArgs.length > 0 ? posArgs[0] : 'status';
    cmdAppAutostart(action, flags, dryRun, jsonMode);
  } else if (cmd === 'open') {
    const targets = argv.slice(argv.indexOf('open') + 1).filter((arg) => !arg.startsWith('-'));
    await cmdOpen(targets, flags);
  } else if (cmd === 'ssh-info') {
    const idx = argv.indexOf('ssh-info');
    const host = argv[idx + 1] && !argv[idx + 1].startsWith('-') ? argv[idx + 1] : undefined;
    cmdSshInfo(host, flags, jsonMode);
  } else if (cmd === 'ssh-apply') {
    const idx = argv.indexOf('ssh-apply');
    const host = argv[idx + 1] && !argv[idx + 1].startsWith('-') ? argv[idx + 1] : undefined;
    cmdSshApply(host, flags, dryRun, jsonMode);
  } else if (cmd === 'daemon') {
    await cmdDaemon(flags);
  } else {
    printHelp();
    process.exit(1);
  }
}

if (isDirectExecution()) {
  await main();
}
