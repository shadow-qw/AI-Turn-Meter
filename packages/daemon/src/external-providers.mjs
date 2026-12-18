import { execFile } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { chmod, mkdir, rename, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, dirname, extname, join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { promisify } from 'node:util';
import { httpRequestJson, httpRequestRaw } from './net.mjs';
import { computeQuotaWindow, formatDurationZh } from './quota.mjs';
import { RESERVED_TOOL_IDS } from './tools.mjs';

const execFileAsync = promisify(execFile);
const MULTI_LABEL_PUBLIC_SLDS = new Set(['co', 'com', 'net', 'org', 'edu', 'gov', 'ac', 'mil']);

function registrableBaseDomain(host) {
  const clean = String(host || '').toLowerCase().replace(/^\.+|\.+$/g, '');
  if (!clean) return '';
  if (clean === 'localhost' || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(clean)) return clean;
  const parts = clean.split('.').filter(Boolean);
  if (parts.length <= 2) return parts.join('.');
  const sld = parts[parts.length - 2];
  const tld = parts[parts.length - 1];
  if (tld.length === 2 && MULTI_LABEL_PUBLIC_SLDS.has(sld) && parts.length >= 3) {
    return parts.slice(-3).join('.');
  }
  return parts.slice(-2).join('.');
}

function isDomainAllowedForLogin(domain, loginHost) {
  if (!VALID_DOMAIN_RE.test(domain)) return false;
  if (domain !== 'localhost' && !domain.includes('.')) return false;
  if (!loginHost) return true;
  if (domain === loginHost || domain.endsWith(`.${loginHost}`) || loginHost.endsWith(`.${domain}`)) {
    return true;
  }
  return registrableBaseDomain(domain) === registrableBaseDomain(loginHost);
}

const RESERVED_IDS = RESERVED_TOOL_IDS;
const VALID_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const VALID_EXT_KEY_RE = /^ext:[a-z0-9][a-z0-9_-]{0,31}$/;
const VALID_PLUGIN_FILENAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}\.mjs$/;
const VALID_ICON_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const VALID_HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
const VALID_DOMAIN_RE = /^[a-z0-9](?:[a-z0-9.-]{0,126}[a-z0-9])?$/;
const MAX_PLUGIN_BYTES = 256 * 1024;
const DEFAULT_AUTH_EXCLUDE_KEYWORDS = [
  'login',
  'signin',
  'sign-in',
  'auth',
  'oauth',
  'passport',
  'sso',
  'callback',
];

const DEFAULT_CACHE_TTL_MS = 45_000;
const MIN_CACHE_TTL_MS = 5_000;
const MAX_CACHE_TTL_MS = 600_000;
const DEFAULT_TIMEOUT_MS = 8_000;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 15_000;
const STALE_GRACE_MS = 15 * 60 * 1000;

export function isExternalProviderKey(key) {
  return typeof key === 'string' && VALID_EXT_KEY_RE.test(key);
}

export function defaultExternalProvidersDir(stateDir = null) {
  const envDir = process.env.AI_TURN_METER_PROVIDERS_DIR?.trim();
  if (envDir) return envDir;
  const base = stateDir || join(homedir(), '.local', 'share', 'ai-turn-meter');
  return join(base, 'providers');
}

function currencySymbolFor(currencyCode, explicitSymbol = null) {
  if (typeof explicitSymbol === 'string' && explicitSymbol.trim()) {
    return explicitSymbol.trim().slice(0, 4);
  }
  const code = String(currencyCode || 'USD').trim().toUpperCase();
  if (code === 'CNY' || code === 'RMB' || code === 'JPY') return '¥';
  if (code === 'EUR') return '€';
  if (code === 'GBP') return '£';
  return '$';
}

const VALID_AUTH_FIELD_KEY_RE = /^[a-zA-Z0-9_.-]{1,48}$/;
const BLOCKED_METADATA_HOSTS = new Set(['metadata.google.internal', 'metadata']);

function isBlockedMetadataOrLinkLocalHost(rawHostname) {
  const host = String(rawHostname || '')
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (BLOCKED_METADATA_HOSTS.has(host)) return true;
  if (host.startsWith('169.254.')) return true;
  if (host.startsWith('fe80:') || host.startsWith('::ffff:169.254.') || host.startsWith('::ffff:a9fe:')) return true;
  return false;
}

export function sanitizePluginHttpArgs(rawUrl, rawOpts = {}, { blockedDaemonPort = null } = {}) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || ''));
  } catch {
    throw new Error('插件 HTTP 请求 URL 无效');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('插件 HTTP 仅支持 http/https 协议');
  }
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (isBlockedMetadataOrLinkLocalHost(hostname)) {
    throw new Error('禁止插件访问云元数据或链路本地地址');
  }
  if (blockedDaemonPort && (hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1')) {
    const targetPort = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
    const blocked = typeof blockedDaemonPort === 'function' ? blockedDaemonPort() : blockedDaemonPort;
    if (blocked && String(targetPort) === String(blocked)) {
      throw new Error('禁止插件访问 Wick 本地守护进程端口');
    }
  }
  const opts = rawOpts && typeof rawOpts === 'object' && !Array.isArray(rawOpts) ? rawOpts : {};
  const cleanOpts = {};
  if (typeof opts.method === 'string' && opts.method.trim()) {
    cleanOpts.method = opts.method.trim().toUpperCase().slice(0, 16);
  }
  if (opts.headers && typeof opts.headers === 'object' && !Array.isArray(opts.headers)) {
    cleanOpts.headers = opts.headers;
  }
  if (opts.body !== undefined) {
    cleanOpts.body = opts.body;
  }
  if (opts.timeoutMs !== undefined) {
    const t = Number(opts.timeoutMs);
    if (Number.isFinite(t)) {
      cleanOpts.timeoutMs = Math.min(25_000, Math.max(100, Math.round(t)));
    }
  }
  if (opts.redirect === 'follow' || opts.redirect === 'error' || opts.redirect === 'manual') {
    cleanOpts.redirect = opts.redirect;
  }
  if (typeof opts.preferNative === 'boolean') cleanOpts.preferNative = opts.preferNative;
  if (typeof opts.proxyUrl === 'string' || opts.proxyUrl === null) cleanOpts.proxyUrl = opts.proxyUrl;
  if (typeof opts.strictProxy === 'boolean') cleanOpts.strictProxy = opts.strictProxy;
  return { url: parsed.toString(), opts: cleanOpts };
}

function resolveNodePermissionFlags(allowedReadPath) {
  const [major = 0, minor = 0] = String(process.versions.node || '').split('.').map(Number);
  const permFlag = major > 22 || (major === 22 && minor >= 13) ? '--permission' : '--experimental-permission';
  return [permFlag, `--allow-fs-read=${allowedReadPath}`, '--disable-warning=ExperimentalWarning'];
}

function sanitizeHttpUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
  } catch {}
  return null;
}

function normalizeStringList(raw, { max = 20, maxLen = 128, lower = false } = {}) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    let s = item.trim();
    if (!s) continue;
    if (lower) s = s.toLowerCase();
    s = s.slice(0, maxLen);
    if (seen.has(s)) continue;
    seen.add(s);
    out.push(s);
    if (out.length >= max) break;
  }
  return out;
}

function normalizeAuthConfig(rawAuth) {
  if (!rawAuth || typeof rawAuth !== 'object') return null;
  const loginUrl = sanitizeHttpUrl(rawAuth.loginUrl);
  const rawType =
    typeof rawAuth.type === 'string' && rawAuth.type.trim()
      ? rawAuth.type.trim().toLowerCase()
      : loginUrl
        ? 'web_cookie'
        : 'token';
  if (rawType !== 'web_cookie' && rawType !== 'token') return null;
  if (rawType === 'web_cookie' && !loginUrl) return null;

  let loginHost = null;
  if (loginUrl) {
    try {
      loginHost = new URL(loginUrl).hostname.toLowerCase();
    } catch {}
  }
  let cookieDomains = normalizeStringList(rawAuth.cookieDomains, {
    max: 10,
    maxLen: 128,
    lower: true,
  })
    .map((d) => d.replace(/^\.+/, ''))
    .filter((d) => isDomainAllowedForLogin(d, loginHost));
  if (cookieDomains.length === 0 && loginHost && isDomainAllowedForLogin(loginHost, loginHost)) {
    cookieDomains = [loginHost];
  }

  const requiredCookies = normalizeStringList(rawAuth.requiredCookies, { max: 20, maxLen: 128 });
  const successUrlPrefixes = Array.isArray(rawAuth.successUrlPrefixes)
    ? rawAuth.successUrlPrefixes
        .map((u) => sanitizeHttpUrl(u))
        .filter(Boolean)
        .slice(0, 10)
    : [];
  const excludePathKeywords =
    Array.isArray(rawAuth.excludePathKeywords) && rawAuth.excludePathKeywords.length > 0
      ? normalizeStringList(rawAuth.excludePathKeywords, { max: 20, maxLen: 64, lower: true })
      : [...DEFAULT_AUTH_EXCLUDE_KEYWORDS];
  const captureStorageKeys = normalizeStringList(rawAuth.captureStorageKeys, {
    max: 30,
    maxLen: 128,
  });

  const label =
    typeof rawAuth.label === 'string' && rawAuth.label.trim()
      ? rawAuth.label.trim().slice(0, 32)
      : rawType === 'web_cookie'
        ? '网页登录授权'
        : '配置凭证';
  const hint =
    typeof rawAuth.hint === 'string' && rawAuth.hint.trim()
      ? rawAuth.hint.trim().slice(0, 180)
      : null;

  const fields = [];
  if (Array.isArray(rawAuth.fields)) {
    const seenKeys = new Set();
    for (const f of rawAuth.fields) {
      if (!f || typeof f !== 'object') continue;
      const key = typeof f.key === 'string' ? f.key.trim() : '';
      const fieldLabel = typeof f.label === 'string' ? f.label.trim().slice(0, 48) : '';
      if (!key || !VALID_AUTH_FIELD_KEY_RE.test(key) || !fieldLabel || seenKeys.has(key)) continue;
      seenKeys.add(key);
      fields.push({
        key,
        label: fieldLabel,
        placeholder: typeof f.placeholder === 'string' && f.placeholder.trim() ? f.placeholder.trim().slice(0, 120) : null,
        required: f.required === true,
        secret: f.secret === true,
      });
      if (fields.length >= 10) break;
    }
  }

  return {
    type: rawType,
    loginUrl: loginUrl || null,
    cookieDomains,
    requiredCookies,
    successUrlPrefixes,
    excludePathKeywords,
    captureStorageKeys,
    resumeWebSession: rawType === 'web_cookie' && rawAuth.resumeWebSession === true,
    label,
    hint,
    ...(fields.length > 0 ? { fields } : {}),
  };
}

function sanitizeStringRecord(raw, { maxEntries = 100, maxKeyLen = 128, maxValLen = 32768 } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = Object.create(null);
  let count = 0;
  for (const [k, v] of Object.entries(raw)) {
    if (count >= maxEntries) break;
    const key = String(k || '').trim().slice(0, maxKeyLen);
    if (!key || key === '__proto__' || key === 'constructor' || key === 'prototype' || typeof v !== 'string') {
      continue;
    }
    out[key] = v.slice(0, maxValLen);
    count += 1;
  }
  return count > 0 ? out : null;
}

export function sanitizeCredentialsInput(raw) {
  if (!raw || typeof raw !== 'object') return null;
  let cookie =
    typeof raw.cookie === 'string' && raw.cookie.trim()
      ? raw.cookie.trim().slice(0, 65536)
      : null;
  const cookies = sanitizeStringRecord(raw.cookies, {
    maxEntries: 120,
    maxKeyLen: 128,
    maxValLen: 8192,
  });
  if (!cookie && cookies) {
    cookie = Object.entries(cookies)
      .map(([k, v]) => `${k}=${v}`)
      .join('; ')
      .slice(0, 65536);
  }
  const token =
    typeof raw.token === 'string' && raw.token.trim()
      ? raw.token.trim().slice(0, 16384)
      : null;
  const userAgent =
    typeof raw.userAgent === 'string' && raw.userAgent.trim()
      ? raw.userAgent.trim().slice(0, 512)
      : null;
  const origin = sanitizeHttpUrl(raw.origin);

  let storage = null;
  if (raw.storage && typeof raw.storage === 'object' && !Array.isArray(raw.storage)) {
    const local = sanitizeStringRecord(raw.storage.local, {
      maxEntries: 64,
      maxKeyLen: 128,
      maxValLen: 32768,
    });
    const session = sanitizeStringRecord(raw.storage.session, {
      maxEntries: 64,
      maxKeyLen: 128,
      maxValLen: 32768,
    });
    if (local || session) {
      storage = {
        ...(local ? { local } : {}),
        ...(session ? { session } : {}),
      };
    }
  }

  let extra = null;
  if (raw.extra && typeof raw.extra === 'object' && !Array.isArray(raw.extra)) {
    try {
      const serialized = JSON.stringify(raw.extra);
      if (serialized && serialized.length <= 32768 && serialized !== '{}') {
        extra = JSON.parse(serialized);
      }
    } catch {}
  }

  if (!cookie && !token && !storage && !extra) return null;

  return {
    ...(cookie ? { cookie } : {}),
    ...(cookies ? { cookies } : {}),
    ...(token ? { token } : {}),
    ...(userAgent ? { userAgent } : {}),
    ...(origin ? { origin } : {}),
    ...(storage ? { storage } : {}),
    ...(extra ? { extra } : {}),
    savedAtMs: typeof raw.savedAtMs === 'number' && Number.isFinite(raw.savedAtMs)
      ? raw.savedAtMs
      : Date.now(),
  };
}

function sanitizeSlug(raw, fallbackStem) {
  const base = String(raw || fallbackStem || '')
    .trim()
    .toLowerCase()
    .replace(/^ext:/, '')
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  if (!base || !VALID_SLUG_RE.test(base) || RESERVED_IDS.has(base)) {
    return null;
  }
  return base;
}

function toFiniteNumber(val) {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string' && val.trim() !== '') {
    const n = Number(val);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function toNonNegInt(val) {
  const n = toFiniteNumber(val);
  if (n === null || n < 0) return null;
  return Math.round(n);
}

function formatMoneyAmount(val, symbol) {
  const n = toFiniteNumber(val);
  if (n === null) return null;
  if (n <= 0) return `${symbol}0.00`;
  if (n < 0.01) return `${symbol}${n.toFixed(4)}`;
  return `${symbol}${n.toFixed(2)}`;
}

function toZhMonthDayFromYmd(ymd) {
  const m = String(ymd || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return String(ymd || '');
  return `${Number(m[2])}月${Number(m[3])}日`;
}

function normalizeQuotaWindow(raw, idx, { key, currencySymbol, nowMs }) {
  if (!raw || typeof raw !== 'object') return null;
  const id =
    typeof raw.id === 'string' && raw.id.trim() ? `${key}:${raw.id.trim()}` : `${key}:win-${idx}`;
  const title =
    typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : `额度 ${idx + 1}`;

  const used = toFiniteNumber(raw.used ?? raw.usedAmount);
  const limit = toFiniteNumber(raw.limit ?? raw.limitAmount);
  const remaining = toFiniteNumber(raw.remaining ?? raw.remainingAmount);

  let usedPct = toFiniteNumber(raw.usedPct ?? raw.usagePercent);
  let remainingPct = toFiniteNumber(raw.remainingPct ?? raw.remainingPercent);

  if (usedPct === null && remainingPct === null && used !== null && limit !== null && limit > 0) {
    usedPct = (used / limit) * 100;
  }
  if (remainingPct === null && usedPct !== null) {
    remainingPct = Math.max(0, Math.min(100, 100 - usedPct));
  }
  if (remainingPct === null && remaining !== null && limit !== null && limit > 0) {
    remainingPct = Math.max(0, Math.min(100, (remaining / limit) * 100));
  }
  if (remainingPct === null) return null;

  const windowSeconds = toFiniteNumber(raw.windowSeconds);
  const resetAtMs = toFiniteNumber(raw.resetAtMs);
  const group = typeof raw.group === 'string' && raw.group.trim() ? raw.group.trim() : null;
  const windowKind =
    typeof raw.windowKind === 'string' && raw.windowKind.trim() ? raw.windowKind.trim() : null;

  const resolvedUsed =
    used !== null ? used : remaining !== null && limit !== null && limit > 0 ? Math.max(0, limit - remaining) : null;
  let autoNote = null;
  if (resolvedUsed !== null && limit !== null && limit > 0) {
    const usedStr = formatMoneyAmount(resolvedUsed, currencySymbol);
    const limitStr = formatMoneyAmount(limit, currencySymbol);
    const remVal = remaining !== null ? remaining : Math.max(0, limit - resolvedUsed);
    const remStr = formatMoneyAmount(remVal, currencySymbol);
    autoNote = `已用 ${usedStr} / ${limitStr} · 剩余 ${remStr}`;
  } else if (resolvedUsed !== null) {
    autoNote = `已用 ${formatMoneyAmount(resolvedUsed, currencySymbol)}`;
  }

  const explicitSub = typeof raw.subtitle === 'string' && raw.subtitle.trim() ? raw.subtitle.trim() : null;
  const computed = computeQuotaWindow({
    id,
    title,
    remainingPct,
    windowSeconds,
    resetAtMs,
    nowMs,
    extraNote: explicitSub ? null : autoNote,
    group,
    windowKind,
  });
  if (!computed) return null;

  const explicitResetText =
    typeof raw.resetText === 'string' && raw.resetText.trim() ? raw.resetText.trim() : null;

  return {
    ...computed,
    ...(group ? { group } : {}),
    ...(windowKind ? { windowKind } : {}),
    resetText: explicitResetText ?? computed.resetText,
    subtitle: explicitSub ?? computed.subtitle,
  };
}

function normalizeDailyPoints(rawDaily) {
  if (!Array.isArray(rawDaily) || rawDaily.length === 0) return [];
  const byDate = new Map();
  for (const pt of rawDaily) {
    if (!pt || typeof pt !== 'object') continue;
    const date = typeof pt.date === 'string' ? pt.date.trim() : '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    const cost = toFiniteNumber(pt.cost ?? pt.costUsd ?? pt.usedCny ?? pt.amount);
    const tokens = toNonNegInt(pt.tokens ?? pt.totalTokens) ?? 0;
    const turnCount = toNonNegInt(pt.turnCount) ?? 0;
    const models = Array.isArray(pt.models)
      ? pt.models
          .filter((m) => m && typeof m.model === 'string' && m.model.trim())
          .slice(0, 6)
          .map((m) => ({
            model: m.model.trim(),
            costUsd: toFiniteNumber(m.cost ?? m.costUsd),
            totalTokens: toNonNegInt(m.tokens ?? m.totalTokens) ?? 0,
          }))
      : [];
    byDate.set(date, {
      date,
      label: typeof pt.label === 'string' && pt.label.trim() ? pt.label.trim() : toZhMonthDayFromYmd(date),
      totalTokens: tokens,
      costUsd: cost !== null ? Number(cost.toFixed(4)) : null,
      turnCount,
      models,
    });
  }
  return Array.from(byDate.values())
    .sort((a, b) => a.date.localeCompare(b.date))
    .slice(-31);
}

function normalizeBreakdowns(rawBreakdowns) {
  if (!Array.isArray(rawBreakdowns) || rawBreakdowns.length === 0) return [];
  const sections = [];
  for (let sIdx = 0; sIdx < rawBreakdowns.length; sIdx += 1) {
    const sec = rawBreakdowns[sIdx];
    if (!sec || typeof sec !== 'object' || !Array.isArray(sec.items)) continue;
    const secId =
      typeof sec.id === 'string' && sec.id.trim() ? sec.id.trim() : `section-${sIdx}`;
    const secTitle =
      typeof sec.title === 'string' && sec.title.trim() ? sec.title.trim() : secId;
    const items = [];
    for (let i = 0; i < sec.items.length && items.length < 30; i += 1) {
      const it = sec.items[i];
      if (!it || typeof it !== 'object') continue;
      const name = typeof it.name === 'string' && it.name.trim() ? it.name.trim() : null;
      if (!name) continue;
      const cost = toFiniteNumber(it.cost ?? it.usedCny ?? it.costUsd);
      const limit = toFiniteNumber(it.limit ?? it.quotaCny);
      let usagePct = toFiniteNumber(it.usagePct ?? it.usagePercent);
      if (usagePct === null && cost !== null && limit !== null && limit > 0) {
        usagePct = Number(((cost / limit) * 100).toFixed(1));
      }
      const sharePct = toFiniteNumber(it.sharePct ?? it.usageSharePercent);
      const tokens = toNonNegInt(it.tokens ?? it.totalTokens);
      items.push({
        id: typeof it.id === 'string' && it.id.trim() ? it.id.trim() : `${secId}-${i}`,
        name,
        cost: cost !== null ? Number(cost.toFixed(4)) : null,
        limit: limit !== null && limit > 0 ? Number(limit.toFixed(4)) : null,
        usagePct: usagePct !== null ? Number(usagePct.toFixed(1)) : null,
        sharePct: sharePct !== null ? Number(sharePct.toFixed(1)) : null,
        tokens,
        subtitle: typeof it.subtitle === 'string' && it.subtitle.trim() ? it.subtitle.trim() : null,
      });
    }
    if (items.length > 0) {
      sections.push({ id: secId, title: secTitle, items });
    }
  }
  return sections;
}

function buildNormalizedCard(meta, raw, { nowMs, stale = false, errorMessage = null } = {}) {
  const data = raw && typeof raw === 'object' ? raw : {};
  const currencyCode = String(data.currency || meta.currency || 'USD').trim().toUpperCase();
  const currencySymbol = currencySymbolFor(currencyCode, data.currencySymbol || meta.currencySymbol);

  const quotaWindows = Array.isArray(data.quotaWindows)
    ? data.quotaWindows
        .map((w, idx) => normalizeQuotaWindow(w, idx, { key: meta.key, currencySymbol, nowMs }))
        .filter(Boolean)
    : [];

  const daily30 = normalizeDailyPoints(data.daily ?? data.daily30);
  const breakdowns = normalizeBreakdowns(data.breakdowns);

  const m = data.metrics && typeof data.metrics === 'object' ? data.metrics : {};
  const todayCost = toFiniteNumber(m.todayCost ?? data.todayCost);
  const todayTokens = toNonNegInt(m.todayTokens ?? data.todayTokens);
  const periodLabel =
    typeof m.periodLabel === 'string' && m.periodLabel.trim() ? m.periodLabel.trim() : '本月';
  const periodCost = toFiniteNumber(m.periodCost ?? data.periodCost);
  const rawPeriodLimit = toFiniteNumber(m.periodLimit ?? data.periodLimit);
  const periodLimit = rawPeriodLimit !== null && rawPeriodLimit > 0 ? rawPeriodLimit : null;
  const periodRemaining =
    toFiniteNumber(m.periodRemaining ?? data.periodRemaining) ??
    (periodCost !== null && periodLimit !== null ? Math.max(0, periodLimit - periodCost) : null);
  const periodTokens = toNonNegInt(m.periodTokens ?? data.periodTokens);
  const updatedAtMs = toFiniteNumber(m.updatedAtMs ?? data.updatedAtMs) ?? nowMs;

  let topModel =
    typeof data.topModel === 'string' && data.topModel.trim() ? data.topModel.trim() : null;
  if (!topModel) {
    const modelSec = breakdowns.find(
      (s) => s.id.toLowerCase().includes('model') || s.title.includes('模型')
    );
    if (modelSec?.items?.[0]?.name) {
      topModel = modelSec.items[0].name;
    }
  }

  const detailUrl = sanitizeHttpUrl(data.detailUrl) || meta.detailUrl || null;
  const accountEmail =
    typeof (data.account ?? data.accountEmail) === 'string' &&
    String(data.account ?? data.accountEmail).trim()
      ? String(data.account ?? data.accountEmail).trim()
      : null;
  const planTitle =
    typeof (data.planTitle ?? data.orgName) === 'string' &&
    String(data.planTitle ?? data.orgName).trim()
      ? String(data.planTitle ?? data.orgName).trim()
      : null;
  const quotaHint =
    typeof (data.hint ?? data.quotaHint) === 'string' &&
    String(data.hint ?? data.quotaHint).trim()
      ? String(data.hint ?? data.quotaHint).trim()
      : errorMessage || null;
  const statusText =
    typeof data.statusText === 'string' && data.statusText.trim()
      ? data.statusText.trim()
      : errorMessage
        ? stale
          ? '缓存数据'
          : '同步异常'
        : '已同步';
  const footnote =
    typeof data.footnote === 'string' && data.footnote.trim()
      ? data.footnote.trim()
      : currencyCode === 'CNY'
        ? '外部数据源插件 · 人民币口径'
        : '外部数据源插件';

  return {
    isExternal: true,
    providerName: meta.name,
    providerShortName: meta.shortName,
    providerIcon: meta.icon,
    accentColor: meta.accentColor,
    currencyCode,
    currencySymbol,
    detailUrl,
    statusText,
    footnote,
    stale: Boolean(stale || data.stale),
    needsAuth: Boolean(data.needsAuth),
    accountEmail,
    planTitle,
    quotaWindows,
    resetCreditsText:
      typeof data.resetCreditsText === 'string' && data.resetCreditsText.trim()
        ? data.resetCreditsText.trim()
        : null,
    quotaHint,
    latestTpsText: null,
    latestCacheText: null,
    latestTurnSubline: null,
    billingSummary: {
      todayCost: todayCost !== null ? Number(todayCost.toFixed(4)) : null,
      todayTokens,
      periodLabel,
      periodCost: periodCost !== null ? Number(periodCost.toFixed(4)) : null,
      periodLimit: periodLimit !== null && periodLimit > 0 ? Number(periodLimit.toFixed(4)) : null,
      periodRemaining: periodRemaining !== null ? Number(periodRemaining.toFixed(4)) : null,
      periodTokens,
      updatedAtMs,
    },
    today: {
      costUsd: todayCost !== null ? Number(todayCost.toFixed(4)) : null,
      totalTokens: todayTokens ?? 0,
      totalInputTokens: 0,
      outputTokens: 0,
      turnCount: 0,
      callCount: 0,
      cacheRatePct: null,
      avgTps: null,
      cacheSavingsUsd: null,
    },
    currentWindow: {
      costUsd: periodCost !== null ? Number(periodCost.toFixed(4)) : null,
      totalTokens: periodTokens ?? 0,
      turnCount: 0,
    },
    days30: {
      costUsd: periodCost !== null ? Number(periodCost.toFixed(4)) : null,
      totalTokens: periodTokens ?? 0,
      turnCount: 0,
    },
    daily30,
    projects: [],
    recentWindows: [],
    breakdowns,
    topModel,
  };
}

function buildOverviewWindow(meta, card) {
  const wins = card?.quotaWindows;
  if (!Array.isArray(wins) || wins.length === 0) return null;
  const primary = wins[0];
  const secondary = wins[1];
  const subParts = [];
  if (primary.subtitle) subParts.push(primary.subtitle);
  if (secondary) {
    subParts.push(`${secondary.title} ${Math.round(secondary.remainingPct)}%`);
  }
  return {
    ...primary,
    id: `overview-${meta.key}`,
    title: meta.shortName,
    subtitle: subParts.length > 0 ? subParts.join(' · ') : null,
  };
}

function serializeRpcError(err) {
  return {
    message: err?.message ? String(err.message) : String(err || '插件宿主回调失败'),
    name: err?.name ? String(err.name) : 'Error',
  };
}

async function runWithTimeout(promise, timeoutMs, label) {
  let timer = null;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`插件 ${label} 响应超时 (${timeoutMs}ms)`));
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

class PluginWorkerClient {
  constructor(filePath) {
    this.filePath = filePath;
    this.closed = false;
    this.nextRequestId = 1;
    this.pendingRequests = new Map();
    const workerEnv = { ...process.env };
    delete workerEnv.AI_TURN_METER_TOKEN;
    delete workerEnv.AI_TURN_METER_INGEST_TOKEN;
    delete workerEnv.AI_TURN_METER_HELPER_TOKEN;
    this.worker = new Worker(new URL('./external-provider-worker.mjs', import.meta.url), {
      workerData: {
        fileUrl: pathToFileURL(filePath).toString(),
      },
      env: workerEnv,
      resourceLimits: {
        maxOldGenerationSizeMb: 128,
        maxYoungGenerationSizeMb: 32,
      },
    });
    this.readyPromise = new Promise((resolve, reject) => {
      this._resolveReady = resolve;
      this._rejectReady = reject;
    });
    // Import failures are reported to the active inspect/load call; avoid treating the shared
    // ready promise itself as an unhandled rejection before that caller attaches.
    this.readyPromise.catch(() => {});
    this.worker.on('message', (msg) => this._handleMessage(msg));
    this.worker.on('error', (err) => this._failAll(err));
    this.worker.on('exit', (code) => {
      if (!this.closed) {
        this._failAll(new Error(`插件 worker 异常退出 (${code})`));
      }
    });
    this.worker.unref?.();
  }

  _handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'ready') {
      if (msg.ok) {
        this._resolveReady();
      } else {
        const err = new Error(msg.error?.message || '插件加载失败');
        err.name = msg.error?.name || 'Error';
        this._rejectReady(err);
      }
      return;
    }
    if (msg.type === 'commandResult') {
      const req = this.pendingRequests.get(msg.requestId);
      if (!req) return;
      if (msg.ok) {
        this._finishRequest(req, null, msg.result);
      } else {
        const err = new Error(msg.error?.message || '插件执行失败');
        err.name = msg.error?.name || 'Error';
        this._finishRequest(req, err);
      }
      return;
    }
    if (msg.type !== 'rpc') return;
    const req = this.pendingRequests.get(msg.requestId);
    if (!req) return;
    const respond = (ok, valueOrError) => {
      try {
        this.worker.postMessage({
          type: 'rpcResult',
          id: msg.id,
          ok,
          ...(ok ? { value: valueOrError } : { error: valueOrError }),
        });
      } catch (postErr) {
        if (ok) {
          try {
            this.worker.postMessage({
              type: 'rpcResult',
              id: msg.id,
              ok: false,
              error: serializeRpcError(postErr),
            });
          } catch {}
        }
      }
    };
    Promise.resolve()
      .then(() => {
        const handler = req.rpcHandlers?.[msg.method];
        if (typeof handler !== 'function') {
          throw new Error(`未知插件宿主回调: ${String(msg.method || '')}`);
        }
        const args = Array.isArray(msg.args) ? msg.args : [];
        return handler(...args);
      })
      .then((value) => respond(true, value))
      .catch((err) => respond(false, serializeRpcError(err)));
  }

  _finishRequest(req, err, value = undefined, { fatal = false } = {}) {
    if (!this.pendingRequests.has(req.requestId)) return;
    this.pendingRequests.delete(req.requestId);
    clearTimeout(req.timer);
    if (fatal) {
      this.close();
    }
    if (err) req.reject(err);
    else req.resolve(value);
  }

  _failAll(err) {
    if (this.closed) return;
    this.closed = true;
    Promise.resolve(this.worker.terminate()).catch(() => {});
    for (const req of this.pendingRequests.values()) {
      clearTimeout(req.timer);
      req.reject(err);
    }
    this.pendingRequests.clear();
    const readyErr = err instanceof Error ? err : new Error(String(err || '插件 worker 失败'));
    this._rejectReady(readyErr);
  }

  request(type, payload = {}, { timeoutMs = 5000, label = 'plugin', rpcHandlers = null } = {}) {
    if (this.closed) {
      return Promise.reject(new Error(`插件 ${label} worker 已停止`));
    }
    const requestId = this.nextRequestId++;
    return new Promise((resolve, reject) => {
      const req = {
        requestId,
        resolve,
        reject,
        rpcHandlers,
        timer: null,
      };
      this.pendingRequests.set(requestId, req);
      req.timer = setTimeout(() => {
        const action = type === 'inspect' ? '初始化检查超时' : '响应超时';
        this._finishRequest(req, new Error(`插件 ${label} ${action} (${timeoutMs}ms)`), undefined, { fatal: true });
      }, timeoutMs);
      req.timer.unref?.();
      this.readyPromise.then(
        () => {
          if (!this.pendingRequests.has(requestId) || this.closed) return;
          try {
            this.worker.postMessage({ type, requestId, ...payload });
          } catch (err) {
            this._finishRequest(req, err);
          }
        },
        (err) => this._finishRequest(req, err)
      );
    });
  }

  inspect({ timeoutMs = 5000, label = 'plugin' } = {}) {
    return this.request('inspect', {}, { timeoutMs, label });
  }

  fetch(ctx, { timeoutMs = 8000, label = 'plugin', rpcHandlers = null } = {}) {
    return this.request('fetch', { ctx }, { timeoutMs, label, rpcHandlers });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    Promise.resolve(this.worker.terminate()).catch(() => {});
    const err = new Error('插件 worker 已停止');
    for (const req of this.pendingRequests.values()) {
      clearTimeout(req.timer);
      req.reject(err);
    }
    this.pendingRequests.clear();
  }
}

const PLUGIN_CAPABILITY_PATTERNS = [
  ['filesystem', /(?:node:)?['"]fs['"]|node:fs\b|require\(['"]fs['"]\)|from\s+['"](?:node:)?fs['"]/],
  ['childProcess', /node:child_process|from\s+['"](?:node:)?child_process['"]|require\(['"]child_process['"]\)/],
  ['rawNetwork', /node:(?:net|dgram|tls)|from\s+['"](?:node:)?(?:net|dgram|tls)['"]/],
  ['directHttp', /node:https?\b|from\s+['"](?:node:)?https?['"]|(?<![\w.])fetch\s*\(/],
  ['envAccess', /process\.env\b/],
  ['dynamicCode', /(?<![\w.])eval\s*\(|new\s+Function\s*\(|(?<![\w.])import\s*\(/],
];

export function analyzePluginCapabilities(source) {
  if (typeof source !== 'string' || !source) return [];
  return PLUGIN_CAPABILITY_PATTERNS.filter(([, re]) => re.test(source)).map(([key]) => key);
}

export function sanitizePluginFileName(raw) {
  if (typeof raw !== 'string') return null;
  let trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..') || trimmed.includes('\0')) {
    return null;
  }
  if (trimmed.startsWith('.')) return null;
  if (!trimmed.includes('.')) {
    trimmed = `${trimmed}.mjs`;
  }
  if (trimmed.endsWith('.example.mjs') || trimmed.endsWith('.disabled.mjs')) {
    return null;
  }
  if (!VALID_PLUGIN_FILENAME_RE.test(trimmed)) {
    return null;
  }
  return trimmed;
}

function resolveSafeExistingPluginFileName(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (
    trimmed.startsWith('.') ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('..') ||
    trimmed.includes('\0') ||
    basename(trimmed) !== trimmed ||
    extname(trimmed).toLowerCase() !== '.mjs' ||
    trimmed.endsWith('.example.mjs') ||
    trimmed.endsWith('.disabled.mjs')
  ) {
    return null;
  }
  return trimmed;
}

function parseLoadedPluginModule(mod, { stem, fileName, filePath }) {
  const def = mod?.default && typeof mod.default === 'object' ? mod.default : mod;
  const fetchFn =
    typeof def?.fetch === 'function'
      ? def.fetch.bind(def)
      : typeof mod?.fetch === 'function'
        ? mod.fetch
        : typeof def?.fetchQuota === 'function'
          ? def.fetchQuota.bind(def)
          : typeof mod?.default === 'function'
            ? mod.default
            : null;

  const slug = sanitizeSlug(def?.id ?? mod?.id, stem);
  if (!slug) {
    throw new Error('无效的插件 id（不能与内置名称冲突，需匹配 [a-z0-9_-]）');
  }
  if (!fetchFn) {
    throw new Error('插件缺少 fetch(ctx) 导出函数');
  }

  const currency = String(def?.currency ?? mod?.currency ?? 'USD')
    .trim()
    .toUpperCase();
  const currencySymbol = currencySymbolFor(
    currency,
    def?.currencySymbol ?? mod?.currencySymbol
  );
  const rawName = typeof (def?.name ?? mod?.name) === 'string' ? (def?.name ?? mod?.name).trim() : '';
  const rawShort =
    typeof (def?.shortName ?? mod?.shortName) === 'string'
      ? (def?.shortName ?? mod?.shortName).trim()
      : '';
  const rawIcon = typeof (def?.icon ?? mod?.icon) === 'string' ? (def?.icon ?? mod?.icon).trim() : '';
  const rawAccent =
    typeof (def?.accentColor ?? mod?.accentColor) === 'string'
      ? (def?.accentColor ?? mod?.accentColor).trim()
      : '';

  const rawTtl = toFiniteNumber(def?.cacheTtlMs ?? mod?.cacheTtlMs);
  const cacheTtlMs =
    rawTtl !== null
      ? Math.min(MAX_CACHE_TTL_MS, Math.max(MIN_CACHE_TTL_MS, Math.round(rawTtl)))
      : DEFAULT_CACHE_TTL_MS;
  const rawTimeout = toFiniteNumber(def?.timeoutMs ?? mod?.timeoutMs);
  const timeoutMs =
    rawTimeout !== null
      ? Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.round(rawTimeout)))
      : DEFAULT_TIMEOUT_MS;

  return {
    plugin: { fetch: fetchFn },
    meta: {
      key: `ext:${slug}`,
      providerId: slug,
      name: rawName || slug,
      shortName: rawShort || rawName || slug,
      icon: VALID_ICON_RE.test(rawIcon) ? rawIcon : 'puzzlepiece.extension',
      accentColor: VALID_HEX_COLOR_RE.test(rawAccent) ? rawAccent : null,
      currency,
      currencySymbol,
      detailUrl: sanitizeHttpUrl(def?.detailUrl ?? mod?.detailUrl),
      auth: normalizeAuthConfig(def?.auth ?? mod?.auth),
      fileName,
      filePath,
      cacheTtlMs,
      timeoutMs,
    },
  };
}

function providerKeychainAccount(key) {
  return `provider:${key}:credentials`;
}

export class ExternalProviderRegistry {
  constructor({ providersDir = null, credentialsPath = undefined, keychain = null, useKeychain = true, daemonPort = null } = {}) {
    this.providersDir = providersDir || defaultExternalProvidersDir();
    this.credentialsPath =
      credentialsPath === undefined
        ? join(dirname(this.providersDir), 'provider-credentials.json')
        : credentialsPath;
    this.keychain = keychain;
    this.useKeychain = useKeychain !== false;
    this.daemonPort = daemonPort;
    /** @type {Map<string, { mtimeMs: number, sizeBytes: number, plugin: any, meta: any, loadError: string | null }>} */
    this.moduleCache = new Map();
    /** @type {Map<string, { fetchedAtMs: number, card: any, ok: boolean, error: string | null, lastGoodCard: any, lastGoodAtMs: number }>} */
    this.resultCache = new Map();
    /** @type {Map<string, Promise<any>>} */
    this.inflight = new Map();
    /** @type {Map<string, number>} */
    this.keyGenerations = new Map();
    /** @type {Promise<any> | null} */
    this.loadPluginsInflight = null;
    /** @type {Record<string, any>} */
    this._unreadableKeychainEntries = {};
    this._hasPlaintextCredentials = false;
    this._hasKeychainCredentials = false;
    /** @type {Record<string, any>} */
    this.credentialsMap = this.loadCredentialsFromDisk();
  }

  _bumpKeyGeneration(key) {
    if (!key) return;
    this.keyGenerations.set(key, (this.keyGenerations.get(key) || 0) + 1);
  }

  _safeHttpRequestJson(rawUrl, rawOpts) {
    const { url, opts } = sanitizePluginHttpArgs(rawUrl, rawOpts, { blockedDaemonPort: this.daemonPort });
    return httpRequestJson(url, opts);
  }

  _safeHttpRequestRaw(rawUrl, rawOpts) {
    const { url, opts } = sanitizePluginHttpArgs(rawUrl, rawOpts, { blockedDaemonPort: this.daemonPort });
    return httpRequestRaw(url, opts);
  }

  getSecretStorageSummary() {
    return {
      hasPlaintext: Boolean(this._hasPlaintextCredentials),
      hasKeychain: Boolean(this._hasKeychainCredentials),
    };
  }

  setKeychainPreference(useKeychain) {
    const next = useKeychain !== false;
    if (this.useKeychain === next) return;
    this.useKeychain = next;
    this.persistCredentials();
  }

  loadCredentialsFromDisk() {
    this._unreadableKeychainEntries = {};
    this._hasPlaintextCredentials = false;
    this._hasKeychainCredentials = false;
    if (!this.credentialsPath || !existsSync(this.credentialsPath)) return {};
    try {
      chmodSync(this.credentialsPath, 0o600);
    } catch {}
    try {
      const raw = JSON.parse(readFileSync(this.credentialsPath, 'utf8'));
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
      const cleaned = {};
      const canUseKeychain = Boolean(this.useKeychain && this.keychain?.isAvailable?.());
      const existingKeychainKeys = new Set();
      let hasPlaintext = false;
      let hasKeychain = false;
      let migratedPlaintext = false;
      for (const [k, v] of Object.entries(raw)) {
        if (!isExternalProviderKey(k)) continue;
        if (v && typeof v === 'object' && v._keychain === true) {
          existingKeychainKeys.add(k);
          hasKeychain = true;
          if (canUseKeychain) {
            try {
              const rawKc = this.keychain.get(providerKeychainAccount(k));
              if (rawKc) {
                const parsedKc = JSON.parse(rawKc);
                const sanitized = sanitizeCredentialsInput(parsedKc);
                if (sanitized) {
                  cleaned[k] = sanitized;
                } else {
                  this._unreadableKeychainEntries[k] = v;
                }
              } else {
                this._unreadableKeychainEntries[k] = v;
              }
            } catch {
              this._unreadableKeychainEntries[k] = v;
            }
          } else {
            this._unreadableKeychainEntries[k] = v;
          }
          continue;
        }
        const sanitized = sanitizeCredentialsInput(v);
        if (sanitized) {
          cleaned[k] = sanitized;
          hasPlaintext = true;
          if (canUseKeychain) migratedPlaintext = true;
        }
      }
      this.credentialsMap = cleaned;
      this._hasPlaintextCredentials = hasPlaintext;
      this._hasKeychainCredentials = hasKeychain;
      if (migratedPlaintext) {
        try {
          this.persistCredentials({ onlyIfMigrated: true, existingKeychainKeys });
        } catch {}
      }
      return cleaned;
    } catch {
      return {};
    }
  }

  persistCredentials({ onlyIfMigrated = false, existingKeychainKeys = null } = {}) {
    if (!this.credentialsPath) return;
    const canUseKeychain = Boolean(this.useKeychain && this.keychain?.isAvailable?.());
    const diskObj = { ...this._unreadableKeychainEntries };
    let hasPlaintext = false;
    let hasKeychain = Object.keys(this._unreadableKeychainEntries).length > 0;
    let migratedCount = 0;
    for (const [k, cred] of Object.entries(this.credentialsMap)) {
      delete diskObj[k];
      if (canUseKeychain) {
        let storedInKeychain = false;
        try {
          storedInKeychain = Boolean(this.keychain.set(providerKeychainAccount(k), JSON.stringify(cred)));
        } catch {
          storedInKeychain = false;
        }
        if (storedInKeychain) {
          hasKeychain = true;
          if (existingKeychainKeys && !existingKeychainKeys.has(k)) {
            migratedCount += 1;
          }
          diskObj[k] = {
            _keychain: true,
            savedAtMs: typeof cred.savedAtMs === 'number' ? cred.savedAtMs : Date.now(),
          };
          continue;
        }
      } else if (this.keychain?.isAvailable?.()) {
        try {
          this.keychain.delete(providerKeychainAccount(k));
        } catch {}
      }
      hasPlaintext = true;
      diskObj[k] = cred;
    }
    if (onlyIfMigrated && migratedCount === 0) {
      this._hasPlaintextCredentials = hasPlaintext;
      this._hasKeychainCredentials = hasKeychain;
      return;
    }
    mkdirSync(dirname(this.credentialsPath), { recursive: true, mode: 0o700 });
    const tmpPath = `${this.credentialsPath}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
    writeFileSync(tmpPath, `${JSON.stringify(diskObj, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    renameSync(tmpPath, this.credentialsPath);
    try {
      chmodSync(this.credentialsPath, 0o600);
    } catch {}
    this._hasPlaintextCredentials = hasPlaintext;
    this._hasKeychainCredentials = hasKeychain;
  }

  async _kcIsAvailableAsync() {
    if (!this.keychain) return false;
    if (typeof this.keychain.isAvailableAsync === 'function') {
      return Boolean(await this.keychain.isAvailableAsync());
    }
    return Boolean(this.keychain.isAvailable?.());
  }

  async _kcSetAsync(account, val) {
    if (typeof this.keychain?.setAsync === 'function') {
      return Boolean(await this.keychain.setAsync(account, val));
    }
    return Boolean(this.keychain?.set?.(account, val));
  }

  async _kcDeleteAsync(account) {
    if (typeof this.keychain?.deleteAsync === 'function') {
      return Boolean(await this.keychain.deleteAsync(account));
    }
    return Boolean(this.keychain?.delete?.(account));
  }

  async persistCredentialsAsync({ onlyIfMigrated = false, existingKeychainKeys = null } = {}) {
    if (!this.credentialsPath) return;
    const kcAvail = await this._kcIsAvailableAsync();
    const canUseKeychain = Boolean(this.useKeychain && kcAvail);
    const diskObj = { ...this._unreadableKeychainEntries };
    let hasPlaintext = false;
    let hasKeychain = Object.keys(this._unreadableKeychainEntries).length > 0;
    let migratedCount = 0;
    for (const [k, cred] of Object.entries(this.credentialsMap)) {
      delete diskObj[k];
      if (canUseKeychain) {
        let storedInKeychain = false;
        try {
          storedInKeychain = await this._kcSetAsync(providerKeychainAccount(k), JSON.stringify(cred));
        } catch {
          storedInKeychain = false;
        }
        if (storedInKeychain) {
          hasKeychain = true;
          if (existingKeychainKeys && !existingKeychainKeys.has(k)) {
            migratedCount += 1;
          }
          diskObj[k] = {
            _keychain: true,
            savedAtMs: typeof cred.savedAtMs === 'number' ? cred.savedAtMs : Date.now(),
          };
          continue;
        }
      } else if (kcAvail) {
        try {
          await this._kcDeleteAsync(providerKeychainAccount(k));
        } catch {}
      }
      hasPlaintext = true;
      diskObj[k] = cred;
    }
    if (onlyIfMigrated && migratedCount === 0) {
      this._hasPlaintextCredentials = hasPlaintext;
      this._hasKeychainCredentials = hasKeychain;
      return;
    }
    await mkdir(dirname(this.credentialsPath), { recursive: true, mode: 0o700 });
    const tmpPath = `${this.credentialsPath}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
    await writeFile(tmpPath, `${JSON.stringify(diskObj, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    await rename(tmpPath, this.credentialsPath);
    try {
      await chmod(this.credentialsPath, 0o600);
    } catch {}
    this._hasPlaintextCredentials = hasPlaintext;
    this._hasKeychainCredentials = hasKeychain;
  }

  hasCredentials(key) {
    return Boolean(isExternalProviderKey(key) && this.credentialsMap[key]);
  }

  getCredentialsUpdatedAt(key) {
    const rec = isExternalProviderKey(key) ? this.credentialsMap[key] : null;
    return typeof rec?.savedAtMs === 'number' ? rec.savedAtMs : null;
  }

  getCredentials(key) {
    if (!isExternalProviderKey(key)) return null;
    const rec = this.credentialsMap[key];
    if (!rec) return null;
    try {
      return JSON.parse(JSON.stringify(rec));
    } catch {
      return { ...rec };
    }
  }

  _prepareCredentialsRecord(key, payload, { merge = false } = {}) {
    if (!isExternalProviderKey(key)) {
      throw new Error('无效的插件标识');
    }
    const existing = merge ? this.credentialsMap[key] || {} : {};
    const hasExplicitCookie = typeof payload?.cookie === 'string' && payload.cookie.trim().length > 0;
    const combined = merge
      ? {
          ...existing,
          ...payload,
          ...(payload?.cookies && !hasExplicitCookie ? { cookie: undefined } : {}),
          cookies:
            existing.cookies || payload?.cookies
              ? { ...(existing.cookies || {}), ...(payload?.cookies || {}) }
              : undefined,
          storage:
            existing.storage || payload?.storage
              ? {
                  local: {
                    ...(existing.storage?.local || {}),
                    ...(payload?.storage?.local || {}),
                  },
                  session: {
                    ...(existing.storage?.session || {}),
                    ...(payload?.storage?.session || {}),
                  },
                }
              : undefined,
          extra:
            existing.extra || payload?.extra
              ? { ...(existing.extra || {}), ...(payload?.extra || {}) }
              : undefined,
          savedAtMs: Date.now(),
        }
      : { ...payload, savedAtMs: Date.now() };
    const sanitized = sanitizeCredentialsInput(combined);
    if (!sanitized) {
      throw new Error('凭证内容为空或格式无效');
    }
    return sanitized;
  }

  setCredentials(key, payload, { merge = false, bumpGeneration = true, clearCache = true } = {}) {
    const sanitized = this._prepareCredentialsRecord(key, payload, { merge });
    this.credentialsMap[key] = sanitized;
    this.persistCredentials();
    if (bumpGeneration) {
      this._bumpKeyGeneration(key);
    }
    if (clearCache) {
      this.resultCache.delete(key);
    }
    return {
      hasCredentials: true,
      savedAtMs: sanitized.savedAtMs,
    };
  }

  async setCredentialsAsync(key, payload, { merge = false, bumpGeneration = true, clearCache = true } = {}) {
    const sanitized = this._prepareCredentialsRecord(key, payload, { merge });
    this.credentialsMap[key] = sanitized;
    await this.persistCredentialsAsync();
    if (bumpGeneration) {
      this._bumpKeyGeneration(key);
    }
    if (clearCache) {
      this.resultCache.delete(key);
    }
    return {
      hasCredentials: true,
      savedAtMs: sanitized.savedAtMs,
    };
  }

  _hasUsefulCardData(card) {
    return (
      card.quotaWindows.length > 0 ||
      card.daily30.length > 0 ||
      card.breakdowns.length > 0 ||
      card.billingSummary.periodCost !== null ||
      card.billingSummary.todayCost !== null
    );
  }

  _closeWorkerClientForPath(filePath) {
    const entry = this.moduleCache.get(filePath);
    if (entry?.workerClient) {
      entry.workerClient.close();
      entry.workerClient = null;
    }
  }

  _workerClientForEntry(entry) {
    if (!entry.workerClient || entry.workerClient.closed) {
      entry.workerClient = new PluginWorkerClient(entry.meta.filePath);
    }
    return entry.workerClient;
  }

  async resumeWebSession(key, payload, savedAtMs, isEnabled) {
    if (!isExternalProviderKey(key)) return false;
    const previous = this.credentialsMap[key];
    if (!previous?.cookie || previous.savedAtMs !== savedAtMs) return false;
    const entry = (await this.loadPlugins()).find(e => e.meta.key === key);
    if (!entry?.meta.auth?.resumeWebSession || !isEnabled()) return false;

    // A background refresh can update only the cookies previously supplied by interactive login.
    const allowed = new Set(previous.cookie.split(';').map(pair => pair.split('=', 1)[0].trim()));
    const cookies = Object.fromEntries(Object.entries(payload?.cookies || {}).filter(([k]) => allowed.has(k)));
    const candidate = sanitizeCredentialsInput({
      cookies,
      userAgent: previous.userAgent,
      origin: previous.origin,
      ...(previous.storage ? { storage: previous.storage } : {}),
      ...(previous.token ? { token: previous.token } : {}),
      ...(previous.extra ? { extra: previous.extra } : {}),
    });
    if (!candidate?.cookie) return false;
    const result = await this._workerClientForEntry(entry).fetch(
      {
        nowMs: Date.now(),
        forceRefresh: true,
        credentials: candidate,
      },
      {
        timeoutMs: entry.meta.timeoutMs,
        label: entry.meta.name,
        rpcHandlers: {
          saveCredentials: () => false,
          clearCredentials: () => false,
          'helper:httpRequestJson': (rawUrl, rawOpts) => this._safeHttpRequestJson(rawUrl, rawOpts),
          'helper:httpRequestRaw': (rawUrl, rawOpts) => this._safeHttpRequestRaw(rawUrl, rawOpts),
          'helper:computeQuotaWindow': (...args) => computeQuotaWindow(...args),
          'helper:formatDurationZh': (...args) => formatDurationZh(...args),
        },
      }
    );
    if (!result || typeof result !== 'object' || result.ok === false || result.needsAuth || result.error) return false;
    const priorAccount = this.resultCache.get(key)?.lastGoodCard?.accountEmail;
    if (priorAccount && (result.account ?? result.accountEmail) !== priorAccount) return false;
    if (this.credentialsMap[key] !== previous || this.moduleCache.get(entry.meta.filePath) !== entry || !isEnabled()) return false;
    this.setCredentials(key, candidate);
    const now = Date.now();
    const card = buildNormalizedCard(entry.meta, result, { nowMs: now });
    const hasUsefulData = this._hasUsefulCardData(card);
    this.resultCache.set(key, {
      fetchedAtMs: now,
      card,
      ok: true,
      error: null,
      lastGoodCard: hasUsefulData ? card : null,
      lastGoodAtMs: hasUsefulData ? now : 0,
    });
    return true;
  }

  clearCredentials(key) {
    if (!isExternalProviderKey(key)) return false;
    const existed =
      Object.prototype.hasOwnProperty.call(this.credentialsMap, key) ||
      Object.prototype.hasOwnProperty.call(this._unreadableKeychainEntries, key);
    if (this.keychain?.isAvailable?.()) {
      try {
        this.keychain.delete(providerKeychainAccount(key));
      } catch {}
    }
    if (existed) {
      delete this.credentialsMap[key];
      delete this._unreadableKeychainEntries[key];
      this.persistCredentials();
    }
    this._bumpKeyGeneration(key);
    this.resultCache.delete(key);
    return existed;
  }

  async clearCredentialsAsync(key) {
    if (!isExternalProviderKey(key)) return false;
    const existed =
      Object.prototype.hasOwnProperty.call(this.credentialsMap, key) ||
      Object.prototype.hasOwnProperty.call(this._unreadableKeychainEntries, key);
    if (await this._kcIsAvailableAsync()) {
      try {
        await this._kcDeleteAsync(providerKeychainAccount(key));
      } catch {}
    }
    if (existed) {
      delete this.credentialsMap[key];
      delete this._unreadableKeychainEntries[key];
      await this.persistCredentialsAsync();
    }
    this._bumpKeyGeneration(key);
    this.resultCache.delete(key);
    return existed;
  }

  clearCaches() {
    for (const entry of this.moduleCache.values()) {
      entry?.workerClient?.close();
    }
    this.moduleCache.clear();
    this.resultCache.clear();
  }

  close() {
    this.clearCaches();
  }

  async importPluginSource({ fileName, content }) {
    const cleanName = sanitizePluginFileName(fileName);
    if (!cleanName) {
      throw new Error('插件文件名无效（仅支持字母、数字、连字符或下划线，且须为 .mjs 文件）');
    }
    if (typeof content !== 'string' || !content.trim()) {
      throw new Error('插件内容不能为空');
    }
    if (Buffer.byteLength(content, 'utf8') > MAX_PLUGIN_BYTES) {
      throw new Error('插件文件过大（最大支持 256 KB）');
    }

    mkdirSync(this.providersDir, { recursive: true, mode: 0o700 });
    const targetPath = join(this.providersDir, cleanName);
    const tmpName = `.import-${process.pid}-${randomUUID().slice(0, 8)}.mjs`;
    const tmpPath = join(this.providersDir, tmpName);
    const stem = basename(cleanName, '.mjs');

    let parsed;
    try {
      writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
      const realTmpPath = realpathSync(tmpPath);
      const validatorScript = `
        import { pathToFileURL } from 'node:url';
        const mod = await import(pathToFileURL(process.argv[1]).href);
        const def = mod?.default && typeof mod.default === 'object' ? mod.default : mod;
        const hasFetch =
          typeof def?.fetch === 'function' ||
          typeof mod?.fetch === 'function' ||
          typeof def?.fetchQuota === 'function' ||
          typeof mod?.default === 'function';
        const meta = {
          id: def?.id ?? mod?.id ?? null,
          name: def?.name ?? mod?.name ?? null,
          shortName: def?.shortName ?? mod?.shortName ?? null,
          icon: def?.icon ?? mod?.icon ?? null,
          accentColor: def?.accentColor ?? mod?.accentColor ?? null,
          currency: def?.currency ?? mod?.currency ?? null,
          currencySymbol: def?.currencySymbol ?? mod?.currencySymbol ?? null,
          detailUrl: def?.detailUrl ?? mod?.detailUrl ?? null,
          auth: def?.auth ?? mod?.auth ?? null,
          cacheTtlMs: def?.cacheTtlMs ?? mod?.cacheTtlMs ?? null,
          timeoutMs: def?.timeoutMs ?? mod?.timeoutMs ?? null,
          hasFetch,
        };
        process.stdout.write('\\n__ATM_PLUGIN_META__:' + JSON.stringify(meta));
      `;
      let stdout = '';
      try {
        const res = await execFileAsync(
          process.execPath,
          [...resolveNodePermissionFlags(realTmpPath), '--input-type=module', '-e', validatorScript, realTmpPath],
          {
            timeout: 5000,
            maxBuffer: 512 * 1024,
            env: {
              PATH: process.env.PATH || '',
              NODE_ENV: process.env.NODE_ENV || '',
            },
          }
        );
        stdout = res.stdout || '';
      } catch (childErr) {
        const detail = childErr?.killed
          ? '插件初始化校验超时（5s）'
          : (childErr?.stderr || childErr?.message || '插件语法或初始化校验失败').trim().split(/\r?\n/).slice(-8).join(' ');
        throw new Error(detail);
      }
      const marker = '\n__ATM_PLUGIN_META__:';
      const idx = stdout.lastIndexOf(marker);
      if (idx === -1) {
        throw new Error('插件校验未返回有效元数据');
      }
      const metaSrc = JSON.parse(stdout.slice(idx + marker.length));
      const syntheticMod = {
        default: {
          ...metaSrc,
          fetch: metaSrc.hasFetch ? () => ({}) : undefined,
        },
      };
      parsed = parseLoadedPluginModule(syntheticMod, {
        stem,
        fileName: cleanName,
        filePath: targetPath,
      });
      parsed.meta.capabilities = analyzePluginCapabilities(content);
      const existing = await this.loadPlugins();
      const collision = existing.find(
        (e) => e.meta.key === parsed.meta.key && e.meta.fileName !== cleanName
      );
      if (collision) {
        throw new Error(
          `已存在相同 ID (${parsed.meta.providerId}) 的插件文件（${collision.meta.fileName}），请先移除旧插件或更换 ID。`
        );
      }
      renameSync(tmpPath, targetPath);
      try {
        chmodSync(targetPath, 0o600);
      } catch {}
    } catch (err) {
      try {
        if (existsSync(tmpPath)) unlinkSync(tmpPath);
      } catch {}
      throw err;
    }

    const prevKey = this.moduleCache.get(targetPath)?.meta?.key || null;
    if (prevKey && prevKey !== parsed.meta.key) {
      this._bumpKeyGeneration(prevKey);
      this.resultCache.delete(prevKey);
    }
    this._closeWorkerClientForPath(targetPath);
    this.moduleCache.delete(targetPath);
    this.resultCache.delete(parsed.meta.key);
    return {
      fileName: cleanName,
      filePath: targetPath,
      meta: parsed.meta,
    };
  }

  async removePlugin({ fileName = null, key = null } = {}) {
    let targetFile = fileName
      ? sanitizePluginFileName(fileName) || resolveSafeExistingPluginFileName(fileName)
      : null;
    let resolvedKey = typeof key === 'string' && isExternalProviderKey(key) ? key : null;

    if ((!targetFile && resolvedKey) || (targetFile && !resolvedKey)) {
      const loaded = await this.loadPlugins();
      if (!targetFile && resolvedKey) {
        const found = loaded.find((e) => e.meta.key === resolvedKey);
        if (found) targetFile = found.meta.fileName;
      } else if (targetFile && !resolvedKey) {
        const found = loaded.find((e) => e.meta.fileName === targetFile);
        if (found) resolvedKey = found.meta.key;
      }
    }
    if (!targetFile) {
      return { deleted: false, fileName: null, key: resolvedKey };
    }

    const fullPath = join(this.providersDir, targetFile);
    if (!existsSync(fullPath)) {
      return { deleted: false, fileName: targetFile, key: resolvedKey };
    }

    if (!resolvedKey) {
      const cached = this.moduleCache.get(fullPath);
      resolvedKey = cached?.meta?.key || null;
    }

    this._closeWorkerClientForPath(fullPath);
    unlinkSync(fullPath);
    this.moduleCache.delete(fullPath);
    if (resolvedKey) {
      this._bumpKeyGeneration(resolvedKey);
      this.resultCache.delete(resolvedKey);
      this.clearCredentials(resolvedKey);
    }
    return { deleted: true, fileName: targetFile, key: resolvedKey };
  }

  listPluginFiles() {
    if (!this.providersDir || !existsSync(this.providersDir)) return [];
    let resolvedProvidersDir;
    try {
      resolvedProvidersDir = realpathSync(this.providersDir);
    } catch {
      return [];
    }
    let entries;
    try {
      entries = readdirSync(this.providersDir);
    } catch {
      return [];
    }
    const files = [];
    for (const name of entries) {
      if (!name || name.startsWith('.')) continue;
      if (name.includes('/') || name.includes('..')) continue;
      if (extname(name).toLowerCase() !== '.mjs') continue;
      if (name.endsWith('.example.mjs') || name.endsWith('.disabled.mjs')) continue;
      const fullPath = join(this.providersDir, name);
      try {
        const st = lstatSync(fullPath);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        const realFile = realpathSync(fullPath);
        if (realFile !== resolvedProvidersDir && !realFile.startsWith(`${resolvedProvidersDir}${sep}`)) {
          continue;
        }
        files.push({ fileName: name, filePath: fullPath, mtimeMs: st.mtimeMs, sizeBytes: st.size });
      } catch {
        // Ignore broken symlinks or unreadable entries
      }
    }
    return files.sort((a, b) => a.fileName.localeCompare(b.fileName));
  }

  async loadPlugins() {
    if (this.loadPluginsInflight) {
      return this.loadPluginsInflight;
    }
    let p;
    p = (async () => {
      const files = this.listPluginFiles();
      const activePaths = new Set(files.map((f) => f.filePath));
      for (const cachedPath of this.moduleCache.keys()) {
        if (!activePaths.has(cachedPath)) {
          this._closeWorkerClientForPath(cachedPath);
          this.moduleCache.delete(cachedPath);
        }
      }

      const loaded = [];
      const seenKeys = new Set();

      for (const f of files) {
        const stem = basename(f.fileName, '.mjs');
        const cached = this.moduleCache.get(f.filePath);
        let entry = cached;

        if (!entry || entry.mtimeMs !== f.mtimeMs || entry.sizeBytes !== f.sizeBytes) {
          let workerClient = null;
          try {
            if (cached?.workerClient) {
              cached.workerClient.close();
            }
            workerClient = new PluginWorkerClient(f.filePath);
            const inspected = await workerClient.inspect({ label: stem });
            const syntheticMod = {
              default: {
                ...inspected,
                fetch: inspected?.hasFetch ? () => ({}) : undefined,
              },
            };
            const parsed = parseLoadedPluginModule(syntheticMod, {
              stem,
              fileName: f.fileName,
              filePath: f.filePath,
            });
            try {
              parsed.meta.capabilities = analyzePluginCapabilities(readFileSync(f.filePath, 'utf8'));
            } catch {
              parsed.meta.capabilities = [];
            }
            if (parsed.plugin?.fetch) {
              parsed.plugin.fetch.__atmWorkerPlaceholder = true;
            }
            entry = {
              mtimeMs: f.mtimeMs,
              sizeBytes: f.sizeBytes,
              plugin: parsed.plugin,
              meta: parsed.meta,
              loadError: null,
              workerClient,
            };
            // Invalidate previous runtime result when plugin source changed
            this.resultCache.delete(parsed.meta.key);
          } catch (err) {
            workerClient?.close();
            const fallbackSlug = sanitizeSlug(stem, 'plugin') || `plugin-${loaded.length + 1}`;
            entry = {
              mtimeMs: f.mtimeMs,
              sizeBytes: f.sizeBytes,
              plugin: null,
              meta: {
                key: `ext:${fallbackSlug}`,
                providerId: fallbackSlug,
                name: stem,
                shortName: stem,
                icon: 'exclamationmark.triangle',
                accentColor: null,
                currency: 'USD',
                currencySymbol: '$',
                detailUrl: null,
                auth: null,
                fileName: f.fileName,
                filePath: f.filePath,
                cacheTtlMs: DEFAULT_CACHE_TTL_MS,
                timeoutMs: DEFAULT_TIMEOUT_MS,
              },
              loadError: err?.message ? String(err.message) : '插件加载失败',
              workerClient: null,
            };
          }
          this.moduleCache.set(f.filePath, entry);
        }

        if (seenKeys.has(entry.meta.key)) continue;
        seenKeys.add(entry.meta.key);
        loaded.push(entry);
      }

      return loaded;
    })().finally(() => {
      if (this.loadPluginsInflight === p) {
        this.loadPluginsInflight = null;
      }
    });
    this.loadPluginsInflight = p;
    return p;
  }

  async listMetadata({ enabledTools = null } = {}) {
    const loaded = await this.loadPlugins();
    return loaded.map((entry) => {
      const enabled = !enabledTools || enabledTools[entry.meta.key] !== false;
      const res = this.resultCache.get(entry.meta.key);
      return {
        key: entry.meta.key,
        providerId: entry.meta.providerId,
        name: entry.meta.name,
        shortName: entry.meta.shortName,
        icon: entry.meta.icon,
        accentColor: entry.meta.accentColor,
        currency: entry.meta.currency,
        currencySymbol: entry.meta.currencySymbol,
        detailUrl: entry.meta.detailUrl,
        auth: entry.meta.auth || null,
        hasCredentials: this.hasCredentials(entry.meta.key),
        credentialsSavedAtMs: this.getCredentialsUpdatedAt(entry.meta.key),
        fileName: entry.meta.fileName,
        filePath: entry.meta.filePath,
        enabled,
        ok: entry.loadError ? false : res ? res.ok : true,
        error: entry.loadError || res?.error || null,
      };
    });
  }

  async fetchSingle(entry, { nowMs = Date.now(), forceRefresh = false } = {}) {
    const { meta, plugin, loadError } = entry;
    if (loadError || !plugin) {
      return {
        meta,
        ok: false,
        error: loadError || '插件不可用',
        card: buildNormalizedCard(meta, {}, { nowMs, errorMessage: loadError || '插件不可用' }),
      };
    }

    if (!forceRefresh && this.inflight.has(meta.key)) {
      return this.inflight.get(meta.key);
    }

    const cached = this.resultCache.get(meta.key);
    if (!forceRefresh && cached && nowMs - cached.fetchedAtMs < meta.cacheTtlMs) {
      return {
        meta,
        ok: cached.ok,
        error: cached.error,
        card: cached.card,
      };
    }

    const startGen = this.keyGenerations.get(meta.key) || 0;
    const isSameGen = () => (this.keyGenerations.get(meta.key) || 0) === startGen;
    let p;
    p = (async () => {
      try {
        const saveCredentials = (patch) => {
          if (!isSameGen()) return false;
          const clean = sanitizeCredentialsInput(patch);
          if (!clean) return false;
          this.setCredentials(meta.key, clean, {
            merge: true,
            bumpGeneration: false,
            clearCache: false,
          });
          return true;
        };
        const clearCredentials = () => this.clearCredentials(meta.key);
        const useDirectPlugin =
          typeof plugin?.fetch === 'function' && plugin.fetch.__atmWorkerPlaceholder !== true;
        const raw = useDirectPlugin
          ? await runWithTimeout(
              Promise.resolve().then(() =>
                plugin.fetch({
                  nowMs,
                  forceRefresh,
                  credentials: this.getCredentials(meta.key),
                  saveCredentials,
                  clearCredentials,
                  helpers: {
                    httpRequestJson: (rawUrl, rawOpts) => this._safeHttpRequestJson(rawUrl, rawOpts),
                    httpRequestRaw: (rawUrl, rawOpts) => this._safeHttpRequestRaw(rawUrl, rawOpts),
                    computeQuotaWindow,
                    formatDurationZh,
                  },
                })
              ),
              meta.timeoutMs,
              meta.name
            )
          : await this._workerClientForEntry(entry).fetch(
              {
                nowMs,
                forceRefresh,
                credentials: this.getCredentials(meta.key),
              },
              {
                timeoutMs: meta.timeoutMs,
                label: meta.name,
                rpcHandlers: {
                  saveCredentials,
                  clearCredentials,
                  'helper:httpRequestJson': (rawUrl, rawOpts) => this._safeHttpRequestJson(rawUrl, rawOpts),
                  'helper:httpRequestRaw': (rawUrl, rawOpts) => this._safeHttpRequestRaw(rawUrl, rawOpts),
                  'helper:computeQuotaWindow': (...args) => computeQuotaWindow(...args),
                  'helper:formatDurationZh': (...args) => formatDurationZh(...args),
                },
              }
            );
        const card = buildNormalizedCard(meta, raw, { nowMs });
        const ok = raw?.ok !== false;
        const errMsg =
          typeof raw?.error === 'string' && raw.error.trim() ? raw.error.trim() : null;
        const prev = this.resultCache.get(meta.key);
        const hasUsefulData = this._hasUsefulCardData(card);

        if (this.inflight.get(meta.key) === p && isSameGen()) {
          this.resultCache.set(meta.key, {
            fetchedAtMs: Date.now(),
            card,
            ok: ok && !errMsg,
            error: errMsg,
            lastGoodCard: hasUsefulData ? card : prev?.lastGoodCard || null,
            lastGoodAtMs: hasUsefulData ? Date.now() : prev?.lastGoodAtMs || 0,
          });
        }

        return { meta, ok: ok && !errMsg, error: errMsg, card };
      } catch (err) {
        const errMsg = err?.message ? String(err.message) : '插件执行失败';
        const prev = this.resultCache.get(meta.key);
        if (prev?.lastGoodCard && nowMs - prev.lastGoodAtMs <= STALE_GRACE_MS && isSameGen()) {
          const staleCard = {
            ...prev.lastGoodCard,
            stale: true,
            statusText: '缓存数据',
            quotaHint: prev.lastGoodCard.quotaHint || errMsg,
          };
          if (this.inflight.get(meta.key) === p) {
            this.resultCache.set(meta.key, {
              ...prev,
              fetchedAtMs: Date.now(),
              card: staleCard,
              ok: false,
              error: errMsg,
            });
          }
          return { meta, ok: false, error: errMsg, card: staleCard };
        }
        const errCard = buildNormalizedCard(meta, {}, { nowMs, errorMessage: errMsg });
        if (this.inflight.get(meta.key) === p && isSameGen()) {
          this.resultCache.set(meta.key, {
            fetchedAtMs: Date.now(),
            card: errCard,
            ok: false,
            error: errMsg,
            lastGoodCard: prev?.lastGoodCard || null,
            lastGoodAtMs: prev?.lastGoodAtMs || 0,
          });
        }
        return { meta, ok: false, error: errMsg, card: errCard };
      }
    })().finally(() => {
      if (this.inflight.get(meta.key) === p) {
        this.inflight.delete(meta.key);
      }
    });

    this.inflight.set(meta.key, p);
    return p;
  }

  async fetchAll({ nowMs = Date.now(), forceRefresh = false, enabledTools = null, onlyKey = null } = {}) {
    const loaded = await this.loadPlugins();
    const results = await Promise.all(
      loaded.map(async (entry) => {
        const enabled = !enabledTools || enabledTools[entry.meta.key] !== false;
        if (!enabled) {
          const prev = this.resultCache.get(entry.meta.key);
          return {
            meta: entry.meta,
            enabled: false,
            ok: entry.loadError ? false : prev ? prev.ok : true,
            error: entry.loadError || null,
            card: prev?.card || buildNormalizedCard(entry.meta, { statusText: '已关闭' }, { nowMs }),
          };
        }
        if (onlyKey && entry.meta.key !== onlyKey) {
          const prev = this.resultCache.get(entry.meta.key);
          return {
            meta: entry.meta,
            enabled: true,
            ok: entry.loadError ? false : prev ? prev.ok : true,
            error: entry.loadError || prev?.error || null,
            card: prev?.card || buildNormalizedCard(entry.meta, {}, { nowMs }),
          };
        }
        const res = await this.fetchSingle(entry, {
          nowMs,
          forceRefresh: onlyKey ? true : forceRefresh,
        });
        return { ...res, enabled: true };
      })
    );

    const cards = {};
    const overviewWindows = [];
    const providers = [];
    let activeAccounts = 0;

    for (const r of results) {
      cards[r.meta.key] = r.card;
      providers.push({
        key: r.meta.key,
        providerId: r.meta.providerId,
        name: r.meta.name,
        shortName: r.meta.shortName,
        icon: r.meta.icon,
        accentColor: r.meta.accentColor,
        currency: r.meta.currency,
        currencySymbol: r.meta.currencySymbol,
        detailUrl: r.card?.detailUrl || r.meta.detailUrl || null,
        auth: r.meta.auth || null,
        hasCredentials: this.hasCredentials(r.meta.key),
        credentialsSavedAtMs: this.getCredentialsUpdatedAt(r.meta.key),
        fileName: r.meta.fileName,
        filePath: r.meta.filePath,
        enabled: r.enabled,
        ok: r.ok,
        error: r.error,
      });
      if (r.enabled) {
        if (r.card?.accountEmail) activeAccounts += 1;
        const ov = buildOverviewWindow(r.meta, r.card);
        if (ov) overviewWindows.push(ov);
      }
    }

    return {
      providersDir: this.providersDir,
      providers,
      cards,
      overviewWindows,
      activeAccounts,
    };
  }
}
