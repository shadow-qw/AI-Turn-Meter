import { execFile } from 'node:child_process';
import { createDecipheriv, createHash, pbkdf2Sync } from 'node:crypto';
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { forEachFileLine } from './zstd.mjs';
import {
  buildLanguageServerEndpoints,
  inspectAntigravityLanguageServers,
} from './adapters/antigravity.mjs';
import { readDaemonToken } from './auth.mjs';
import {
  getProxyState,
  httpRequestJson,
  isLoopbackUrl,
  normalizeProxyUrl,
  parseSystemProxyInfo,
  readClaudeSettingsProxyUrl,
  redactProxyUrl,
  resetNetProxyCacheForTests,
  resolveAppHelperBin,
  resolveClaudeProxyConfig,
  runProcessWithStdin,
} from './net.mjs';
import { computeQuotaWindow, formatDurationZh } from './quota-format.mjs';

export { computeQuotaWindow, formatDurationZh, httpRequestJson, parseSystemProxyInfo, readClaudeSettingsProxyUrl, resolveClaudeProxyConfig };

const execFileAsync = promisify(execFile);

const CACHE_TTL_MS = 45_000;
const CLAUDE_CACHE_TTL_MS = 180_000;
const CLAUDE_RATE_LIMIT_BACKOFF_MS = 300_000;
const ERROR_RETRY_TTL_MS = 5_000;
const STALE_GRACE_MS = 15 * 60 * 1000;

let cachedResult = null;
let cachedAtMs = 0;
let cachedCacheKey = '';
let cachedTtlMs = CACHE_TTL_MS;
let inflightPromise = null;
let inflightCacheKey = '';
let quotaRequestSeq = 0;
let lastGoodByTool = {
  codex: null,
  claude: null,
  cursor: null,
  antigravity: null,
  devin: null,
};
const claudeFetchCacheMap = new Map();
const MAX_CLAUDE_FETCH_CACHE_ENTRIES = 16;

function setClaudeFetchCacheEntry(identityKey, entry) {
  if (claudeFetchCacheMap.has(identityKey)) claudeFetchCacheMap.delete(identityKey);
  while (claudeFetchCacheMap.size >= MAX_CLAUDE_FETCH_CACHE_ENTRIES) {
    const oldest = claudeFetchCacheMap.keys().next().value;
    claudeFetchCacheMap.delete(oldest);
  }
  claudeFetchCacheMap.set(identityKey, entry);
}

export function resetQuotaCacheForTests() {
  cachedResult = null;
  cachedAtMs = 0;
  cachedCacheKey = '';
  cachedTtlMs = CACHE_TTL_MS;
  inflightPromise = null;
  inflightCacheKey = '';
  quotaRequestSeq += 1;
  lastGoodByTool = { codex: null, claude: null, cursor: null, antigravity: null, devin: null };
  claudeFetchCacheMap.clear();
  resetNetProxyCacheForTests();
}

function decodeJwtPayload(jwt) {
  try {
    const parts = String(jwt || '').split('.');
    if (parts.length < 2) return null;
    return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

function formatCodexPlan(planType) {
  if (!planType) return null;
  const map = {
    plus: 'Plus',
    pro: 'Pro',
    prolite: 'Pro Lite',
    pro_lite: 'Pro Lite',
    'pro-lite': 'Pro Lite',
    go: 'Go',
    team: 'Team',
    business: 'Business',
    enterprise: 'Enterprise',
    education: 'Education',
    edu: 'Edu',
    free: 'Free',
    free_workspace: 'Free Workspace',
    k12: 'K12',
  };
  const key = String(planType).trim().toLowerCase();
  return map[key] || String(planType);
}

function classifyCodexWindowRole(w, fallbackRole) {
  const secs = Number(w?.limit_window_seconds);
  if (Number.isFinite(secs) && secs > 0) {
    if (secs >= 25 * 86400) return 'monthly';
    if (secs >= 5 * 86400 && secs <= 10 * 86400) return 'weekly';
    if (secs >= 3600 && secs <= 12 * 3600) return 'session';
  }
  return fallbackRole;
}

export function normalizeCodexRateWindows(rateLimit, nowMs = Date.now()) {
  if (!rateLimit || typeof rateLimit !== 'object') return [];
  const roleMeta = {
    session: { id: 'codex-session', title: '会话', defaultSecs: 18000, group: 'Codex', windowKind: '5h' },
    weekly: { id: 'codex-weekly', title: '每周', defaultSecs: 604800, group: 'Codex', windowKind: 'weekly' },
    monthly: { id: 'codex-monthly', title: '每月', defaultSecs: 2592000, group: 'Codex', windowKind: 'monthly' },
  };

  const rawEntries = [
    { raw: rateLimit.primary_window, fallbackRole: 'session' },
    { raw: rateLimit.secondary_window, fallbackRole: 'weekly' },
  ].filter(
    (entry) =>
      entry.raw && typeof entry.raw.used_percent === 'number' && Number.isFinite(entry.raw.used_percent)
  );

  const byRole = new Map();
  for (const { raw, fallbackRole } of rawEntries) {
    const role = classifyCodexWindowRole(raw, fallbackRole);
    if (!byRole.has(role)) {
      byRole.set(role, raw);
    }
  }

  // Mirror CodexBar's secondaryGloballyCapsPrimary: when weekly quota is exhausted and not yet reset,
  // the 5h session window is effectively capped at 0% remaining.
  const weeklyRaw = byRole.get('weekly');
  let weeklyCapsSession = false;
  if (weeklyRaw && weeklyRaw.used_percent >= 100) {
    const weeklyResetAtMs =
      typeof weeklyRaw.reset_at === 'number' && weeklyRaw.reset_at > 0
        ? weeklyRaw.reset_at * 1000
        : typeof weeklyRaw.reset_after_seconds === 'number' && weeklyRaw.reset_after_seconds > 0
          ? nowMs + weeklyRaw.reset_after_seconds * 1000
          : null;
    if (weeklyResetAtMs === null || weeklyResetAtMs > nowMs) {
      weeklyCapsSession = true;
    }
  }

  const quotaWindows = [];
  for (const role of ['session', 'weekly', 'monthly']) {
    const w = byRole.get(role);
    if (!w) continue;
    const meta = roleMeta[role];
    const resetAtMs =
      typeof w.reset_at === 'number' && w.reset_at > 0
        ? w.reset_at * 1000
        : typeof w.reset_after_seconds === 'number' && w.reset_after_seconds > 0
          ? nowMs + w.reset_after_seconds * 1000
          : null;
    const effectiveUsedPct = role === 'session' && weeklyCapsSession ? 100 : w.used_percent;
    const win = computeQuotaWindow({
      id: meta.id,
      title: meta.title,
      usedPct: effectiveUsedPct,
      windowSeconds:
        typeof w.limit_window_seconds === 'number' && w.limit_window_seconds > 0
          ? w.limit_window_seconds
          : meta.defaultSecs,
      resetAtMs,
      nowMs,
      group: meta.group,
      windowKind: meta.windowKind,
    });
    if (win) quotaWindows.push(win);
  }

  return quotaWindows;
}

function resolveCodexAuthCandidatePaths(codexHome, homeDir = homedir()) {
  const paths = [join(codexHome, 'auth.json')];
  if (!process.env.CODEX_HOME?.trim()) {
    paths.push(join(homeDir, '.config', 'codex', 'auth.json'));
  }
  return paths;
}

export function isOfficialChatGptBaseUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol.toLowerCase() !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return (
      host === 'chatgpt.com' ||
      host.endsWith('.chatgpt.com') ||
      host === 'chat.openai.com' ||
      host === 'api.openai.com'
    );
  } catch {
    return false;
  }
}

export function resolveCodexUsageUrl(codexHome, configContents = null) {
  const defaultBase = 'https://chatgpt.com/backend-api';
  let content = configContents;
  if (content === null && codexHome) {
    const cfgPath = join(codexHome, 'config.toml');
    if (existsSync(cfgPath)) {
      try {
        content = readFileSync(cfgPath, 'utf8');
      } catch {}
    }
  }
  let baseUrl = defaultBase;
  if (typeof content === 'string') {
    for (const rawLine of content.split(/\r?\n/)) {
      const noComment = rawLine.split('#')[0].trim();
      if (!noComment) continue;
      const eqIdx = noComment.indexOf('=');
      if (eqIdx === -1) continue;
      const key = noComment.slice(0, eqIdx).trim();
      if (key !== 'chatgpt_base_url') continue;
      let val = noComment.slice(eqIdx + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1).trim();
      }
      if (val) baseUrl = val;
      break;
    }
  }
  let normalized = baseUrl.replace(/\/+$/, '') || defaultBase;
  if (
    (normalized.startsWith('https://chatgpt.com') || normalized.startsWith('https://chat.openai.com')) &&
    !normalized.includes('/backend-api')
  ) {
    normalized += '/backend-api';
  }
  const usagePath = normalized.includes('/backend-api') ? '/wham/usage' : '/api/codex/usage';
  return {
    baseUrl: normalized,
    usageUrl: `${normalized}${usagePath}`,
    resetCreditsUrl: `${normalized}/wham/rate-limit-reset-credits`,
    isOfficialHost: isOfficialChatGptBaseUrl(normalized),
  };
}

const MAX_CODEX_RATE_LIMIT_FILES = 15;
const MAX_CODEX_RATE_LIMIT_BYTES = 20 * 1024 * 1024;
const CODEX_RATE_LIMIT_TAIL_BYTES = 1024 * 1024;
const SALTYSALT_BUF = Buffer.from('saltysalt', 'utf8');
const SAFE_STORAGE_KEY_CACHE = new Map();

function getSafeStorageDerivedKey(password) {
  let key = SAFE_STORAGE_KEY_CACHE.get(password);
  if (!key) {
    key = pbkdf2Sync(Buffer.from(password, 'utf8'), SALTYSALT_BUF, 1003, 16, 'sha1');
    if (SAFE_STORAGE_KEY_CACHE.size >= 64) SAFE_STORAGE_KEY_CACHE.clear();
    SAFE_STORAGE_KEY_CACHE.set(password, key);
  }
  return key;
}

function readCodexRateLimitFromTailSync(filePath, size) {
  let fd = null;
  try {
    fd = openSync(filePath, 'r');
    const readBytes = Math.min(size, CODEX_RATE_LIMIT_TAIL_BYTES);
    const offset = Math.max(0, size - readBytes);
    const buf = Buffer.allocUnsafe(readBytes);
    const bytesRead = readSync(fd, buf, 0, readBytes, offset);
    if (bytesRead <= 0) return { found: null, fallback: null, lineCount: 0 };
    const text = buf.subarray(0, bytesRead).toString('utf8');
    const lines = text.split('\n');
    const startIdx = offset > 0 ? 1 : 0;
    let fallbackRl = null;
    for (let i = lines.length - 1; i >= startIdx; i -= 1) {
      const line = lines[i];
      if (!line || !line.includes('rate_limits')) continue;
      try {
        const obj = JSON.parse(line);
        const rl = obj?.payload?.rate_limits;
        if (
          rl &&
          (typeof rl.primary?.used_percent === 'number' || typeof rl.secondary?.used_percent === 'number')
        ) {
          if (!rl.limit_id || rl.limit_id === 'codex') {
            return { found: rl, fallback: fallbackRl, lineCount: lines.length - startIdx };
          }
          if (!fallbackRl) fallbackRl = rl;
        }
      } catch {}
    }
    return { found: null, fallback: fallbackRl, lineCount: lines.length - startIdx };
  } catch {
    return { found: null, fallback: null, lineCount: 0 };
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
}

async function findNewestCodexRateLimits(codexHome, nowMs = Date.now()) {
  try {
    const maxAgeMs = 30 * 86400 * 1000;
    const candidates = [];

    function walk(dir, depth) {
      if (depth > 4 || !existsSync(dir)) return;
      for (const ent of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, ent.name);
        if (ent.isDirectory()) walk(p, depth + 1);
        else if (ent.name.endsWith('.jsonl') || ent.name.endsWith('.jsonl.zst')) {
          try {
            const st = statSync(p);
            if (nowMs - st.mtimeMs <= maxAgeMs) {
              candidates.push({ p, mtimeMs: st.mtimeMs, size: st.size });
            }
          } catch {}
        }
      }
    }

    walk(join(codexHome, 'sessions'), 0);
    if (candidates.length === 0) {
      walk(join(codexHome, 'archived_sessions'), 0);
    }
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const { p, size } of candidates.slice(0, MAX_CODEX_RATE_LIMIT_FILES)) {
      if (size > MAX_CODEX_RATE_LIMIT_BYTES) continue;
      let tailFallback = null;
      if (!p.endsWith('.zst') && size > 0) {
        const tail = readCodexRateLimitFromTailSync(p, size);
        if (tail.found) return tail.found;
        tailFallback = tail.fallback;
        if (size <= CODEX_RATE_LIMIT_TAIL_BYTES) {
          if (tailFallback) return tailFallback;
          continue;
        }
      }

      const ringSize = 4000;
      const ring = new Array(ringSize);
      let ringTotal = 0;
      const ok = await forEachFileLine(p, (line) => {
        if (!line || !line.includes('rate_limits')) return;
        ring[ringTotal % ringSize] = line;
        ringTotal += 1;
      });
      if (!ok || ringTotal === 0) {
        if (tailFallback) return tailFallback;
        continue;
      }
      const kept = Math.min(ringTotal, ringSize);
      let fallbackRl = tailFallback;
      for (let k = 0; k < kept; k += 1) {
        const line = ring[(ringTotal - 1 - k) % ringSize];
        try {
          const obj = JSON.parse(line);
          const rl = obj?.payload?.rate_limits;
          if (
            rl &&
            (typeof rl.primary?.used_percent === 'number' || typeof rl.secondary?.used_percent === 'number')
          ) {
            if (!rl.limit_id || rl.limit_id === 'codex') {
              return rl;
            }
            if (!fallbackRl) fallbackRl = rl;
          }
        } catch {}
      }
      if (fallbackRl) return fallbackRl;
    }
  } catch {}
  return null;
}

export async function fetchCodexQuota(
  nowMs = Date.now(),
  { allowNetwork = true, fetchImpl = null, codexHome: explicitCodexHome = null } = {}
) {
  const empty = {
    accountEmail: null,
    planTitle: null,
    quotaWindows: [],
    resetCreditsText: null,
    quotaHint: null,
    _ok: false,
    _errorKind: null,
  };
  try {
    const codexHome =
      (typeof explicitCodexHome === 'string' && explicitCodexHome.trim()) ||
      process.env.CODEX_HOME?.trim() ||
      join(homedir(), '.codex');
    const authPaths = resolveCodexAuthCandidatePaths(codexHome);
    let accessToken = null;
    let accountId = null;
    let accountEmail = null;
    let planTitle = null;
    let isApiKeyOnly = false;

    for (const authPath of authPaths) {
      if (!existsSync(authPath)) continue;
      try {
        const auth = JSON.parse(readFileSync(authPath, 'utf8'));
        accessToken = auth?.tokens?.access_token || null;
        accountId = auth?.tokens?.account_id || null;
        const idClaims = decodeJwtPayload(auth?.tokens?.id_token);
        accountEmail = idClaims?.email || null;
        planTitle = formatCodexPlan(idClaims?.['https://api.openai.com/auth']?.chatgpt_plan_type);
        if (!accessToken && typeof auth?.OPENAI_API_KEY === 'string' && auth.OPENAI_API_KEY.trim()) {
          isApiKeyOnly = true;
        }
        if (accessToken || accountEmail || isApiKeyOnly) break;
      } catch {}
    }

    let rateLimit = null;
    let resetCreditsText = null;
    let networkErrorKind = null;

    if (allowNetwork && accessToken) {
      const { usageUrl, resetCreditsUrl, isOfficialHost } = resolveCodexUsageUrl(codexHome);
      if (isOfficialHost) {
        const headers = {
          Authorization: `Bearer ${accessToken}`,
          ...(accountId ? { 'ChatGPT-Account-Id': accountId } : {}),
          'User-Agent': 'codex-cli',
          Accept: 'application/json',
        };
        const reqOpts = fetchImpl ? { headers, timeoutMs: 8000, fetchImpl } : { headers, timeoutMs: 8000 };
        const res = await httpRequestJson(usageUrl, reqOpts);
        if (res.ok && res.data) {
          const data = res.data;
          if (data?.email) accountEmail = data.email;
          if (data?.plan_type) planTitle = formatCodexPlan(data.plan_type);
          if (data?.rate_limit && (data.rate_limit.primary_window || data.rate_limit.secondary_window)) {
            rateLimit = data.rate_limit;
          } else if (Array.isArray(data?.additional_rate_limits)) {
            const extra = data.additional_rate_limits.find(
              (e) => e?.rate_limit?.primary_window || e?.rate_limit?.secondary_window
            );
            if (extra?.rate_limit) rateLimit = extra.rate_limit;
          }
          const avail = data?.rate_limit_reset_credits?.available_count;
          if (typeof avail === 'number' && avail > 0) {
            resetCreditsText = `${avail} 次可用`;
          } else if (data?.credits?.unlimited) {
            resetCreditsText = '无限额度';
          } else if (data?.credits?.has_credits && data?.credits?.balance !== undefined && data?.credits?.balance !== null) {
            const bal = Number(data.credits.balance);
            if (Number.isFinite(bal) && bal > 0) resetCreditsText = `余额 $${bal.toFixed(2)}`;
          }
          if (!resetCreditsText && rateLimit && !data?.rate_limit_reset_credits) {
            const rcRes = await httpRequestJson(resetCreditsUrl, {
              headers: {
                ...headers,
                'OpenAI-Beta': 'codex-1',
                originator: 'Codex Desktop',
              },
              timeoutMs: 3000,
              ...(fetchImpl ? { fetchImpl } : {}),
            });
            const rcAvail = rcRes?.data?.available_count;
            if (typeof rcAvail === 'number' && rcAvail > 0) {
              resetCreditsText = `${rcAvail} 次可用`;
            }
          }
        } else {
          networkErrorKind = res.errorKind;
        }
      }
    }

    if (!rateLimit && networkErrorKind !== 'unauthorized') {
      const localRl = await findNewestCodexRateLimits(codexHome, nowMs);
      if (localRl) {
        if (localRl.plan_type) planTitle = formatCodexPlan(localRl.plan_type);
        const normalizeLocalWin = (w) => {
          if (!w || typeof w.used_percent !== 'number') return null;
          const resetSec = typeof w.resets_at === 'number' && w.resets_at > 0 ? w.resets_at : null;
          const elapsedReset = resetSec !== null && resetSec * 1000 <= nowMs;
          return {
            used_percent: elapsedReset ? 0 : w.used_percent,
            limit_window_seconds:
              typeof w.window_minutes === 'number' && w.window_minutes > 0 ? w.window_minutes * 60 : null,
            reset_at: elapsedReset ? null : resetSec,
          };
        };
        rateLimit = {
          primary_window: normalizeLocalWin(localRl.primary),
          secondary_window: normalizeLocalWin(localRl.secondary),
        };
      }
    }

    const quotaWindows = normalizeCodexRateWindows(rateLimit, nowMs);

    let quotaHint = null;
    if (quotaWindows.length === 0) {
      if (isApiKeyOnly) {
        quotaHint = '当前使用 API Key 按量模式 · 无固定个人会话限额';
      } else if (networkErrorKind === 'unauthorized') {
        quotaHint = 'Codex 登录凭证已过期，请在 Codex 重新登录';
      } else if (networkErrorKind === 'network' || networkErrorKind === 'http') {
        quotaHint = '无法连接 ChatGPT 配额接口，请检查网络或系统代理';
      } else if (accessToken || accountEmail) {
        quotaHint = '暂无可用配额窗口 · 点击刷新或运行一轮 Codex 后同步';
      }
    }

    return {
      accountEmail,
      planTitle,
      quotaWindows,
      resetCreditsText,
      quotaHint,
      _ok: quotaWindows.length > 0 || networkErrorKind === null,
      _errorKind: quotaWindows.length > 0 ? null : networkErrorKind,
    };
  } catch {
    return empty;
  }
}

function postLocalLsJson(port, csrf, path, useHttps = true) {
  return new Promise((resolve, reject) => {
    const mod = useHttps ? https : http;
    const body = JSON.stringify({
      metadata: { ideName: 'antigravity', extensionName: 'antigravity', locale: 'en' },
    });
    const req = mod.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method: 'POST',
        rejectUnauthorized: false,
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-codeium-csrf-token': csrf,
          'Content-Length': Buffer.byteLength(body),
        },
        timeout: 1500,
      },
      (res) => {
        res.setEncoding('utf8');
        let chunks = '';
        let tooLarge = false;
        res.on('data', (d) => {
          if (tooLarge) return;
          if (chunks.length + d.length > 4 * 1024 * 1024) {
            tooLarge = true;
            req.destroy();
            reject(new Error('response body exceeds 4MB'));
            return;
          }
          chunks += d;
        });
        res.on('end', () => {
          if (!tooLarge) resolve({ status: res.statusCode, body: chunks });
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy(new Error('timeout'));
    });
    req.write(body);
    req.end();
  });
}

function parseIsoMs(str) {
  if (!str) return null;
  const ms = Date.parse(str);
  return Number.isFinite(ms) ? ms : null;
}

export async function fetchAntigravityQuota(
  nowMs = Date.now(),
  { inspectServers = inspectAntigravityLanguageServers, extraGeminiRoots = [] } = {}
) {
  const empty = {
    accountEmail: null,
    planTitle: null,
    quotaWindows: [],
    resetCreditsText: null,
    quotaHint: null,
    accounts: [],
    _ok: false,
    _errorKind: null,
  };
  try {
    const inspected = await inspectServers(
      Array.isArray(extraGeminiRoots) && extraGeminiRoots.length > 0 ? { extraGeminiRoots } : undefined
    );
    const servers = Array.isArray(inspected) ? inspected : inspected?.servers || [];
    const runningWithoutCsrfToken = Boolean(!Array.isArray(inspected) && inspected?.runningWithoutCsrfToken);
    const detectedVersion = !Array.isArray(inspected) ? inspected?.detectedVersion || null : null;

    if (servers.length === 0) {
      return {
        ...empty,
        quotaHint: runningWithoutCsrfToken
          ? detectedVersion
            ? `Antigravity ${detectedVersion} 已关闭本地令牌探测 · 请在客户端内查看剩余额度`
            : 'Antigravity 新版本已关闭本地令牌探测 · 请在客户端内查看剩余额度'
          : '未检测到运行中的 Antigravity · 打开客户端后自动同步',
      };
    }

    const byAccountKey = new Map();
    const probeServer = async (srv) => {
      for (const { port, useHttps } of buildLanguageServerEndpoints(srv)) {
        try {
          const uRes = await postLocalLsJson(
            port,
            srv.csrf,
            '/exa.language_server_pb.LanguageServerService/GetUserStatus',
            useHttps
          );
          if (uRes.status !== 200) continue;
          const uJson = JSON.parse(uRes.body);
          const us = uJson?.userStatus;
          if (!us) continue;

          const accountEmail = us.email || null;
          const planTitle = us.userTier?.name || us.planStatus?.planInfo?.planName || null;

          let quotaWindows = [];
          try {
            const qRes = await postLocalLsJson(
              port,
              srv.csrf,
              '/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary',
              useHttps
            );
            if (qRes.status === 200) {
              const qJson = JSON.parse(qRes.body);
              const groups = qJson?.response?.groups || qJson?.groups || [];
              const bucketMap = new Map();
              for (const g of groups) {
                for (const b of g.buckets || []) {
                  if (!b || b.disabled) continue;
                  const hasFrac =
                    typeof b.remainingFraction === 'number' && Number.isFinite(b.remainingFraction);
                  const hasResetTime = typeof b.resetTime === 'string' && b.resetTime.trim().length > 0;
                  if (!hasFrac && !hasResetTime) continue;
                  const normalizedBucket = hasFrac ? b : { ...b, remainingFraction: 0 };
                  bucketMap.set(normalizedBucket.bucketId || normalizedBucket.id, normalizedBucket);
                }
              }

              const addBucket = (
                bucketId,
                id,
                title,
                defaultSecs,
                { group = null, windowKind = null } = {}
              ) => {
                const b = bucketMap.get(bucketId);
                if (!b) return null;
                const wSec = b.window === 'weekly' ? 604800 : b.window === '5h' ? 18000 : defaultSecs;
                return computeQuotaWindow({
                  id,
                  title,
                  remainingPct: b.remainingFraction * 100,
                  windowSeconds: wSec,
                  resetAtMs: parseIsoMs(b.resetTime),
                  nowMs,
                  group,
                  windowKind,
                });
              };

              const g5h = addBucket('gemini-5h', 'ag-gemini-5h', 'Gemini 会话', 18000, {
                group: 'Gemini',
                windowKind: '5h',
              });
              if (g5h) quotaWindows.push(g5h);
              const gWk = addBucket('gemini-weekly', 'ag-gemini-weekly', 'Gemini 每周', 604800, {
                group: 'Gemini',
                windowKind: 'weekly',
              });
              if (gWk) quotaWindows.push(gWk);

              const p5h = addBucket('3p-5h', 'ag-claude-gpt-5h', 'Claude / GPT 会话', 18000, {
                group: 'Claude / GPT',
                windowKind: '5h',
              });
              if (p5h) quotaWindows.push(p5h);
              const pWk = addBucket('3p-weekly', 'ag-claude-gpt-weekly', 'Claude / GPT 每周', 604800, {
                group: 'Claude / GPT',
                windowKind: 'weekly',
              });
              if (pWk) quotaWindows.push(pWk);

              const argon = addBucket('gemini-argon-wtu-weekly', 'ag-argon-weekly', 'Gemini 4 Argon', 604800, {
                group: 'Gemini 4 Argon',
                windowKind: 'weekly',
              });
              if (argon) quotaWindows.push(argon);
            }
          } catch {}

          // Fallback to GetUserStatus model configs if summary endpoint had no buckets
          if (quotaWindows.length === 0) {
            const configs = us.cascadeModelConfigData?.clientModelConfigs || [];
            let bestGemini = null;
            let bestClaude = null;
            for (const c of configs) {
              if (!c || c.disabled) continue;
              const qi = c.quotaInfo;
              if (!qi || typeof qi !== 'object') continue;
              const hasFrac =
                typeof qi.remainingFraction === 'number' && Number.isFinite(qi.remainingFraction);
              const hasResetTime = typeof qi.resetTime === 'string' && qi.resetTime.trim().length > 0;
              if (!hasFrac && !hasResetTime) continue;
              const frac = hasFrac ? qi.remainingFraction : 0;
              const label = String(c.label || '').toLowerCase();
              const item = { frac, resetAtMs: parseIsoMs(qi.resetTime) };
              if (label.includes('claude') || label.includes('gpt')) {
                if (!bestClaude || item.frac < bestClaude.frac) bestClaude = item;
              } else if (label.includes('gemini')) {
                if (!bestGemini || item.frac < bestGemini.frac) bestGemini = item;
              }
            }
            if (bestGemini) {
              const win = computeQuotaWindow({
                id: 'ag-gemini',
                title: 'Gemini Models',
                remainingPct: bestGemini.frac * 100,
                windowSeconds: 18000,
                resetAtMs: bestGemini.resetAtMs,
                nowMs,
                group: 'Gemini',
                windowKind: '5h',
              });
              if (win) quotaWindows.push(win);
            }
            if (bestClaude) {
              const win = computeQuotaWindow({
                id: 'ag-claude-gpt',
                title: 'Claude / GPT',
                remainingPct: bestClaude.frac * 100,
                windowSeconds: 18000,
                resetAtMs: bestClaude.resetAtMs,
                nowMs,
                group: 'Claude / GPT',
                windowKind: '5h',
              });
              if (win) quotaWindows.push(win);
            }
          }

          const accKey = accountEmail
            ? accountEmail.toLowerCase()
            : srv.pid
              ? `pid:${srv.pid}`
              : srv.geminiRoot
                ? `root:${srv.geminiRoot}`
                : 'default';
          const cand = {
            id: accKey,
            accountEmail,
            planTitle,
            quotaWindows,
            resetCreditsText: null,
            quotaHint:
              quotaWindows.length === 0
                ? '暂无可用配额窗口 · 请在 Antigravity 内查看剩余额度'
                : null,
            isActive: true,
            stale: false,
            fetchedAtMs: nowMs,
            source: srv.source || 'live',
            geminiRoot: srv.geminiRoot || null,
            _mtimeMs: Number(srv.mtimeMs) || 0,
          };
          const prev = byAccountKey.get(accKey);
          if (
            !prev ||
            cand.quotaWindows.length > prev.quotaWindows.length ||
            (cand.quotaWindows.length === prev.quotaWindows.length && cand._mtimeMs > prev._mtimeMs)
          ) {
            byAccountKey.set(accKey, cand);
          }
          return;
        } catch {}
      }
    };

    for (const srv of servers.slice(0, 6)) {
      await probeServer(srv);
    }

    const accounts = Array.from(byAccountKey.values()).map(({ _mtimeMs, ...rest }) => rest);
    if (accounts.length > 0) {
      const primary = accounts[0];
      return {
        accountEmail: primary.accountEmail,
        planTitle: primary.planTitle,
        quotaWindows: primary.quotaWindows,
        resetCreditsText: primary.resetCreditsText,
        quotaHint: primary.quotaHint,
        accounts,
        _ok: true,
        _errorKind: null,
      };
    }

    return {
      ...empty,
      quotaHint: runningWithoutCsrfToken
        ? detectedVersion
          ? `Antigravity ${detectedVersion} 已关闭本地令牌探测 · 请在客户端内查看剩余额度`
          : 'Antigravity 新版本已关闭本地令牌探测 · 请在客户端内查看剩余额度'
        : '暂无法连接 Antigravity 本地服务 · 请点击刷新重试',
      _ok: false,
      _errorKind: 'network',
    };
  } catch {
    return {
      ...empty,
      _ok: false,
      _errorKind: 'network',
    };
  }
}


function devinNumber(v) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function readDevinAuthState(homeDir = homedir()) {
  const empty = { apiKey: null, apiServerUrl: null, cachedPlans: [] };
  const dbPath = join(homeDir, 'Library/Application Support/Devin/User/globalStorage/state.vscdb');
  if (!existsSync(dbPath)) return empty;
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const authRaw = db.prepare("SELECT value FROM ItemTable WHERE key = 'windsurfAuthStatus' LIMIT 1").get()?.value;
    let apiKey = null;
    let apiServerUrl = null;
    try {
      const auth = JSON.parse(authRaw || 'null');
      apiKey = typeof auth?.apiKey === 'string' && auth.apiKey.trim() ? auth.apiKey.trim() : null;
      apiServerUrl = typeof auth?.apiServerUrl === 'string' ? auth.apiServerUrl : null;
    } catch {}
    const cachedPlans = [];
    for (const row of db
      .prepare("SELECT key, value FROM ItemTable WHERE key LIKE 'windsurf.reactSettings.cachedPlanInfoData:%'")
      .all()) {
      try {
        const parsed = JSON.parse(row.value);
        if (parsed && typeof parsed === 'object') cachedPlans.push(parsed);
      } catch {}
    }
    return { apiKey, apiServerUrl, cachedPlans };
  } catch {
    return empty;
  } finally {
    try { db?.close(); } catch {}
  }
}

export async function inspectDevinLanguageServers({ uid = process.getuid?.() } = {}) {
  try {
    const { stdout: psOut } = await execFileAsync('ps', ['-axo', 'pid=,uid=,command='], {
      timeout: 2000,
      maxBuffer: 8 * 1024 * 1024,
    });
    const candidates = [];
    for (const line of String(psOut || '').split(/\r?\n/)) {
      const m = line.match(/^\s*(\d+)\s+(\d+)\s+(.+)$/);
      if (!m) continue;
      if (uid !== undefined && uid !== null && Number(m[2]) !== uid) continue;
      const pid = Number(m[1]);
      const cmd = m[3];
      if (!/language_server(?:_macos_(?:arm|x64))?\b/.test(cmd)) continue;
      if (!/--ide_name(?:=|\s+)windsurf\b/.test(cmd) || !/--stdin_initial_metadata\b/.test(cmd)) continue;
      const version = cmd.match(/--windsurf_version(?:=|\s+)"?([^\s"]+)/)?.[1] || null;
      candidates.push({ pid, version });
    }

    const servers = [];
    for (const c of candidates.slice(0, 4)) {
      let csrf = null;
      try {
        const { stdout: envOut } = await execFileAsync('ps', ['eww', '-p', String(c.pid), '-o', 'command='], {
          timeout: 1500,
          maxBuffer: 1024 * 1024,
        });
        csrf = envOut.match(/(?:^|\s)WINDSURF_CSRF_TOKEN=([^\s]+)/)?.[1] || null;
      } catch {}
      if (!csrf) continue;
      try {
        const { stdout: lsofOut } = await execFileAsync(
          'lsof',
          ['-Pan', '-p', String(c.pid), '-iTCP', '-sTCP:LISTEN', '-Fn'],
          { timeout: 1500 }
        );
        const ports = new Set();
        for (const line of lsofOut.split(/\r?\n/)) {
          const pm = line.startsWith('n') && line.match(/:(\d+)(?:\s|$)/);
          if (pm) ports.add(Number(pm[1]));
        }
        if (ports.size > 0) servers.push({ ...c, csrf, ports: Array.from(ports) });
      } catch {}
    }
    return servers;
  } catch {
    return [];
  }
}

function postDevinLsJson(port, csrf, path, metadata) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ metadata });
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-codeium-csrf-token': csrf,
          'Content-Length': Buffer.byteLength(body),
        },
        timeout: 1800,
      },
      (res) => {
        res.setEncoding('utf8');
        let chunks = '';
        res.on('data', (d) => {
          if (chunks.length < 2 * 1024 * 1024) chunks += d;
        });
        res.on('end', () => resolve({ status: res.statusCode, body: chunks }));
      }
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.write(body);
    req.end();
  });
}

function devinWindowsFromPlanStatus(planStatus, nowMs) {
  const ps = planStatus && typeof planStatus === 'object' ? planStatus : {};
  const info = ps.planInfo && typeof ps.planInfo === 'object' ? ps.planInfo : {};
  const out = [];
  const add = (kind) => {
    const isDaily = kind === 'daily';
    const remaining = devinNumber(isDaily ? ps.dailyQuotaRemainingPercent : ps.weeklyQuotaRemainingPercent);
    if (remaining === null) return;
    if (isDaily && info.hideDailyQuota === true) return;
    if (!isDaily && info.hideWeeklyQuota === true) return;
    const resetUnix = devinNumber(isDaily ? ps.dailyQuotaResetAtUnix : ps.weeklyQuotaResetAtUnix);
    const w = computeQuotaWindow({
      id: isDaily ? 'devin-daily' : 'devin-weekly',
      title: isDaily ? 'Devin 每日' : 'Devin 每周',
      remainingPct: remaining,
      windowSeconds: isDaily ? 86400 : 604800,
      resetAtMs: resetUnix !== null ? resetUnix * 1000 : null,
      nowMs,
      group: 'Devin',
      windowKind: isDaily ? 'daily' : 'weekly',
    });
    if (w) out.push(w);
  };
  add('daily');
  add('weekly');
  return out;
}

function devinWindowsFromCachedPlan(plan, nowMs) {
  const q = plan?.quota;
  if (!q || typeof q !== 'object') return [];
  const psLike = {
    dailyQuotaRemainingPercent: q.dailyRemainingPercent,
    weeklyQuotaRemainingPercent: q.weeklyRemainingPercent,
    dailyQuotaResetAtUnix: q.dailyResetAtUnix,
    weeklyQuotaResetAtUnix: q.weeklyResetAtUnix,
    planInfo: { hideDailyQuota: q.hideDailyQuota, hideWeeklyQuota: q.hideWeeklyQuota },
  };
  return devinWindowsFromPlanStatus(psLike, nowMs);
}

export async function fetchDevinQuota(
  nowMs = Date.now(),
  { inspectServers = inspectDevinLanguageServers, readAuthState = readDevinAuthState } = {}
) {
  const empty = {
    accountEmail: null,
    planTitle: null,
    quotaWindows: [],
    resetCreditsText: null,
    quotaHint: null,
    _ok: false,
    _errorKind: null,
  };
  const auth = readAuthState();
  try {
    const servers = await inspectServers();
    if (!auth.apiKey || servers.length === 0) {
      const cached = auth.cachedPlans.map((p) => ({ plan: p, windows: devinWindowsFromCachedPlan(p, nowMs) })).find((x) => x.windows.length > 0);
      if (cached) {
        return {
          accountEmail: typeof cached.plan.accountIdentityText === 'string' ? cached.plan.accountIdentityText : null,
          planTitle: cached.plan.planName || null,
          quotaWindows: cached.windows,
          resetCreditsText: null,
          quotaHint: servers.length === 0 ? '显示 Devin 客户端缓存的额度 · 打开客户端后自动刷新' : '显示 Devin 客户端缓存的额度',
          _ok: true,
          _errorKind: null,
        };
      }
      return {
        ...empty,
        quotaHint: servers.length === 0
          ? '未检测到运行中的 Devin · 打开客户端后自动同步'
          : '未检测到 Devin 登录态 · 登录客户端后自动同步',
      };
    }

    for (const srv of servers.slice(0, 3)) {
      for (const port of srv.ports || []) {
        try {
          const metadata = {
            ideName: 'windsurf',
            ideVersion: srv.version || '3.0.0',
            extensionName: 'windsurf',
            extensionVersion: '0.2.0',
            locale: 'en',
            os: 'macos',
            hardware: process.arch,
            apiKey: auth.apiKey,
          };
          const res = await postDevinLsJson(
            port,
            srv.csrf,
            '/exa.language_server_pb.LanguageServerService/GetUserStatus',
            metadata
          );
          if (res.status !== 200) continue;
          const json = JSON.parse(res.body);
          const us = json?.userStatus;
          if (!us) continue;
          const quotaWindows = devinWindowsFromPlanStatus(us.planStatus, nowMs);
          return {
            accountEmail: us.email || null,
            planTitle: us.planStatus?.planInfo?.planName || null,
            quotaWindows,
            resetCreditsText: null,
            quotaHint: quotaWindows.length === 0 ? '暂无可用 Devin 配额窗口 · 请在客户端内查看' : null,
            _ok: true,
            _errorKind: null,
          };
        } catch {}
      }
    }
    return {
      ...empty,
      quotaHint: '暂无法连接 Devin 本地服务 · 请点击刷新重试',
      _errorKind: 'network',
    };
  } catch {
    return { ...empty, quotaHint: '暂无法读取 Devin 额度 · 请点击刷新重试', _errorKind: 'network' };
  }
}

function toSqliteFileUri(dbPath, query = 'immutable=1') {
  const encoded = String(dbPath || '')
    .replace(/%/g, '%25')
    .replace(/#/g, '%23')
    .replace(/\?/g, '%3F');
  return query ? `file:${encoded}?${query}` : `file:${encoded}`;
}

function normalizeCursorCookieInput(raw) {
  if (typeof raw !== 'string') return null;
  let text = raw.trim();
  if (!text) return null;
  if (text.toLowerCase().startsWith('cookie:')) {
    text = text.slice(7).trim();
  }
  if (!text) return null;
  if (text.includes('WorkosCursorSessionToken=')) return text;
  if (/^[A-Za-z0-9_.-]+\s*=(?!=)\s*\S/.test(text)) return text;
  return `WorkosCursorSessionToken=${encodeURIComponent(text)}`;
}

function readCodexBarCursorSessionCookie() {
  try {
    const p = join(homedir(), 'Library/Application Support/CodexBar/cursor-session.json');
    if (!existsSync(p)) return null;
    const raw = JSON.parse(readFileSync(p, 'utf8'));
    if (typeof raw?.cookieHeader === 'string' && raw.cookieHeader.trim()) {
      return raw.cookieHeader.trim();
    }
    if (Array.isArray(raw?.cookies)) {
      const pairs = raw.cookies
        .filter((c) => c && c.name && c.value)
        .map((c) => `${c.name}=${c.value}`);
      if (pairs.length > 0) return pairs.join('; ');
    }
    if (Array.isArray(raw)) {
      const pairs = raw
        .filter((c) => c && c.name && c.value)
        .map((c) => `${c.name}=${c.value}`);
      if (pairs.length > 0) return pairs.join('; ');
    }
  } catch {}
  return null;
}

export function decryptCursorSafeStorageToken(encryptedValue, passwords = []) {
  if (typeof encryptedValue !== 'string') return null;
  const prefix = 'cursor-safe-storage:v1:';
  if (!encryptedValue.startsWith(prefix)) return null;
  const b64 = encryptedValue.slice(prefix.length).trim();
  if (!b64) return null;
  const encrypted = Buffer.from(b64, 'base64');
  if (encrypted.length <= 3 || encrypted.subarray(0, 3).toString('utf8') !== 'v10') return null;
  const payload = encrypted.subarray(3);
  if (payload.length === 0 || payload.length % 16 !== 0) return null;
  const iv = Buffer.alloc(16, 0x20);

  for (const password of passwords) {
    if (typeof password !== 'string' || !password) continue;
    try {
      const key = getSafeStorageDerivedKey(password);
      const decipher = createDecipheriv('aes-128-cbc', key, iv);
      const dec = Buffer.concat([decipher.update(payload), decipher.final()]).toString('utf8').trim();
      if (dec && dec.split('.').length >= 3) {
        return dec;
      }
    } catch {}
  }
  return null;
}

function decodeSqliteItemValue(val) {
  if (typeof val === 'string') return val;
  if (val instanceof Uint8Array || Buffer.isBuffer(val)) {
    const buf = Buffer.from(val);
    if (buf.length >= 2 && buf.length % 2 === 0) {
      let looksUtf16Le = true;
      for (let i = 0; i < buf.length; i += 2) {
        if (buf[i] < 1 || buf[i] >= 128 || buf[i + 1] !== 0) {
          looksUtf16Le = false;
          break;
        }
      }
      if (looksUtf16Le) return buf.toString('utf16le');
    }
    return buf.toString('utf8');
  }
  return null;
}

function readCursorStateDb(dbPath) {
  if (!existsSync(dbPath)) return null;
  const openRead = (target) => {
    const db = new DatabaseSync(target, { readOnly: true });
    try {
      const getVal = (key) => decodeSqliteItemValue(db.prepare('SELECT value FROM ItemTable WHERE key = ? LIMIT 1').get(key)?.value);
      return {
        email: getVal('cursorAuth/cachedEmail') || null,
        membership: getVal('cursorAuth/stripeMembershipType') || null,
        cachedTeam: getVal('cursorAuth/cachedTeam') || null,
        accessToken: getVal('cursorAuth/accessToken') || null,
        authId: getVal('cursorAuth/stripeMembershipAuthId') || null,
      };
    } finally {
      db.close();
    }
  };
  try {
    return openRead(dbPath);
  } catch {
    if (!existsSync(`${dbPath}-wal`) && !existsSync(`${dbPath}-shm`)) {
      try {
        return openRead(toSqliteFileUri(dbPath, 'immutable=1'));
      } catch {}
    }
    return null;
  }
}

function resolveCursorJwtCookie(rawToken, { safeStoragePasswords = [] } = {}) {
  if (typeof rawToken !== 'string') return null;
  let trimmed = rawToken.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('cursor-safe-storage:')) {
    const decrypted = decryptCursorSafeStorageToken(trimmed, safeStoragePasswords);
    if (!decrypted) return { encryptedNeedsKeychain: true };
    trimmed = decrypted;
  }
  const payload = decodeJwtPayload(trimmed);
  if (!payload || typeof payload.sub !== 'string') return null;
  if (typeof payload.exp === 'number' && payload.exp * 1000 <= Date.now() + 60_000) {
    return null;
  }
  const userId = payload.sub.split('|').filter(Boolean).pop();
  if (!userId) return null;
  return {
    userId,
    email: typeof payload.email === 'string' ? payload.email : null,
    cookieHeader: `WorkosCursorSessionToken=${userId}%3A%3A${trimmed}`,
  };
}

function readCursorAgentCookie(homeDir = homedir()) {
  const cfgHome =
    process.env.XDG_CONFIG_HOME?.startsWith('/') ? process.env.XDG_CONFIG_HOME : join(homeDir, '.config');
  for (const p of [join(cfgHome, 'cursor', 'auth.json'), join(homeDir, '.cursor', 'auth.json')]) {
    try {
      if (!existsSync(p)) continue;
      const obj = JSON.parse(readFileSync(p, 'utf8'));
      const res = resolveCursorJwtCookie(obj?.accessToken || obj?.token);
      if (res?.cookieHeader) return res.cookieHeader;
    } catch {}
  }
  return null;
}

export async function cursorApiFetch(
  url,
  cookieHeader,
  { method = 'GET', body = null, timeoutMs = 8000 } = {}
) {
  const headers = {
    Cookie: cookieHeader,
    Accept: 'application/json',
    Origin: 'https://cursor.com',
    Referer: 'https://cursor.com/dashboard?tab=usage',
    'User-Agent':
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
  };
  if (body !== null) {
    headers['Content-Type'] = 'application/json';
  }
  return httpRequestJson(url, { method, headers, body, timeoutMs });
}

export async function cursorApiJson(
  url,
  cookieHeader,
  { method = 'GET', body = null, timeoutMs = 8000 } = {}
) {
  const res = await cursorApiFetch(url, cookieHeader, { method, body, timeoutMs });
  return res.ok ? res.data : null;
}

export async function resolveCursorCookieCandidates({
  cursorCookie = null,
  safeStoragePasswords = [],
  allowSilentKeychain = false,
  homeDir = homedir(),
  stateDir = undefined,
} = {}) {
  const seen = new Set();
  const candidates = [];
  let hasEncryptedTokenWithoutKey = false;
  let dbMeta = null;

  const pushCandidate = (hdr, source) => {
    const normalized = normalizeCursorCookieInput(hdr);
    if (!normalized || seen.has(normalized)) return;
    seen.add(normalized);
    candidates.push({ cookieHeader: normalized, source });
  };

  pushCandidate(cursorCookie, 'config');

  const dbPath = join(homeDir, 'Library/Application Support/Cursor/User/globalStorage/state.vscdb');
  dbMeta = readCursorStateDb(dbPath);
  if (dbMeta?.accessToken) {
    let passwords = [...safeStoragePasswords];
    if (
      dbMeta.accessToken.startsWith('cursor-safe-storage:') &&
      passwords.length === 0 &&
      allowSilentKeychain
    ) {
      const helperBin = resolveAppHelperBin();
      if (helperBin) {
        const tok = readDaemonToken(stateDir);
        const helperEnv = tok ? { ...process.env, AI_TURN_METER_HELPER_TOKEN: tok } : process.env;
        const res = await runProcessWithStdin(helperBin, ['--read-cursor-safe-storage'], '', 2000, { env: helperEnv });
        if (res.ok && res.stdout.trim()) {
          try {
            const parsed = JSON.parse(res.stdout);
            if (Array.isArray(parsed?.passwords)) {
              passwords = parsed.passwords.filter((p) => typeof p === 'string' && p.length > 0);
            }
          } catch {}
        }
      }
    }
    const jwtRes = resolveCursorJwtCookie(dbMeta.accessToken, { safeStoragePasswords: passwords });
    if (jwtRes?.cookieHeader) {
      pushCandidate(jwtRes.cookieHeader, 'cursor-app-db');
    } else if (jwtRes?.encryptedNeedsKeychain) {
      hasEncryptedTokenWithoutKey = true;
    }
  }

  pushCandidate(readCodexBarCursorSessionCookie(), 'codexbar-cache');
  pushCandidate(readCursorAgentCookie(homeDir), 'cursor-agent');

  return { candidates, dbMeta, hasEncryptedTokenWithoutKey };
}

export function resolveCursorCookieHeader(cursorCookie = null) {
  const direct = normalizeCursorCookieInput(cursorCookie);
  if (direct) return direct;
  const dbPath = join(homedir(), 'Library/Application Support/Cursor/User/globalStorage/state.vscdb');
  const dbMeta = readCursorStateDb(dbPath);
  const jwtRes = resolveCursorJwtCookie(dbMeta?.accessToken);
  if (jwtRes?.cookieHeader) return jwtRes.cookieHeader;
  return readCodexBarCursorSessionCookie() || readCursorAgentCookie();
}

export function parseCursorQuotaSummary(
  summary,
  {
    nowMs = Date.now(),
    accountEmail = null,
    planTitle = null,
    teamBudget = null,
    reqUsage = null,
    sandUsage = null,
    unifiedUsage = null,
  } = {}
) {
  if (!summary || typeof summary !== 'object') {
    return { accountEmail, planTitle, quotaWindows: [], resetCreditsText: null };
  }

  const resolvedEmail = accountEmail || summary.email || null;
  const startMs = summary.billingCycleStart ? Date.parse(summary.billingCycleStart) : NaN;
  const endMs = summary.billingCycleEnd ? Date.parse(summary.billingCycleEnd) : NaN;
  const cycleSecs =
    Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs
      ? (endMs - startMs) / 1000
      : 30 * 86400;
  const resetAtMs = Number.isFinite(endMs) ? endMs : null;

  const plan = summary.individualUsage?.plan;
  const overall = summary.individualUsage?.overall;
  const pooled = summary.teamUsage?.pooled;

  const hasAutoPct = typeof plan?.autoPercentUsed === 'number' && Number.isFinite(plan.autoPercentUsed);
  const hasApiPct = typeof plan?.apiPercentUsed === 'number' && Number.isFinite(plan.apiPercentUsed);
  const hasTotalPct = typeof plan?.totalPercentUsed === 'number' && Number.isFinite(plan.totalPercentUsed);
  const hasPlanCents =
    typeof plan?.limit === 'number' &&
    Number.isFinite(plan.limit) &&
    plan.limit > 0 &&
    typeof plan?.used === 'number' &&
    Number.isFinite(plan.used);

  const sandStartMs = sandUsage?.currentPeriodStart ? Date.parse(sandUsage.currentPeriodStart) : NaN;
  const sandResetMs = sandUsage?.nextResetTimestampUtc ? Date.parse(sandUsage.nextResetTimestampUtc) : NaN;
  const sandWindowSecs =
    Number.isFinite(sandStartMs) && Number.isFinite(sandResetMs) && sandResetMs > sandStartMs
      ? (sandResetMs - sandStartMs) / 1000
      : 7 * 86400;
  const sandHasLimit =
    typeof sandUsage?.includedLimitZero === 'boolean'
      ? !sandUsage.includedLimitZero
      : Boolean(sandUsage?.hasNonZeroIncludedLimit);
  const sandUsedPct =
    typeof sandUsage?.usagePercent === 'number' && Number.isFinite(sandUsage.usagePercent)
      ? sandUsage.usagePercent
      : null;
  const hasUnifiedWeekly = Boolean(
    sandUsage?.isUnified &&
      sandHasLimit &&
      sandUsedPct !== null &&
      Number.isFinite(sandResetMs) &&
      sandResetMs > nowMs
  );
  const hasGrokBotPool = Boolean(
    !hasUnifiedWeekly &&
      sandHasLimit &&
      sandUsedPct !== null &&
      (sandUsage?.grokPlanLabel || (Number.isFinite(sandResetMs) && sandResetMs > nowMs))
  );

  const quotaWindows = [];

  if (hasUnifiedWeekly && !hasAutoPct && !hasApiPct) {
    const win = computeQuotaWindow({
      id: 'cursor-weekly',
      title: '每周共享池',
      usedPct: sandUsedPct,
      windowSeconds: sandWindowSecs,
      resetAtMs: sandResetMs,
      nowMs,
    });
    if (win) quotaWindows.push(win);
  } else if (hasAutoPct || hasApiPct) {
    // Cursor's dual-pool plans track Auto/Composer ("Cursor Models") and third-party API ("Other Models")
    // separately; surfacing both pools matches Cursor's dashboard and avoids mixing the $20 API pool cap into total%.
    if (hasAutoPct) {
      const autoWin = computeQuotaWindow({
        id: 'cursor-auto',
        title: 'Cursor 模型',
        usedPct: plan.autoPercentUsed,
        windowSeconds: cycleSecs,
        resetAtMs,
        nowMs,
      });
      if (autoWin) quotaWindows.push(autoWin);
    }
    if (hasApiPct) {
      const apiWin = computeQuotaWindow({
        id: 'cursor-api',
        title: '其他模型',
        usedPct: plan.apiPercentUsed,
        windowSeconds: cycleSecs,
        resetAtMs,
        nowMs,
      });
      if (apiWin) quotaWindows.push(apiWin);
    }
  } else {
    let usedUSD = null;
    let limitUSD = null;
    let usedPct = null;
    let includeBudgetNote = false;

    if (
      teamBudget &&
      Number.isFinite(teamBudget.limitUSD) &&
      teamBudget.limitUSD > 0 &&
      Number.isFinite(teamBudget.usedUSD) &&
      teamBudget.usedUSD >= 0
    ) {
      usedUSD = teamBudget.usedUSD;
      limitUSD = teamBudget.limitUSD;
      usedPct = (usedUSD / limitUSD) * 100;
      includeBudgetNote = true;
    } else if (hasTotalPct || hasPlanCents) {
      if (hasTotalPct) {
        usedPct = plan.totalPercentUsed;
      } else {
        usedPct = (plan.used / plan.limit) * 100;
      }
      if (hasPlanCents) {
        usedUSD = plan.used / 100;
        limitUSD = plan.limit / 100;
        const pctFromCents = (usedUSD / limitUSD) * 100;
        // Only attach "$used / $limit" when consistent with usedPct so API caps never contradict percentage bars.
        includeBudgetNote = !hasTotalPct || Math.abs(pctFromCents - usedPct) < 5;
      }
    } else if (
      overall &&
      typeof overall.limit === 'number' &&
      Number.isFinite(overall.limit) &&
      overall.limit > 0 &&
      typeof overall.used === 'number' &&
      Number.isFinite(overall.used)
    ) {
      usedUSD = overall.used / 100;
      limitUSD = overall.limit / 100;
      usedPct = (overall.used / overall.limit) * 100;
      includeBudgetNote = true;
    } else if (
      pooled &&
      typeof pooled.limit === 'number' &&
      Number.isFinite(pooled.limit) &&
      pooled.limit > 0 &&
      typeof pooled.used === 'number' &&
      Number.isFinite(pooled.used)
    ) {
      usedUSD = pooled.used / 100;
      limitUSD = pooled.limit / 100;
      usedPct = (pooled.used / pooled.limit) * 100;
      includeBudgetNote = true;
    }

    if (usedPct !== null) {
      const budgetNote =
        includeBudgetNote && usedUSD !== null && limitUSD !== null && limitUSD > 0
          ? `已用 $${usedUSD.toFixed(2)} / $${Math.round(limitUSD)}`
          : null;
      const win = computeQuotaWindow({
        id: 'cursor-plan',
        title: '套餐额度',
        usedPct,
        windowSeconds: cycleSecs,
        resetAtMs,
        nowMs,
        extraNote: budgetNote,
      });
      if (win) quotaWindows.push(win);
    } else if (reqUsage) {
      const maxReq = Number(reqUsage?.['gpt-4']?.maxRequestUsage);
      const usedReq = Number(reqUsage?.['gpt-4']?.numRequestsTotal ?? reqUsage?.['gpt-4']?.numRequests);
      if (Number.isFinite(maxReq) && maxReq > 0 && Number.isFinite(usedReq) && usedReq >= 0) {
        const win = computeQuotaWindow({
          id: 'cursor-requests',
          title: '快速请求',
          usedPct: (usedReq / maxReq) * 100,
          windowSeconds: cycleSecs,
          resetAtMs,
          nowMs,
          extraNote: `${Math.round(usedReq)} / ${Math.round(maxReq)} 次`,
        });
        if (win) quotaWindows.push(win);
      }
    }
  }

  // Append standalone Grok Bot / Sand weekly quota pool when present alongside dual-pool plans.
  if (hasGrokBotPool) {
    const rawLabel = typeof sandUsage?.grokPlanLabel === 'string' && sandUsage.grokPlanLabel.trim()
      ? sandUsage.grokPlanLabel.trim().replace(/\s+plan$/i, '')
      : 'Grok Bot';
    const grokWin = computeQuotaWindow({
      id: 'cursor-grok-bot',
      title: rawLabel,
      usedPct: sandUsedPct,
      windowSeconds: sandWindowSecs,
      resetAtMs: Number.isFinite(sandResetMs) ? sandResetMs : null,
      nowMs,
    });
    if (grokWin) quotaWindows.push(grokWin);
  }

  let resetCreditsText = null;
  if (
    unifiedUsage &&
    typeof unifiedUsage.usedCents === 'number' &&
    Number.isFinite(unifiedUsage.usedCents) &&
    unifiedUsage.usedCents >= 0 &&
    typeof unifiedUsage.limitCents === 'number' &&
    Number.isFinite(unifiedUsage.limitCents) &&
    unifiedUsage.limitCents > 0
  ) {
    resetCreditsText = `$${(unifiedUsage.usedCents / 100).toFixed(2)} / $${(unifiedUsage.limitCents / 100).toFixed(2)}`;
  } else {
    const indOnDemand = summary.individualUsage?.onDemand;
    const teamOnDemand = summary.teamUsage?.onDemand;
    const onDemand =
      indOnDemand && (typeof indOnDemand.used === 'number' || typeof indOnDemand.limit === 'number')
        ? indOnDemand
        : teamOnDemand;
    const onDemandUsed = onDemand?.used;
    const onDemandLimit = onDemand?.limit;
    if (
      typeof onDemandUsed === 'number' &&
      Number.isFinite(onDemandUsed) &&
      onDemandUsed >= 0 &&
      onDemand?.enabled !== false &&
      (onDemandUsed > 0 || (typeof onDemandLimit === 'number' && Number.isFinite(onDemandLimit) && onDemandLimit > 0))
    ) {
      const usdStr = `$${(onDemandUsed / 100).toFixed(2)}`;
      resetCreditsText =
        typeof onDemandLimit === 'number' && Number.isFinite(onDemandLimit) && onDemandLimit > 0
          ? `${usdStr} / $${(onDemandLimit / 100).toFixed(2)}`
          : `${usdStr} / 无上限`;
    }
  }

  return {
    accountEmail: resolvedEmail,
    planTitle: planTitle || (summary.membershipType ? String(summary.membershipType) : null),
    quotaWindows,
    resetCreditsText,
  };
}

export async function fetchCursorQuota(
  nowMs = Date.now(),
  { allowNetwork = true, cursorCookie = null, safeStoragePasswords = [], stateDir = undefined } = {}
) {
  let accountEmail = null;
  let planTitle = null;
  let teamId = null;
  let userId = null;

  const { candidates, dbMeta, hasEncryptedTokenWithoutKey } = await resolveCursorCookieCandidates({
    cursorCookie,
    safeStoragePasswords,
    allowSilentKeychain: allowNetwork,
    stateDir,
  });

  if (dbMeta) {
    accountEmail = dbMeta.email || null;
    const membership = dbMeta.membership;
    let teamName = null;
    try {
      const teamObj = JSON.parse(dbMeta.cachedTeam || 'null');
      teamName = teamObj?.name || null;
      if (typeof teamObj?.teamId === 'number') teamId = teamObj.teamId;
    } catch {}
    if (typeof dbMeta.authId === 'string' && dbMeta.authId.includes('|')) {
      userId = dbMeta.authId.split('|').filter(Boolean).pop() || null;
    }
    const planNames = {
      enterprise: 'Enterprise',
      pro: 'Pro',
      pro_plus: 'Pro+',
      ultra: 'Ultra',
      team: 'Team',
      free: 'Free',
      free_trial: 'Pro Trial',
      hobby: 'Hobby',
    };
    const basePlan = membership ? planNames[String(membership).toLowerCase()] || String(membership) : null;
    planTitle = basePlan && teamName ? `${basePlan} · ${teamName}` : basePlan || teamName;
  }

  if (candidates.length === 0 || !allowNetwork) {
    let quotaHint = null;
    if (allowNetwork) {
      quotaHint = hasEncryptedTokenWithoutKey
        ? '检测到本机 Cursor 已登录，请点下方「读取本机登录」或「网页登录」授权同步'
        : '需连接 Cursor 会话，才可同步套餐剩余百分比与重置时间';
    }
    return {
      accountEmail,
      planTitle,
      quotaWindows: [],
      resetCreditsText: null,
      quotaHint,
      hasEncryptedTokenWithoutKey,
      _ok: false,
      _errorKind: candidates.length === 0 ? 'no_credentials' : null,
    };
  }

  let activeCookie = null;
  let summary = null;
  let authMe = null;
  let sandUsage = null;
  let lastErrorKind = null;
  let lastStatus = null;
  const dbUserId = userId;
  let activeUserId = dbUserId;

  for (const cand of candidates) {
    const hdr = cand.cookieHeader;
    let candUserId = dbUserId;
    try {
      const m = decodeURIComponent(hdr).match(/WorkosCursorSessionToken=([^;\s]+?)::/);
      if (m?.[1]) candUserId = m[1];
    } catch {}

    const [sumRes, meRes, sandRes] = await Promise.all([
      cursorApiFetch('https://cursor.com/api/usage-summary', hdr, { timeoutMs: 8000 }),
      cursorApiFetch('https://cursor.com/api/auth/me', hdr, { timeoutMs: 6000 }),
      cursorApiFetch('https://cursor.com/api/dashboard/get-sand-usage-status', hdr, {
        method: 'POST',
        body: {},
        timeoutMs: 5000,
      }),
    ]);

    if (sumRes.ok && sumRes.data) {
      activeCookie = hdr;
      activeUserId = candUserId;
      summary = sumRes.data;
      authMe = meRes.ok ? meRes.data : null;
      sandUsage = sandRes.ok ? sandRes.data : null;
      break;
    }

    lastStatus = sumRes.status;
    lastErrorKind = lastStatus === 429 ? 'rate_limit' : sumRes.errorKind;
    if (lastErrorKind === 'network' || lastErrorKind === 'rate_limit' || lastStatus >= 500) break;
  }

  if (!summary || !activeCookie) {
    let quotaHint = null;
    if (lastErrorKind === 'unauthorized') {
      quotaHint = hasEncryptedTokenWithoutKey
        ? '当前 Cookie 已过期，请点下方「读取本机登录」或「重新登录」'
        : 'Cursor 会话已过期，请点击下方重新登录同步额度';
    } else if (lastErrorKind === 'rate_limit') {
      quotaHint = 'Cursor 额度查询已限流，请稍后刷新';
    } else if (lastStatus >= 500) {
      quotaHint = `Cursor 额度服务暂时不可用（HTTP ${lastStatus}）`;
    } else if (lastErrorKind === 'parse') {
      quotaHint = 'Cursor 额度接口返回了无法解析的内容';
    } else if (lastErrorKind === 'network' || lastErrorKind === 'http') {
      quotaHint = '无法连接 cursor.com 配额接口，请检查网络或系统代理';
    }
    return {
      accountEmail,
      planTitle,
      quotaWindows: [],
      resetCreditsText: null,
      quotaHint,
      hasEncryptedTokenWithoutKey,
      _ok: false,
      _errorKind: lastErrorKind,
      _httpStatus: lastStatus,
    };
  }

  userId = activeUserId;
  if (authMe?.email) accountEmail = authMe.email;
  else if (!accountEmail && summary.email) accountEmail = summary.email;
  if (!userId && typeof authMe?.sub === 'string' && authMe.sub) {
    userId = authMe.sub.split('|').filter(Boolean).pop() || null;
  }

  const plan = summary.individualUsage?.plan;
  const hasPlanData = Boolean(
    plan &&
      (typeof plan.autoPercentUsed === 'number' ||
        typeof plan.apiPercentUsed === 'number' ||
        typeof plan.totalPercentUsed === 'number' ||
        (typeof plan.limit === 'number' && plan.limit > 0))
  );

  let unifiedUsage = null;
  if (summary.limitType === 'user' && summary.isUnlimited === false) {
    const v2Res = await cursorApiFetch(
      'https://cursor.com/api/dashboard/v2/usage-status?scope=user',
      activeCookie,
      { timeoutMs: 5000 }
    );
    if (v2Res.ok && v2Res.data && typeof v2Res.data.usedCents === 'number') {
      unifiedUsage = v2Res.data;
    }
  }

  let teamBudget = null;
  if (
    !hasPlanData &&
    (summary.membershipType === 'enterprise' ||
      summary.membershipType === 'team' ||
      summary.isTeam ||
      summary.limitType === 'team') &&
    (accountEmail || userId)
  ) {
    const teamsRes = await cursorApiJson('https://cursor.com/api/dashboard/teams', activeCookie, {
      method: 'POST',
      body: {},
    });
    const teams = Array.isArray(teamsRes?.teams) ? teamsRes.teams : [];
    const targetTeamId =
      teams.find((t) => t.id === teamId)?.id ??
      (teams.length === 1 ? teams[0]?.id : teamId);
    if (typeof targetTeamId === 'number') {
      const spendRes = await cursorApiJson('https://cursor.com/api/dashboard/get-team-spend', activeCookie, {
        method: 'POST',
        body: {
          teamId: targetTeamId,
          page: 1,
          pageSize: 50,
          ...(accountEmail ? { search: accountEmail } : {}),
        },
      });
      const members = Array.isArray(spendRes?.teamMemberSpend) ? spendRes.teamMemberSpend : [];
      const me = members.find(
        (m) =>
          (m.email && accountEmail && m.email.toLowerCase() === accountEmail.toLowerCase()) ||
          (userId && m.userId === userId)
      );
      if (me) {
        const effLimit = Number(me.effectivePerUserLimitDollars ?? me.monthlyLimitDollars);
        const spendCents = Number(me.overallSpendCents);
        if (Number.isFinite(effLimit) && effLimit > 0 && Number.isFinite(spendCents) && spendCents >= 0) {
          teamBudget = { usedUSD: spendCents / 100, limitUSD: effLimit };
        }
      }
    }
  }

  let reqUsage = null;
  const hasAnyFallback = Boolean(
    hasPlanData ||
      teamBudget ||
      (summary.individualUsage?.overall && summary.individualUsage.overall.limit > 0) ||
      (summary.teamUsage?.pooled && summary.teamUsage.pooled.limit > 0)
  );
  if (!hasAnyFallback && userId) {
    reqUsage = await cursorApiJson(
      `https://cursor.com/api/usage?user=${encodeURIComponent(userId)}`,
      activeCookie
    );
  }

  const parsed = parseCursorQuotaSummary(summary, {
    nowMs,
    accountEmail,
    planTitle,
    teamBudget,
    reqUsage,
    sandUsage,
    unifiedUsage,
  });

  return {
    ...parsed,
    resolvedCookieHeader: activeCookie,
    hasEncryptedTokenWithoutKey,
    quotaHint: parsed.quotaWindows.length === 0 ? '未读取到套餐限额，可刷新或重新登录确认套餐状态' : null,
    _ok: true,
    _errorKind: null,
  };
}

export function normalizeClaudeCookieInput(raw) {
  if (typeof raw !== 'string') return null;
  let text = raw.trim();
  if (!text) return null;
  if (text.toLowerCase().startsWith('cookie:')) {
    text = text.slice(7).trim();
  }
  if (!text) return null;
  if (/^[A-Za-z0-9_.-]+\s*=(?!=)\s*\S/.test(text)) return text;
  return `sessionKey=${encodeURIComponent(text)}`;
}

export function decryptElectronSafeStorageBuffer(encryptedBuf, passwords = [], validator = null) {
  const buf = Buffer.isBuffer(encryptedBuf)
    ? encryptedBuf
    : encryptedBuf instanceof Uint8Array
      ? Buffer.from(encryptedBuf)
      : null;
  if (!buf || buf.length <= 3) return null;
  const prefix = buf.subarray(0, 3).toString('utf8');
  if (prefix !== 'v10' && prefix !== 'v11') return null;
  const payload = buf.subarray(3);
  if (payload.length === 0 || payload.length % 16 !== 0) return null;
  const iv = Buffer.alloc(16, 0x20);

  for (const password of passwords) {
    if (typeof password !== 'string' || !password) continue;
    try {
      const key = getSafeStorageDerivedKey(password);
      const decipher = createDecipheriv('aes-128-cbc', key, iv);
      const dec = Buffer.concat([decipher.update(payload), decipher.final()]);
      if (dec.length > 0 && (typeof validator !== 'function' || validator(dec))) {
        return dec;
      }
    } catch {}
  }
  return null;
}

export function decryptClaudeSafeStorageString(b64Value, passwords = []) {
  if (typeof b64Value !== 'string' || !b64Value.trim()) return null;
  let buf;
  try {
    buf = Buffer.from(b64Value.trim(), 'base64');
  } catch {
    return null;
  }
  const dec = decryptElectronSafeStorageBuffer(buf, passwords, (candidate) => {
    const s = candidate.toString('utf8').replace(/\0+$/g, '').trim();
    return Boolean(s && !/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffd]/.test(s));
  });
  if (!dec) return null;
  const text = dec.toString('utf8').trim();
  return text || null;
}

export function decryptClaudeCookieValue(encryptedBuf, hostKey, passwords = [], metaVersion = 24) {
  const expectedHash =
    Number(metaVersion) >= 24 ? createHash('sha256').update(String(hostKey || '')).digest() : null;
  const extractCookieSlice = (dec) => {
    if (expectedHash && dec.length >= 32) {
      const head = dec.subarray(0, 32);
      if (head.equals(expectedHash)) {
        return dec.subarray(32);
      }
      let nonPrintable = 0;
      for (let i = 0; i < 32; i += 1) {
        if (head[i] < 0x20 || head[i] > 0x7e) nonPrintable += 1;
      }
      if (nonPrintable > 0) {
        return dec.subarray(32);
      }
    }
    return dec;
  };
  const dec = decryptElectronSafeStorageBuffer(encryptedBuf, passwords, (candidate) => {
    const slice = extractCookieSlice(candidate);
    const val = slice.toString('utf8').replace(/\0+$/g, '').trim();
    return Boolean(val && /^[\x20-\x7e]+$/.test(val));
  });
  if (!dec) return null;
  const val = extractCookieSlice(dec).toString('utf8').replace(/\0+$/g, '').trim();
  return val || null;
}

export function parseClaudeCliCredentialsJson(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) return null;
  try {
    const parsed = JSON.parse(rawText);
    if (!parsed || typeof parsed !== 'object') return null;
    const oauth = parsed.claudeAiOauth && typeof parsed.claudeAiOauth === 'object' ? parsed.claudeAiOauth : parsed;
    const token =
      typeof oauth.accessToken === 'string' && oauth.accessToken.trim()
        ? oauth.accessToken.trim()
        : typeof oauth.token === 'string' && oauth.token.trim()
          ? oauth.token.trim()
          : null;
    if (!token) return null;
    return {
      token,
      expiresAt: typeof oauth.expiresAt === 'number' && Number.isFinite(oauth.expiresAt) ? oauth.expiresAt : null,
      subscriptionType: typeof oauth.subscriptionType === 'string' ? oauth.subscriptionType : null,
      rateLimitTier: typeof oauth.rateLimitTier === 'string' ? oauth.rateLimitTier : null,
      source: 'cli-oauth',
    };
  } catch {
    return null;
  }
}

export function extractOAuthTokensFromClaudeConfig(
  configObj,
  safeStoragePasswords = [],
  nowMs = Date.now()
) {
  if (!configObj || typeof configObj !== 'object') {
    return { tokens: [], hasEncryptedOAuthCache: false, lastKnownAccountUuid: null, fallbackOrgUuid: null };
  }
  const lastKnownAccountUuid =
    typeof configObj.lastKnownAccountUuid === 'string' && configObj.lastKnownAccountUuid.trim()
      ? configObj.lastKnownAccountUuid.trim().toLowerCase()
      : null;

  let fallbackOrgUuid = null;
  for (const k of Object.keys(configObj)) {
    const m = k.match(/^dxt:allowlist(?:Enabled|LastUpdated|Cache):([0-9a-fA-F-]{36})$/);
    if (m?.[1]) {
      fallbackOrgUuid = m[1];
      break;
    }
  }

  const tokens = [];
  const seen = new Set();
  let hasEncryptedOAuthCache = false;

  for (const cacheKey of ['oauth:tokenCacheV2', 'oauth:tokenCache']) {
    const rawCache = configObj[cacheKey];
    if (!rawCache) continue;
    let parsedCache = null;
    if (typeof rawCache === 'object' && !Array.isArray(rawCache)) {
      parsedCache = rawCache;
    } else if (typeof rawCache === 'string' && rawCache.trim()) {
      const trimmed = rawCache.trim();
      if (trimmed.startsWith('{')) {
        try {
          parsedCache = JSON.parse(trimmed);
        } catch {}
      } else {
        const decrypted = decryptClaudeSafeStorageString(trimmed, safeStoragePasswords);
        if (!decrypted) {
          hasEncryptedOAuthCache = true;
        } else {
          try {
            parsedCache = JSON.parse(decrypted);
          } catch {}
        }
      }
    }
    if (!parsedCache || typeof parsedCache !== 'object') continue;
    for (const [entryKey, entry] of Object.entries(parsedCache)) {
      if (!entry || typeof entry !== 'object') continue;
      const token =
        typeof entry.token === 'string' && entry.token.trim()
          ? entry.token.trim()
          : typeof entry.accessToken === 'string' && entry.accessToken.trim()
            ? entry.accessToken.trim()
            : null;
      if (!token || seen.has(token)) continue;
      const rawExp =
        typeof entry.expiresAt === 'number' && Number.isFinite(entry.expiresAt) ? entry.expiresAt : null;
      const expiresAt = rawExp !== null && rawExp > 0 && rawExp < 1e12 ? rawExp * 1000 : rawExp;
      if (expiresAt !== null && expiresAt > 0 && expiresAt <= nowMs + 30_000) continue;
      seen.add(token);
      const acctMatch = entryKey.match(/^acct:([^|]+)\|/);
      const matchesAccount = Boolean(
        lastKnownAccountUuid && acctMatch?.[1] && acctMatch[1].toLowerCase() === lastKnownAccountUuid
      );
      tokens.push({
        token,
        expiresAt,
        subscriptionType: typeof entry.subscriptionType === 'string' ? entry.subscriptionType : null,
        rateLimitTier: typeof entry.rateLimitTier === 'string' ? entry.rateLimitTier : null,
        matchesAccount,
        source: cacheKey,
      });
    }
  }

  tokens.sort((a, b) => {
    if (a.matchesAccount !== b.matchesAccount) return a.matchesAccount ? -1 : 1;
    return (b.expiresAt || 0) - (a.expiresAt || 0);
  });

  return { tokens, hasEncryptedOAuthCache, lastKnownAccountUuid, fallbackOrgUuid };
}

function chromiumExpiresUtcToMs(expiresUtc) {
  const n = Number(expiresUtc);
  if (!Number.isFinite(n) || n <= 0) return null;
  return n / 1000 - 11644473600000;
}

export function readClaudeDesktopCookies(cookiesDbPath, safeStoragePasswords = [], nowMs = Date.now()) {
  if (!cookiesDbPath || !existsSync(cookiesDbPath)) {
    return { cookieHeader: null, lastActiveOrg: null, hasEncryptedCookies: false };
  }
  const openRead = (target) => {
    const db = new DatabaseSync(target, { readOnly: true });
    try {
      const metaRow = db.prepare(`SELECT value FROM meta WHERE key = 'version' LIMIT 1`).get();
      const metaVersion = Number(metaRow?.value || 24);
      const colRows = db.prepare(`PRAGMA table_info(cookies)`).all();
      const colNames = new Set(colRows.map((c) => String(c?.name || '').toLowerCase()));
      const orderParts = [];
      if (colNames.has('last_access_utc')) orderParts.push('last_access_utc DESC');
      if (colNames.has('creation_utc')) orderParts.push('creation_utc DESC');
      orderParts.push('rowid DESC');
      const rows = db
        .prepare(
          `SELECT host_key, name, value, encrypted_value, CAST(expires_utc AS REAL) AS expires_utc
           FROM cookies
           WHERE (host_key = 'claude.ai' OR host_key = '.claude.ai' OR host_key LIKE '%.claude.ai')
           ORDER BY ${orderParts.join(', ')}`
        )
        .all();
      return { metaVersion, rows };
    } finally {
      db.close();
    }
  };

  let dbRes = null;
  try {
    dbRes = openRead(cookiesDbPath);
  } catch {
    if (!existsSync(`${cookiesDbPath}-wal`) && !existsSync(`${cookiesDbPath}-shm`)) {
      try {
        dbRes = openRead(toSqliteFileUri(cookiesDbPath, 'immutable=1'));
      } catch {}
    }
  }
  if (!dbRes) {
    return { cookieHeader: null, lastActiveOrg: null, hasEncryptedCookies: false };
  }

  const wantedNames = new Set([
    'sessionKey',
    'cf_clearance',
    '__cf_bm',
    'lastActiveOrg',
    'routingHint',
    'anthropic-device-id',
  ]);
  const resolved = new Map();
  let hasEncryptedCookies = false;

  for (const row of dbRes.rows) {
    const name = String(row?.name || '').trim();
    if (!wantedNames.has(name)) continue;
    const expMs = chromiumExpiresUtcToMs(row?.expires_utc);
    if (expMs !== null && expMs <= nowMs) continue;

    let val = typeof row?.value === 'string' && row.value.trim() ? row.value.trim() : null;
    if (!val && row?.encrypted_value && row.encrypted_value.length > 0) {
      val = decryptClaudeCookieValue(row.encrypted_value, row.host_key, safeStoragePasswords, dbRes.metaVersion);
      if (!val && name === 'sessionKey') {
        hasEncryptedCookies = true;
      }
    }
    if (!val) continue;
    if (!resolved.has(name)) {
      resolved.set(name, val);
    }
  }

  const sessionKey = resolved.get('sessionKey');
  const lastActiveOrg = resolved.get('lastActiveOrg') || null;
  if (!sessionKey) {
    return { cookieHeader: null, lastActiveOrg, hasEncryptedCookies };
  }

  const cookieHeader = Array.from(resolved.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');

  return { cookieHeader, lastActiveOrg, hasEncryptedCookies };
}

export function readClaudePlanUsageHistory(historyPath, nowMs = Date.now()) {
  if (!historyPath || !existsSync(historyPath)) return { orgUuid: null, latestSample: null };
  try {
    const parsed = JSON.parse(readFileSync(historyPath, 'utf8'));
    if (!parsed || !Array.isArray(parsed.samples) || parsed.samples.length === 0) {
      return { orgUuid: null, latestSample: null };
    }
    const samples = parsed.samples
      .filter((s) => s && typeof s === 'object' && typeof s.t === 'number')
      .sort((a, b) => b.t - a.t);
    if (samples.length === 0) return { orgUuid: null, latestSample: null };
    const newest = samples[0];
    const orgUuid = typeof newest.org === 'string' && newest.org.trim() ? newest.org.trim() : null;

    let uMap = null;
    if (parsed.version === 2 && newest.u && typeof newest.u === 'object') {
      uMap = newest.u;
    } else if (parsed.version === 1) {
      uMap = {};
      if (typeof newest.fh === 'number') uMap.fh = newest.fh;
      if (typeof newest.sd === 'number') uMap.sd = newest.sd;
    }
    const hasValues = Boolean(uMap && Object.values(uMap).some((v) => typeof v === 'number' && Number.isFinite(v)));
    const isFresh = nowMs - newest.t <= 2 * 3600 * 1000;
    return {
      orgUuid,
      latestSample: hasValues && isFresh ? { t: newest.t, org: orgUuid, u: uMap } : null,
    };
  } catch {
    return { orgUuid: null, latestSample: null };
  }
}

export function formatClaudePlan(orgType, rateLimitTier = null, orgName = null) {
  const rawType = String(orgType || '').trim().toLowerCase();
  const tier = String(rateLimitTier || '').trim().toLowerCase();
  if (rawType === 'claude_max' || rawType === 'max') {
    if (tier.includes('20x')) return 'Max 20x';
    if (tier.includes('5x')) return 'Max 5x';
    return 'Max';
  }
  if (rawType === 'claude_pro' || rawType === 'pro') return 'Pro';
  if (rawType === 'claude_enterprise' || rawType === 'enterprise') return 'Enterprise';
  if (rawType === 'claude_team' || rawType === 'team' || rawType === 'raven') return 'Team';
  if (rawType === 'free') return 'Free';
  if (orgName && typeof orgName === 'string' && orgName.trim()) return orgName.trim();
  return rawType ? String(orgType).trim() : null;
}

function currencySymbolForCode(code) {
  const c = String(code || 'USD').trim().toUpperCase();
  if (c === 'EUR') return '€';
  if (c === 'GBP') return '£';
  if (c === 'CNY' || c === 'RMB' || c === 'JPY') return '¥';
  return '$';
}

export function parseClaudeQuotaUsage(
  usagePayload,
  { nowMs = Date.now(), accountEmail = null, planTitle = null } = {}
) {
  if (!usagePayload || typeof usagePayload !== 'object') {
    return { accountEmail, planTitle, quotaWindows: [], resetCreditsText: null };
  }

  const parseUtil = (entry) => {
    if (!entry || typeof entry !== 'object') return null;
    const util = entry.utilization ?? entry.percent;
    if (typeof util !== 'number' || !Number.isFinite(util)) return null;
    let resetAtMs = null;
    if (typeof entry.resets_at === 'string' && entry.resets_at.trim()) {
      resetAtMs = parseIsoMs(entry.resets_at);
    } else if (typeof entry.resets_at === 'number' && Number.isFinite(entry.resets_at) && entry.resets_at > 0) {
      resetAtMs = entry.resets_at < 1e12 ? entry.resets_at * 1000 : entry.resets_at;
    }
    return { usedPct: util, resetAtMs };
  };

  const quotaWindows = [];
  const fiveHour = parseUtil(usagePayload.five_hour);
  const sevenDay = parseUtil(usagePayload.seven_day);
  const weeklyExhausted = Boolean(
    sevenDay &&
      sevenDay.usedPct >= 100 &&
      (sevenDay.resetAtMs === null || sevenDay.resetAtMs > nowMs)
  );

  if (fiveHour) {
    const win = computeQuotaWindow({
      id: 'claude-5h',
      title: 'Claude 会话',
      usedPct: weeklyExhausted ? 100 : fiveHour.usedPct,
      windowSeconds: 18000,
      resetAtMs: fiveHour.resetAtMs,
      nowMs,
      group: 'Claude',
      windowKind: '5h',
    });
    if (win) quotaWindows.push(win);
  }
  if (sevenDay) {
    const win = computeQuotaWindow({
      id: 'claude-weekly',
      title: 'Claude 每周',
      usedPct: sevenDay.usedPct,
      windowSeconds: 604800,
      resetAtMs: sevenDay.resetAtMs,
      nowMs,
      group: 'Claude',
      windowKind: 'weekly',
    });
    if (win) quotaWindows.push(win);
  }

  const coveredNames = new Set();
  const extraBuckets = [
    { key: 'seven_day_sonnet', id: 'claude-sonnet-weekly', title: 'Sonnet 每周', group: 'Sonnet' },
    { key: 'seven_day_opus', id: 'claude-opus-weekly', title: 'Opus 每周', group: 'Opus' },
    { key: 'seven_day_cowork', id: 'claude-cowork-weekly', title: 'Cowork 每周', group: 'Cowork' },
  ];
  for (const b of extraBuckets) {
    const parsed = parseUtil(usagePayload[b.key]);
    if (!parsed) continue;
    coveredNames.add(b.group.toLowerCase());
    const win = computeQuotaWindow({
      id: b.id,
      title: b.title,
      usedPct: parsed.usedPct,
      windowSeconds: 604800,
      resetAtMs: parsed.resetAtMs,
      nowMs,
      group: b.group,
      windowKind: 'weekly',
    });
    if (win) quotaWindows.push(win);
  }

  if (Array.isArray(usagePayload.limits)) {
    for (const item of usagePayload.limits) {
      if (!item || typeof item !== 'object' || item.kind !== 'weekly_scoped') continue;
      const scopeName = item.scope?.model?.display_name || item.scope?.surface?.display_name;
      if (typeof scopeName !== 'string' || !scopeName.trim()) continue;
      const cleanName = scopeName.trim();
      const lower = cleanName.toLowerCase();
      if (Array.from(coveredNames).some((c) => lower.includes(c))) continue;
      const parsed = parseUtil(item);
      if (!parsed) continue;
      const slug = lower.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'model';
      const win = computeQuotaWindow({
        id: `claude-limit-${slug}`,
        title: `${cleanName} 每周`,
        usedPct: parsed.usedPct,
        windowSeconds: 604800,
        resetAtMs: parsed.resetAtMs,
        nowMs,
        group: cleanName,
        windowKind: 'weekly',
      });
      if (win) quotaWindows.push(win);
    }
  }

  let resetCreditsText = null;
  const ex = usagePayload.extra_usage;
  if (ex && typeof ex === 'object' && ex.is_enabled === true) {
    const sym = currencySymbolForCode(ex.currency);
    const usedCents =
      typeof ex.used_credits === 'number' && Number.isFinite(ex.used_credits)
        ? Math.max(0, ex.used_credits)
        : null;
    const limitCents =
      typeof ex.monthly_limit === 'number' && Number.isFinite(ex.monthly_limit) && ex.monthly_limit > 0
        ? ex.monthly_limit
        : null;
    if (usedCents !== null || limitCents !== null) {
      const usedStr = `${sym}${((usedCents ?? 0) / 100).toFixed(2)}`;
      resetCreditsText =
        limitCents !== null ? `${usedStr} / ${sym}${(limitCents / 100).toFixed(2)}` : `${usedStr} / 无上限`;
    }
  }

  return {
    accountEmail,
    planTitle,
    quotaWindows,
    resetCreditsText,
  };
}

function parseRetryAfterMs(headers, fallbackMs = CLAUDE_RATE_LIMIT_BACKOFF_MS, nowMs = Date.now()) {
  const raw = headers?.['retry-after'];
  if (raw !== undefined && raw !== null) {
    const secs = Number(raw);
    if (Number.isFinite(secs) && secs > 0) {
      return Math.min(3600_000, Math.max(5_000, secs * 1000));
    }
    const parsedDateMs = Date.parse(String(raw));
    if (Number.isFinite(parsedDateMs)) {
      const delta = parsedDateMs - nowMs;
      if (delta > 0) {
        return Math.min(3600_000, Math.max(5_000, delta));
      }
    }
  }
  return fallbackMs;
}

export async function fetchClaudeQuota(
  nowMs = Date.now(),
  {
    allowNetwork = true,
    forceRefresh = false,
    claudeCookie = null,
    claudeProxyUrl = null,
    requireProxy = true,
    safeStoragePasswords = [],
    cliCredentialsList = [],
    homeDir = homedir(),
    stateDir = undefined,
    claudeAppSupportDir = null,
    claudeApiBaseUrl = 'https://api.anthropic.com',
    claudeWebBaseUrl = 'https://claude.ai',
    fetchImpl = null,
    _proxyState = undefined,
    _nativeHelperBin = undefined,
    _directFetch = null,
  } = {}
) {
  const cookieKey = normalizeClaudeCookieInput(claudeCookie) || '';
  const targetIsLoopback = isLoopbackUrl(claudeApiBaseUrl) && isLoopbackUrl(claudeWebBaseUrl);
  const proxyState = _proxyState !== undefined ? _proxyState : await getProxyState(nowMs);
  const resolvedProxy = resolveClaudeProxyConfig({
    claudeProxyUrl,
    homeDir,
    systemProxyState: proxyState,
  });
  const proxyKey = `${resolvedProxy.source}:${resolvedProxy.proxyUrl || ''}:${requireProxy ? '1' : '0'}`;
  const credKey =
    safeStoragePasswords.length > 0 || cliCredentialsList.length > 0
      ? createHash('sha256')
          .update(JSON.stringify([safeStoragePasswords, cliCredentialsList]))
          .digest('hex')
          .slice(0, 16)
      : '';
  const canUseCache = !fetchImpl && _proxyState === undefined && !_directFetch && _nativeHelperBin === undefined;
  const cacheIdentityKey = `${cookieKey}|${proxyKey}|${credKey}`;
  // Key cache & 429 backoff per account/proxy/credential identity so multi-account probes never clobber one another.
  const markRateLimited = (headers) => {
    if (!canUseCache) return;
    const prevEntry = claudeFetchCacheMap.get(cacheIdentityKey);
    setClaudeFetchCacheEntry(cacheIdentityKey, {
      atMs: prevEntry?.atMs || 0,
      snapshot: prevEntry?.snapshot || null,
      rateLimitUntilMs: nowMs + parseRetryAfterMs(headers, CLAUDE_RATE_LIMIT_BACKOFF_MS, nowMs),
    });
  };

  if (!forceRefresh && allowNetwork && canUseCache) {
    const cachedEntry = claudeFetchCacheMap.get(cacheIdentityKey);
    if (cachedEntry && cachedEntry.rateLimitUntilMs > nowMs) {
      if (cachedEntry.snapshot) {
        return { ...cachedEntry.snapshot, _errorKind: 'rate_limit' };
      }
      return {
        accountEmail: null,
        planTitle: null,
        quotaWindows: [],
        resetCreditsText: null,
        quotaHint: 'Claude 配额接口限流，稍后自动重试',
        hasEncryptedTokenWithoutKey: false,
        _ok: false,
        _errorKind: 'rate_limit',
      };
    }
    if (cachedEntry?.snapshot && nowMs - cachedEntry.atMs < CLAUDE_CACHE_TTL_MS) {
      return cachedEntry.snapshot;
    }
  }

  const supportDir = claudeAppSupportDir || join(homeDir, 'Library', 'Application Support', 'Claude');
  const configPath = join(supportDir, 'config.json');
  const cookiesDbPath = join(supportDir, 'Cookies');
  const historyPath = join(supportDir, 'plan-usage-history.json');
  const cliCredsPath = join(homeDir, '.claude', '.credentials.json');

  const cliCreds = [];
  for (const raw of cliCredentialsList) {
    const parsed = parseClaudeCliCredentialsJson(raw);
    if (parsed) cliCreds.push(parsed);
  }
  if (existsSync(cliCredsPath)) {
    try {
      const parsed = parseClaudeCliCredentialsJson(readFileSync(cliCredsPath, 'utf8'));
      if (parsed) cliCreds.push(parsed);
    } catch {}
  }

  let passwords = [...safeStoragePasswords];
  let configObj = null;
  if (existsSync(configPath)) {
    try {
      configObj = JSON.parse(readFileSync(configPath, 'utf8'));
    } catch {}
  }

  if (
    allowNetwork &&
    passwords.length === 0 &&
    cliCreds.length === 0 &&
    !cookieKey &&
    (configObj?.['oauth:tokenCacheV2'] || configObj?.['oauth:tokenCache'] || existsSync(cookiesDbPath))
  ) {
    const helperBin = resolveAppHelperBin();
    if (helperBin) {
      const tok = readDaemonToken(stateDir);
      const helperEnv = tok ? { ...process.env, AI_TURN_METER_HELPER_TOKEN: tok } : process.env;
      const res = await runProcessWithStdin(helperBin, ['--read-claude-credentials'], '', 2000, { env: helperEnv });
      if (res.ok && res.stdout.trim()) {
        try {
          const parsed = JSON.parse(res.stdout);
          if (Array.isArray(parsed?.passwords)) {
            passwords = parsed.passwords.filter((p) => typeof p === 'string' && p.length > 0);
          }
          if (Array.isArray(parsed?.cliCredentials)) {
            for (const rawCli of parsed.cliCredentials) {
              const p = parseClaudeCliCredentialsJson(rawCli);
              if (p) cliCreds.push(p);
            }
          }
        } catch {}
      }
    }
  }

  const oauthExtracted = extractOAuthTokensFromClaudeConfig(configObj, passwords, nowMs);
  const desktopCookies = readClaudeDesktopCookies(cookiesDbPath, passwords, nowMs);
  const history = readClaudePlanUsageHistory(historyPath, nowMs);

  const hasEncryptedTokenWithoutKey =
    (oauthExtracted.hasEncryptedOAuthCache || desktopCookies.hasEncryptedCookies) &&
    oauthExtracted.tokens.length === 0 &&
    cliCreds.length === 0 &&
    !desktopCookies.cookieHeader &&
    !cookieKey;

  const oauthCandidates = [...oauthExtracted.tokens];
  const seenTokens = new Set(oauthCandidates.map((t) => t.token));
  for (const c of cliCreds) {
    const expMs =
      c.expiresAt !== null && c.expiresAt > 0
        ? c.expiresAt < 1e12
          ? c.expiresAt * 1000
          : c.expiresAt
        : null;
    if (expMs !== null && expMs <= nowMs + 30_000) continue;
    if (!seenTokens.has(c.token)) {
      seenTokens.add(c.token);
      oauthCandidates.push(c);
    }
  }

  const cookieCandidates = [];
  const seenCookies = new Set();
  for (const hdr of [cookieKey, desktopCookies.cookieHeader]) {
    if (hdr && !seenCookies.has(hdr)) {
      seenCookies.add(hdr);
      cookieCandidates.push(hdr);
    }
  }

  const strictProxy = Boolean(requireProxy && !targetIsLoopback);
  const reqOpts = {
    ...(fetchImpl ? { fetchImpl } : {}),
    ...(resolvedProxy.proxyUrl ? { proxyUrl: resolvedProxy.proxyUrl } : {}),
    strictProxy,
    ...(_proxyState !== undefined ? { _proxyState } : {}),
    ...(_nativeHelperBin !== undefined ? { _nativeHelperBin } : {}),
    ...(_directFetch ? { _directFetch } : {}),
  };
  let accountEmail = null;
  let planTitle = null;
  let lastErrorKind = null;
  let rateLimited = false;

  if (allowNetwork) {
    if (strictProxy && resolvedProxy.source === 'none') {
      lastErrorKind = 'proxy_required';
    } else {
      // 1. OAuth endpoint (api.anthropic.com) - no Cloudflare challenge
      for (const cand of oauthCandidates) {
        const headers = {
          Authorization: `Bearer ${cand.token}`,
          'anthropic-beta': 'oauth-2025-04-20',
          'User-Agent': 'claude-code/2.1.0',
          Accept: 'application/json',
        };
        const [usageRes, profRes] = await Promise.all([
          httpRequestJson(`${claudeApiBaseUrl}/api/oauth/usage`, {
            headers,
            timeoutMs: 8000,
            ...reqOpts,
          }),
          httpRequestJson(`${claudeApiBaseUrl}/api/oauth/profile`, {
            headers: {
              Authorization: `Bearer ${cand.token}`,
              'Content-Type': 'application/json',
            },
            timeoutMs: 4000,
            ...reqOpts,
          }),
        ]);

        if (profRes.ok && profRes.data) {
          const p = profRes.data;
          accountEmail = p.account?.email || p.account?.display_name || accountEmail;
          planTitle =
            formatClaudePlan(
              p.organization?.organization_type || cand.subscriptionType,
              p.organization?.rate_limit_tier || cand.rateLimitTier,
              p.organization?.name
            ) || planTitle;
        } else if (!planTitle && cand.subscriptionType) {
          planTitle = formatClaudePlan(cand.subscriptionType, cand.rateLimitTier);
        }

        if (usageRes.ok && usageRes.data && typeof usageRes.data === 'object') {
          const parsed = parseClaudeQuotaUsage(usageRes.data, { nowMs, accountEmail, planTitle });
          const result = {
            ...parsed,
            source: 'oauth',
            hasEncryptedTokenWithoutKey: false,
            quotaHint:
              parsed.quotaWindows.length === 0
                ? '当前账号暂无活跃限额窗口（Free 套餐或尚未产生用量）'
                : null,
            _ok: true,
            _errorKind: null,
          };
          if (canUseCache) {
            setClaudeFetchCacheEntry(cacheIdentityKey, { atMs: nowMs, rateLimitUntilMs: 0, snapshot: result });
          }
          return result;
        }

        if (usageRes.status === 429) {
          rateLimited = true;
          lastErrorKind = 'rate_limit';
          markRateLimited(usageRes.headers);
          break;
        }
        lastErrorKind = usageRes.errorKind;
        if (usageRes.errorKind === 'network' || usageRes.errorKind === 'proxy_required') break;
      }

      // 2. Web session Cookie fallback (claude.ai via native URLSession to avoid CF blocks)
      if (!rateLimited && lastErrorKind !== 'network' && lastErrorKind !== 'proxy_required') {
        for (const hdr of cookieCandidates) {
          const webHeaders = {
            Cookie: hdr,
            Accept: 'application/json',
            Origin: 'https://claude.ai',
            Referer: 'https://claude.ai/settings/usage',
            'User-Agent':
              'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
          };

          let orgUuid = null;
          if (hdr === desktopCookies.cookieHeader && desktopCookies.lastActiveOrg) {
            orgUuid = desktopCookies.lastActiveOrg;
          } else {
            const m = hdr.match(/(?:^|;\s*)lastActiveOrg=([^;\s]+)/);
            if (m?.[1]) {
              try {
                orgUuid = decodeURIComponent(m[1]);
              } catch {
                orgUuid = m[1];
              }
            }
          }
          if (!orgUuid) {
            orgUuid = history.orgUuid || oauthExtracted.fallbackOrgUuid;
          }

          let orgMeta = null;
          if (!orgUuid) {
            const orgRes = await httpRequestJson(`${claudeWebBaseUrl}/api/organizations`, {
              headers: webHeaders,
              timeoutMs: 8000,
              preferNative: true,
              ...reqOpts,
            });
            if (orgRes.status === 429) {
              rateLimited = true;
              lastErrorKind = 'rate_limit';
              markRateLimited(orgRes.headers);
              break;
            }
            if (orgRes.ok && Array.isArray(orgRes.data) && orgRes.data.length > 0) {
              orgMeta = orgRes.data.find((o) => o?.capabilities?.includes('chat')) || orgRes.data[0];
              orgUuid = orgMeta?.uuid || null;
            } else {
              lastErrorKind = orgRes.errorKind;
              if (orgRes.errorKind === 'network' || orgRes.errorKind === 'proxy_required') break;
              continue;
            }
          }

          if (!orgUuid) continue;

          const [usageRes, acctRes] = await Promise.all([
            httpRequestJson(`${claudeWebBaseUrl}/api/organizations/${encodeURIComponent(orgUuid)}/usage`, {
              headers: webHeaders,
              timeoutMs: 8000,
              preferNative: true,
              ...reqOpts,
            }),
            httpRequestJson(`${claudeWebBaseUrl}/api/account`, {
              headers: webHeaders,
              timeoutMs: 4000,
              preferNative: true,
              ...reqOpts,
            }),
          ]);

          if (acctRes.ok && acctRes.data) {
            const a = acctRes.data;
            accountEmail = a.email_address || a.email || accountEmail;
            const membership = Array.isArray(a.memberships)
              ? a.memberships.find((m) => m?.organization?.uuid === orgUuid) || a.memberships[0]
              : null;
            const org = membership?.organization || orgMeta;
            if (org) {
              planTitle =
                formatClaudePlan(org.organization_type || org.billing_type, org.rate_limit_tier, org.name) ||
                planTitle;
            }
          } else if (orgMeta) {
            planTitle =
              formatClaudePlan(
                orgMeta.organization_type || orgMeta.billing_type,
                orgMeta.rate_limit_tier,
                orgMeta.name
              ) || planTitle;
          }

          if (usageRes.ok && usageRes.data && typeof usageRes.data === 'object') {
            const parsed = parseClaudeQuotaUsage(usageRes.data, { nowMs, accountEmail, planTitle });
            const result = {
              ...parsed,
              source: 'web',
              resolvedCookieHeader: hdr,
              hasEncryptedTokenWithoutKey: false,
              quotaHint:
                parsed.quotaWindows.length === 0
                  ? '当前账号暂无活跃限额窗口（Free 套餐或尚未产生用量）'
                  : null,
              _ok: true,
              _errorKind: null,
            };
            if (canUseCache) {
              setClaudeFetchCacheEntry(cacheIdentityKey, { atMs: nowMs, rateLimitUntilMs: 0, snapshot: result });
            }
            return result;
          }

          if (usageRes.status === 429) {
            rateLimited = true;
            lastErrorKind = 'rate_limit';
            markRateLimited(usageRes.headers);
            break;
          }
          lastErrorKind = usageRes.errorKind;
          if (usageRes.errorKind === 'network' || usageRes.errorKind === 'proxy_required') break;
        }
      }
    }
  }

  // 3. Local plan-usage-history.json weak fallback (no resets_at available)
  // Do not mask security/auth/rate-limit errors under live network probes.
  const suppressLocalHistoryFallback =
    allowNetwork &&
    (lastErrorKind === 'proxy_required' || lastErrorKind === 'unauthorized' || rateLimited);
  if (!suppressLocalHistoryFallback && history.latestSample) {
    const u = history.latestSample.u || {};
    const fallbackWindows = [];
    const map = [
      { key: 'fh', id: 'claude-5h', title: 'Claude 会话', windowSeconds: 18000, group: 'Claude', windowKind: '5h' },
      { key: 'sd', id: 'claude-weekly', title: 'Claude 每周', windowSeconds: 604800, group: 'Claude', windowKind: 'weekly' },
      { key: 'sn', id: 'claude-sonnet-weekly', title: 'Sonnet 每周', windowSeconds: 604800, group: 'Sonnet', windowKind: 'weekly' },
      { key: 'so', id: 'claude-opus-weekly', title: 'Opus 每周', windowSeconds: 604800, group: 'Opus', windowKind: 'weekly' },
      { key: 'cw', id: 'claude-cowork-weekly', title: 'Cowork 每周', windowSeconds: 604800, group: 'Cowork', windowKind: 'weekly' },
    ];
    for (const m of map) {
      if (typeof u[m.key] === 'number' && Number.isFinite(u[m.key])) {
        const win = computeQuotaWindow({
          id: m.id,
          title: m.title,
          usedPct: u[m.key],
          windowSeconds: m.windowSeconds,
          resetAtMs: null,
          nowMs,
          extraNote: '桌面端本地缓存（无重置时间）',
          group: m.group,
          windowKind: m.windowKind,
        });
        if (win) fallbackWindows.push(win);
      }
    }
    if (fallbackWindows.length > 0) {
      return {
        accountEmail,
        planTitle,
        quotaWindows: fallbackWindows,
        resetCreditsText: null,
        source: 'local-history',
        hasEncryptedTokenWithoutKey,
        quotaHint: null,
        _ok: true,
        _errorKind: null,
      };
    }
  }

  let quotaHint = null;
  if (allowNetwork) {
    if (rateLimited || lastErrorKind === 'rate_limit') {
      quotaHint = 'Claude 配额接口限流，稍后自动重试';
    } else if (lastErrorKind === 'proxy_required') {
      quotaHint = '未检测到代理，已阻止直连 Claude（防暴露真实 IP）；请在设置中配置代理或开启系统代理';
    } else if (hasEncryptedTokenWithoutKey) {
      quotaHint = '检测到本机 Claude 登录态，请点下方「读取本机」或「网页登录」授权同步';
    } else if (lastErrorKind === 'unauthorized') {
      quotaHint = 'Claude 会话已过期或受防护拦截，请点「读取本机」或「网页登录」重新授权';
    } else if (lastErrorKind === 'network' && resolvedProxy.proxyUrl) {
      const safeProxy = redactProxyUrl(resolvedProxy.proxyUrl) || '已配置的代理';
      quotaHint = `代理不可用（${safeProxy}），已阻止直连 Claude`;
    } else if (lastErrorKind === 'network' || lastErrorKind === 'http') {
      quotaHint = '无法连接 Claude 配额接口，请检查代理是否正常运行';
    } else if (oauthCandidates.length === 0 && cookieCandidates.length === 0) {
      quotaHint = '需连接 Claude 账号，才可同步 5 小时与每周额度';
    }
  }

  return {
    accountEmail,
    planTitle,
    quotaWindows: [],
    resetCreditsText: null,
    quotaHint,
    hasEncryptedTokenWithoutKey,
    _ok: false,
    _errorKind:
      lastErrorKind ||
      (oauthCandidates.length === 0 && cookieCandidates.length === 0 ? 'no_credentials' : null),
  };
}

export function fetchCodeBuddyQuota() {
  const empty = { accountEmail: null, planTitle: null, quotaWindows: [], resetCreditsText: null };
  try {
    const dbPath = join(homedir(), 'Library/Application Support/CodeBuddy CN/User/globalStorage/state.vscdb');
    if (!existsSync(dbPath)) return empty;
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const getVal = (key) => db.prepare('SELECT value FROM ItemTable WHERE key = ? LIMIT 1').get(key)?.value;
      let accountEmail = null;
      try {
        const replay = JSON.parse(getVal('codebuddy-replay.codebuddy-replay') || 'null');
        accountEmail = replay?.['codebuddyRecorder.weWorkId'] || null;
      } catch {}

      let planTitle = null;
      try {
        const copilot = JSON.parse(getVal('Tencent-Cloud.coding-copilot') || 'null');
        const flag = String(copilot?.cloud_product_config_cache?.[0]?.data?._configFlag || '');
        if (flag.includes('众测') && (copilot?.enterpriseId || flag.length > 0)) {
          planTitle = 'Enterprise Beta';
        } else if (copilot?.enterpriseId) {
          planTitle = 'Enterprise';
        }
      } catch {}

      return { accountEmail, planTitle, quotaWindows: [], resetCreditsText: null };
    } finally {
      db.close();
    }
  } catch {
    return empty;
  }
}

export function assembleAllQuotas(raw, enabledTools = null) {
  const isEnabled = (k) => !enabledTools || enabledTools[k] !== false;
  const emptySnap = { accountEmail: null, planTitle: null, quotaWindows: [], resetCreditsText: null };
  const codex = raw?.codex || emptySnap;
  const claude = raw?.claude || emptySnap;
  const antigravity = raw?.antigravity || emptySnap;
  const cursor = raw?.cursor || emptySnap;
  const codebuddy = raw?.codebuddy || emptySnap;
  const devin = raw?.devin || emptySnap;

  const overviewWindows = [];
  if (isEnabled('codex') && codex.quotaWindows.length > 0) {
    const cPrimary = codex.quotaWindows[0];
    const cSecondary = codex.quotaWindows[1];
    const { group: _cg, windowKind: _cwk, ...baseCodex } = cPrimary;
    overviewWindows.push({
      ...baseCodex,
      id: 'overview-codex',
      title: `Codex ${cPrimary.title}`,
      subtitle: cPrimary.subtitle
        ? `${cPrimary.subtitle}${cSecondary ? ` · ${cSecondary.title} ${Math.round(cSecondary.remainingPct)}%` : ''}`
        : cSecondary
          ? `${cSecondary.title}剩余 ${Math.round(cSecondary.remainingPct)}%`
          : null,
    });
  }
  if (isEnabled('claude') && claude.quotaWindows.length > 0) {
    const clPrimary = claude.quotaWindows.find((w) => w.id === 'claude-5h') || claude.quotaWindows[0];
    const clSecondary = claude.quotaWindows.find((w) => w.id === 'claude-weekly' && w.id !== clPrimary.id);
    const { group: _clg, windowKind: _clwk, ...baseClaude } = clPrimary;
    const clSub = [clPrimary.subtitle, clSecondary ? `每周 ${Math.round(clSecondary.remainingPct)}%` : null]
      .filter(Boolean)
      .join(' · ');
    overviewWindows.push({
      ...baseClaude,
      id: 'overview-claude',
      title: 'Claude',
      subtitle: clSub || null,
    });
  }
  if (isEnabled('cursor') && cursor.quotaWindows.length > 0) {
    const curWin = cursor.quotaWindows[0];
    const extraSubs = cursor.quotaWindows
      .slice(1)
      .map((w) => `${w.title} ${Math.round(w.remainingPct)}%`);
    const curSub = [curWin.subtitle, ...extraSubs].filter(Boolean).join(' · ');
    const { group: _curg, windowKind: _curwk, ...baseCursor } = curWin;
    overviewWindows.push({
      ...baseCursor,
      id: 'overview-cursor',
      title: cursor.quotaWindows.length > 1 ? 'Cursor 模型' : 'Cursor',
      subtitle: curSub || null,
    });
  }
  if (isEnabled('devin') && devin.quotaWindows.length > 0) {
    const dDaily = devin.quotaWindows.find((w) => w.id === 'devin-daily') || devin.quotaWindows[0];
    const dWeekly = devin.quotaWindows.find((w) => w.id === 'devin-weekly' && w.id !== dDaily.id);
    const { group: _dg, windowKind: _dwk, ...baseDevin } = dDaily;
    const dSub = [dDaily.subtitle, dWeekly ? `每周 ${Math.round(dWeekly.remainingPct)}%` : null]
      .filter(Boolean)
      .join(' · ');
    overviewWindows.push({
      ...baseDevin,
      id: 'overview-devin',
      title: 'Devin',
      subtitle: dSub || null,
    });
  }
  if (isEnabled('antigravity')) {
    const agAccounts = Array.isArray(antigravity.accounts) && antigravity.accounts.length > 0
      ? antigravity.accounts.filter((a) => Array.isArray(a.quotaWindows) && a.quotaWindows.length > 0)
      : [];
    if (agAccounts.length > 1) {
      agAccounts.slice(0, 4).forEach((acc, idx) => {
        const g5h =
          acc.quotaWindows.find((w) => w.id === 'ag-gemini-5h') ||
          acc.quotaWindows[0];
        const gWk =
          acc.quotaWindows.find((w) => w.id === 'ag-gemini-weekly' && w.id !== g5h.id) ||
          (g5h.windowKind === '5h'
            ? acc.quotaWindows.find(
                (w) => w.id !== g5h.id && w.group && w.group === g5h.group && w.windowKind === 'weekly'
              )
            : null);
        const agSub = [g5h.subtitle, gWk ? `每周 ${Math.round(gWk.remainingPct)}%` : null]
          .filter(Boolean)
          .join(' · ');
        const { group: _agg, windowKind: _agwk, ...baseAg } = g5h;
        const shortAcc = acc.label || (acc.accountEmail ? acc.accountEmail.split('@')[0] : `#${idx + 1}`);
        overviewWindows.push({
          ...baseAg,
          id: `overview-antigravity-${idx}`,
          title: `Antigravity (${shortAcc})`,
          subtitle: agSub || null,
        });
      });
    } else if (antigravity.quotaWindows.length > 0) {
      const g5h =
        antigravity.quotaWindows.find((w) => w.id === 'ag-gemini-5h') ||
        antigravity.quotaWindows[0];
      const gWk =
        antigravity.quotaWindows.find((w) => w.id === 'ag-gemini-weekly' && w.id !== g5h.id) ||
        (g5h.windowKind === '5h'
          ? antigravity.quotaWindows.find(
              (w) => w.id !== g5h.id && w.group && w.group === g5h.group && w.windowKind === 'weekly'
            )
          : null);
      const agSub = [g5h.subtitle, gWk ? `每周 ${Math.round(gWk.remainingPct)}%` : null]
        .filter(Boolean)
        .join(' · ');
      const { group: _agg, windowKind: _agwk, ...baseAg } = g5h;
      overviewWindows.push({
        ...baseAg,
        id: 'overview-antigravity',
        title: 'Antigravity',
        subtitle: agSub || null,
      });
    }
  }

  for (const [toolKey, snap, labelPrefix] of [
    ['codex', codex, 'Codex'],
    ['claude', claude, 'Claude'],
    ['cursor', cursor, 'Cursor'],
  ]) {
    if (!isEnabled(toolKey)) continue;
    const extraAccs = Array.isArray(snap.accounts)
      ? snap.accounts.filter((a, idx) => idx > 0 && Array.isArray(a.quotaWindows) && a.quotaWindows.length > 0)
      : [];
    extraAccs.slice(0, 3).forEach((acc, idx) => {
      const w = acc.quotaWindows[0];
      const { group: _g, windowKind: _wk, ...baseW } = w;
      const shortAcc = acc.label || (acc.accountEmail ? acc.accountEmail.split('@')[0] : `#${idx + 2}`);
      overviewWindows.push({
        ...baseW,
        id: `overview-${toolKey}-acc-${idx + 1}`,
        title: `${labelPrefix} (${shortAcc})`,
      });
    });
  }

  const activeAccounts = [
    isEnabled('codex') ? codex : null,
    isEnabled('claude') ? claude : null,
    isEnabled('antigravity') ? antigravity : null,
    isEnabled('cursor') ? cursor : null,
    isEnabled('codebuddy') ? codebuddy : null,
    isEnabled('devin') ? devin : null,
  ].reduce((sum, q) => {
    if (!q) return sum;
    if (Array.isArray(q.accounts) && q.accounts.length > 0) return sum + q.accounts.length;
    return sum + (q.accountEmail ? 1 : 0);
  }, 0);

  const all = {
    accountEmail: activeAccounts > 0 ? `${activeAccounts} 个已登录账号` : null,
    planTitle: '多客户端额度总览',
    quotaWindows: overviewWindows,
    resetCreditsText: isEnabled('codex') ? codex.resetCreditsText : null,
  };

  return { all, codex, claude, antigravity, cursor, codebuddy, devin };
}

function reconcileWithStaleGrace(toolKey, fresh, nowMs, cookieKey = '') {
  if (fresh?.quotaWindows?.length > 0) {
    lastGoodByTool[toolKey] = { snapshot: fresh, atMs: nowMs, cookieKey };
    return fresh;
  }
  const prev = lastGoodByTool[toolKey];
  const isTransientFailure =
    fresh?._errorKind === 'network' ||
    fresh?._errorKind === 'rate_limit' ||
    (fresh?._errorKind === 'http' && Number(fresh?._httpStatus) >= 500);
  if (
    prev &&
    nowMs - prev.atMs <= STALE_GRACE_MS &&
    isTransientFailure &&
    ((toolKey !== 'cursor' && toolKey !== 'claude') || (prev.cookieKey || '') === (cookieKey || '')) &&
    (!fresh.accountEmail ||
      !prev.snapshot.accountEmail ||
      fresh.accountEmail.toLowerCase() === prev.snapshot.accountEmail.toLowerCase())
  ) {
    if (toolKey === 'cursor') {
      return { ...prev.snapshot, quotaHint: '显示上次成功查询的 Cursor 额度', stale: true };
    }
    return prev.snapshot;
  }
  if ((toolKey === 'cursor' || toolKey === 'claude') && prev?.cookieKey === cookieKey && fresh?._errorKind === 'unauthorized') {
    lastGoodByTool[toolKey] = null;
  }
  return fresh;
}

export async function getAllQuotas(
  nowMs = Date.now(),
  {
    forceRefresh = false,
    allowNetwork = true,
    ttlMs = null,
    cursorCookie = null,
    claudeCookie = null,
    claudeProxyUrl = null,
    claudeQuotaEnabled = false,
    claudeSafeStoragePasswords = [],
    claudeCliCredentials = [],
    enabledTools = null,
    accountProfiles = [],
    stateDir = undefined,
    _fetchers = null,
  } = {}
) {
  const isEnabled = (k) => !enabledTools || enabledTools[k] !== false;
  const enabledKey = ['codex', 'claude', 'antigravity', 'cursor', 'codebuddy', 'devin']
    .map((k) => (isEnabled(k) ? '1' : '0'))
    .join('');
  const hashSecret = (v) =>
    v ? createHash('sha256').update(String(v).trim()).digest('hex').slice(0, 16) : '';
  const activeProfiles = Array.isArray(accountProfiles)
    ? accountProfiles.filter((p) => p && p.enabled !== false)
    : [];
  const profilesKey =
    activeProfiles.length > 0
      ? hashSecret(
          JSON.stringify(
            activeProfiles.map((p) => [p.id, p.tool, p.geminiRoot, p.codexHome, hashSecret(p.cookie)])
          )
        )
      : '';
  const cookieKey = hashSecret(cursorCookie);
  const claudeCookieKey = hashSecret(claudeCookie);
  const claudeProxyKey = hashSecret(claudeProxyUrl);
  const claudeQuotaKey = claudeQuotaEnabled ? '1' : '0';
  const claudeCredsKey =
    claudeSafeStoragePasswords.length > 0 || claudeCliCredentials.length > 0
      ? createHash('sha256')
          .update(JSON.stringify([claudeSafeStoragePasswords, claudeCliCredentials]))
          .digest('hex')
          .slice(0, 16)
      : '';
  const cacheKey = `${allowNetwork ? '1' : '0'}|${cookieKey}|${claudeCookieKey}|${claudeProxyKey}|${claudeQuotaKey}|${claudeCredsKey}|${enabledKey}|${profilesKey}`;

  const customTtl = Number.isFinite(ttlMs) && ttlMs >= 5000 ? ttlMs : null;
  const effectiveTtlMs =
    customTtl !== null
      ? cachedTtlMs < CACHE_TTL_MS
        ? Math.min(cachedTtlMs, customTtl)
        : customTtl
      : cachedTtlMs;
  if (!forceRefresh && cachedResult && cachedCacheKey === cacheKey && nowMs - cachedAtMs < effectiveTtlMs) {
    return assembleAllQuotas(cachedResult, enabledTools);
  }
  if (!forceRefresh && inflightPromise && inflightCacheKey === cacheKey) {
    const raw = await inflightPromise;
    return assembleAllQuotas(raw, enabledTools);
  }

  const reqCacheKey = cacheKey;
  const reqSeq = ++quotaRequestSeq;
  inflightCacheKey = reqCacheKey;

  const emptySnap = () => ({ accountEmail: null, planTitle: null, quotaWindows: [], resetCreditsText: null });
  const claudeOfflineSnap = () => ({
    accountEmail: null,
    planTitle: null,
    quotaWindows: [],
    resetCreditsText: null,
    quotaHint: '纯本地离线模式 · 仅统计本地 Token、费用与轮次',
  });
  const shouldProbeClaudeQuota = isEnabled('claude') && Boolean(claudeQuotaEnabled);
  const runCodex = _fetchers?.codex || fetchCodexQuota;
  const runClaude = _fetchers
    ? _fetchers.claude || (async () => emptySnap())
    : fetchClaudeQuota;
  const runAntigravity = _fetchers?.antigravity || fetchAntigravityQuota;
  const runCursor = _fetchers?.cursor || fetchCursorQuota;
  const runCodeBuddy = _fetchers?.codebuddy || fetchCodeBuddyQuota;
  const runDevin = _fetchers?.devin || fetchDevinQuota;

  const agExtraRoots = activeProfiles
    .filter((p) => p.tool === 'antigravity' && typeof p.geminiRoot === 'string' && p.geminiRoot.trim())
    .map((p) => p.geminiRoot.trim());
  const extraCodexProfiles = activeProfiles.filter(
    (p) => p.tool === 'codex' && typeof p.codexHome === 'string' && p.codexHome.trim()
  );
  const extraCursorProfiles = activeProfiles.filter(
    (p) => p.tool === 'cursor' && typeof p.cookie === 'string' && p.cookie.trim()
  );
  const extraClaudeProfiles = activeProfiles.filter(
    (p) => p.tool === 'claude' && typeof p.cookie === 'string' && p.cookie.trim()
  );

  const attachExtraAccounts = (primarySnap, extras, profiles) => {
    if (!extras || extras.length === 0) return primarySnap;
    const baseAcc = {
      id: primarySnap.accountEmail ? primarySnap.accountEmail.toLowerCase() : 'default',
      accountEmail: primarySnap.accountEmail || null,
      planTitle: primarySnap.planTitle || null,
      quotaWindows: primarySnap.quotaWindows || [],
      resetCreditsText: primarySnap.resetCreditsText || null,
      quotaHint: primarySnap.quotaHint || null,
      isActive: true,
      stale: Boolean(primarySnap.stale),
      fetchedAtMs: nowMs,
      source: 'primary',
    };
    const seen = new Set([baseAcc.id]);
    const list = [baseAcc];
    extras.forEach((snap, idx) => {
      const prof = profiles[idx];
      const accId = (snap?.accountEmail || prof?.email || prof?.id || `extra-${idx}`).toLowerCase();
      if (seen.has(accId)) return;
      seen.add(accId);
      list.push({
        id: prof?.id || accId,
        label: prof?.label || null,
        accountEmail: snap?.accountEmail || prof?.email || null,
        planTitle: snap?.planTitle || null,
        quotaWindows: snap?.quotaWindows || [],
        resetCreditsText: snap?.resetCreditsText || null,
        quotaHint: snap?.quotaHint || null,
        isActive: true,
        stale: Boolean(snap?.stale),
        fetchedAtMs: nowMs,
        source: 'profile',
      });
    });
    return { ...primarySnap, accounts: list };
  };

  let p;
  p = (async () => {
    const [codexRaw, claudeRaw, antigravityRaw, cursorRaw, extraCodexSnaps, extraCursorSnaps, extraClaudeSnaps] = await Promise.all([
      isEnabled('codex') ? runCodex(nowMs, { allowNetwork }) : Promise.resolve(emptySnap()),
      shouldProbeClaudeQuota
        ? runClaude(nowMs, {
            allowNetwork,
            forceRefresh,
            claudeCookie,
            claudeProxyUrl,
            safeStoragePasswords: claudeSafeStoragePasswords,
            cliCredentialsList: claudeCliCredentials,
            stateDir,
          })
        : Promise.resolve(isEnabled('claude') ? claudeOfflineSnap() : emptySnap()),
      isEnabled('antigravity')
        ? runAntigravity(nowMs, agExtraRoots.length > 0 ? { extraGeminiRoots: agExtraRoots } : undefined)
        : Promise.resolve(emptySnap()),
      isEnabled('cursor') ? runCursor(nowMs, { allowNetwork, cursorCookie, stateDir }) : Promise.resolve(emptySnap()),
      isEnabled('codex') && extraCodexProfiles.length > 0
        ? Promise.all(extraCodexProfiles.map((prof) => runCodex(nowMs, { allowNetwork, codexHome: prof.codexHome }).catch(() => emptySnap())))
        : Promise.resolve([]),
      isEnabled('cursor') && extraCursorProfiles.length > 0
        ? Promise.all(extraCursorProfiles.map((prof) => runCursor(nowMs, { allowNetwork, cursorCookie: prof.cookie, stateDir }).catch(() => emptySnap())))
        : Promise.resolve([]),
      shouldProbeClaudeQuota && extraClaudeProfiles.length > 0
        ? Promise.all(
            extraClaudeProfiles.map((prof) =>
              runClaude(nowMs, { allowNetwork, forceRefresh, claudeCookie: prof.cookie, claudeProxyUrl, stateDir }).catch(() => emptySnap())
            )
          )
        : Promise.resolve([]),
    ]);
    const devinRaw = isEnabled('devin') ? await runDevin(nowMs) : emptySnap();
    const codebuddy = isEnabled('codebuddy') ? runCodeBuddy() : emptySnap();
    const codexBase = isEnabled('codex') ? reconcileWithStaleGrace('codex', codexRaw, nowMs) : emptySnap();
    const codex = attachExtraAccounts(codexBase, extraCodexSnaps, extraCodexProfiles);
    if (!shouldProbeClaudeQuota) {
      lastGoodByTool.claude = null;
    }
    const claudeBase = shouldProbeClaudeQuota
      ? reconcileWithStaleGrace('claude', claudeRaw, nowMs, `${claudeCookieKey}|${claudeCredsKey}`)
      : isEnabled('claude')
        ? claudeOfflineSnap()
        : emptySnap();
    const claude = shouldProbeClaudeQuota
      ? attachExtraAccounts(claudeBase, extraClaudeSnaps, extraClaudeProfiles)
      : claudeBase;
    const antigravity = isEnabled('antigravity')
      ? reconcileWithStaleGrace('antigravity', antigravityRaw, nowMs)
      : emptySnap();
    const cursorBase = isEnabled('cursor') ? reconcileWithStaleGrace('cursor', cursorRaw, nowMs, cookieKey) : emptySnap();
    const cursor = attachExtraAccounts(cursorBase, extraCursorSnaps, extraCursorProfiles);
    const devin = isEnabled('devin') ? reconcileWithStaleGrace('devin', devinRaw, nowMs) : emptySnap();

    const anyTransientFailure = Boolean(
      (isEnabled('codex') && codexRaw?._errorKind === 'network' && !codexRaw.quotaWindows?.length) ||
        (shouldProbeClaudeQuota && claudeRaw?._errorKind === 'network' && !claudeRaw.quotaWindows?.length) ||
        (isEnabled('antigravity') && antigravityRaw?._errorKind === 'network' && !antigravityRaw.quotaWindows?.length) ||
        (isEnabled('cursor') && (cursorRaw?._errorKind === 'network' || cursorRaw?._httpStatus >= 500) && !cursorRaw.quotaWindows?.length) ||
        (isEnabled('devin') && devinRaw?._errorKind === 'network' && !devinRaw.quotaWindows?.length)
    );

    const raw = { codex, claude, antigravity, cursor, codebuddy, devin };
    if (reqSeq === quotaRequestSeq && inflightCacheKey === reqCacheKey) {
      cachedTtlMs = anyTransientFailure ? ERROR_RETRY_TTL_MS : CACHE_TTL_MS;
      cachedResult = raw;
      cachedAtMs = Date.now();
      cachedCacheKey = reqCacheKey;
    }
    return raw;
  })().finally(() => {
    if (inflightPromise === p) {
      inflightPromise = null;
      inflightCacheKey = '';
    }
  });

  inflightPromise = p;
  const raw = await p;
  return assembleAllQuotas(raw, enabledTools);
}
