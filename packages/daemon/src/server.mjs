import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { pathToFileURL, URL } from 'node:url';
import { CodexAdapter } from './adapters/codex.mjs';
import { AntigravityAdapter, loadAntigravitySessionTitles } from './adapters/antigravity.mjs';
import { ClaudeCodeAdapter } from './adapters/claude-code.mjs';
import { DevinAdapter, loadDevinSessionTitles } from './adapters/devin.mjs';
import { CodeBuddyAdapter } from './adapters/codebuddy.mjs';
import { OpenCodeAdapter } from './adapters/opencode.mjs';
import { GeminiCliAdapter } from './adapters/gemini-cli.mjs';
import { ClineAdapter } from './adapters/cline.mjs';
import { drainCursorSpool, processCursorHookPayload, syncCursorHistoryEvents } from './adapters/cursor.mjs';
import { inspectAppsStatusAsync } from './apps.mjs';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import {
  loadOrCreateDaemonToken,
  loadOrCreateIngestToken,
  validateLocalRequest,
  verifyDaemonToken, defaultStateDir } from './auth.mjs';
import { CdpInlineInjector } from './cdp-injector.mjs';
import {
  defaultExternalProvidersDir,
  ExternalProviderRegistry,
  isExternalProviderKey,
} from './external-providers.mjs';
import {
  inspectLocalFingerprintTargetsAsync,
  readLmfpdCacheMeta,
  runLmfpdCheck,
  sanitizeEndpoint,
  validateEndpointBaseUrl,
} from './fingerprint.mjs';
import {
  buildRemoteToolSetup,
  CURSOR_EVENTS,
  getPackageMeta,
  inspectClaudePlugin,
  inspectClaudeStatusline,
  installClaudePlugin,
  installClaudeStatusline,
  resolvePackageRoot,
  uninstallClaudePlugin,
  uninstallClaudeStatusline,
} from './installer.mjs';
import { normalizeProxyUrl } from './net.mjs';
import { getPricingDataMeta, loadCustomPricing, writeCustomPricingTemplateIfMissing } from './pricing.mjs';
import { assembleAllQuotas, fetchClaudeQuota, fetchCursorQuota, getAllQuotas, resolveClaudeProxyConfig } from './quota.mjs';
import { formatDurationZh } from './quota-format.mjs';
import { renderReceiptAscii, renderReceiptSvg } from './receipt.mjs';
import { TurnStore } from './store.mjs';
import { initPricingFeed, refreshPricingFeedNow, triggerFeedRefreshForUnpriced } from './pricing-feed.mjs';
import { createKeychainStore, isDefaultKeychainEnabled, KEYCHAIN_REF } from './keychain.mjs';
import { createStatuspageMonitor } from './statuspage.mjs';
import { createAlertDispatcher, DEFAULT_ALERT_CONFIG, normalizeAlertConfig, sendWebhook, validateWebhookUrl } from './alerts.mjs';
import { TOOL_LABELS } from './format.mjs';

const TOOL_KEYS = [
  'antigravity',
  'codex',
  'claude',
  'cursor',
  'codebuddy',
  'devin',
  'opencode',
  'gemini-cli',
  'cline',
];
const VALID_TEMPLATE_FILENAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}\.mjs$/;
const FINGERPRINT_PROTOCOLS = new Set(['openai', 'responses', 'anthropic', 'gemini']);
const CURSOR_EVENT_SET = new Set(CURSOR_EVENTS);
const PROTECTED_ROUTES = new Set([
  'POST /v1/config',
  'POST /v1/cursor/sync-local',
  'POST /v1/claude/sync-local',
  'POST /v1/claude/statusline',
  'POST /v1/providers/reload',
  'POST /v1/providers/import',
  'POST /v1/providers/templates/install',
  'DELETE /v1/providers',
  'POST /v1/providers/auth',
  'POST /v1/providers/auth/resume',
  'DELETE /v1/providers/auth',
  'GET /v1/fingerprint/overview',
  'POST /v1/fingerprint/endpoints',
  'DELETE /v1/fingerprint/endpoints',
  'POST /v1/fingerprint/run',
  'POST /v1/pricing/refresh',
  'POST /v1/pricing/init-custom',
  'POST /v1/alerts/test',
  'GET /v1/accounts',
  'POST /v1/accounts',
  'DELETE /v1/accounts',
  'POST /v1/ingest',
]);

function hydrateOrMigrateSecret(rawVal, kcAccount, keychainStore, useKeychain) {
  const canKc = Boolean(useKeychain && keychainStore?.isAvailable?.());
  if (rawVal === KEYCHAIN_REF) {
    if (canKc) {
      const val = keychainStore.get(kcAccount);
      return { value: typeof val === 'string' && val.trim() ? val.trim() : null, migrated: false, storage: 'keychain' };
    }
    return { value: null, migrated: false, storage: 'keychain' };
  }
  if (typeof rawVal === 'string' && rawVal.trim()) {
    const clean = rawVal.trim();
    if (canKc) {
      const ok = keychainStore.set(kcAccount, clean);
      return { value: clean, migrated: ok, storage: ok ? 'keychain' : 'file' };
    }
    return { value: clean, migrated: false, storage: 'file' };
  }
  return { value: null, migrated: false, storage: null };
}

function loadMeterConfig(configPath, { keychainStore = null } = {}) {
  const defaults = {
    enabled: true,
    tools: {
      antigravity: true,
      codex: true,
      claude: true,
      cursor: true,
      codebuddy: true,
      devin: true,
      opencode: true,
      'gemini-cli': true,
      cline: true,
    },
    inlineEnabled: true,
    inlineTools: {
      antigravity: true,
      codex: true,
      claude: true,
      cursor: true,
      codebuddy: true,
      devin: true,
      opencode: true,
      'gemini-cli': true,
      cline: true,
    },
    useKeychain: true,
    cursorCookie: null,
    claudeCookie: null,
    claudeProxyUrl: null,
    claudeQuotaEnabled: false,
    alerts: { ...DEFAULT_ALERT_CONFIG },
    webhookUrl: null,
    webhookSecret: null,
    costBudgetDailyUsd: null,
    costBudgetWeeklyUsd: null,
    costBudgetMonthlyUsd: null,
    toolBudgets: {},
    planFeesUsd: {},
    accountProfiles: [],
    fingerprintEndpoints: [],
  };
  if (!configPath || !existsSync(configPath)) {
    return { config: defaults, migrated: false, hasPlaintextSecrets: false, hasKeychainSecrets: false };
  }
  try {
    chmodSync(configPath, 0o600);
  } catch {}
  try {
    const raw = JSON.parse(readFileSync(configPath, 'utf8'));
    const useKeychain = typeof raw?.useKeychain === 'boolean' ? raw.useKeychain : true;
    const tools = { ...defaults.tools };
    const inlineTools = { ...defaults.inlineTools };
    for (const k of TOOL_KEYS) {
      if (typeof raw?.tools?.[k] === 'boolean') tools[k] = raw.tools[k];
      if (typeof raw?.inlineTools?.[k] === 'boolean') inlineTools[k] = raw.inlineTools[k];
    }
    if (raw?.tools && typeof raw.tools === 'object') {
      for (const [k, v] of Object.entries(raw.tools)) {
        if (isExternalProviderKey(k) && typeof v === 'boolean') {
          tools[k] = v;
        }
      }
    }
    let migrated = false;
    let hasPlaintextSecrets = false;
    let hasKeychainSecrets = false;
    const trackSecret = (res) => {
      if (res.migrated) migrated = true;
      if (res.storage === 'file') hasPlaintextSecrets = true;
      else if (res.storage === 'keychain') hasKeychainSecrets = true;
    };
    const curRes = hydrateOrMigrateSecret(raw?.cursorCookie, 'config:cursorCookie', keychainStore, useKeychain);
    trackSecret(curRes);
    const claudeRes = hydrateOrMigrateSecret(raw?.claudeCookie, 'config:claudeCookie', keychainStore, useKeychain);
    trackSecret(claudeRes);
    const webhookUrlRes = hydrateOrMigrateSecret(raw?.webhookUrl, 'config:webhookUrl', keychainStore, useKeychain);
    trackSecret(webhookUrlRes);
    const webhookSecRes = hydrateOrMigrateSecret(raw?.webhookSecret, 'config:webhookSecret', keychainStore, useKeychain);
    trackSecret(webhookSecRes);
    const cursorCookie = curRes.value;
    const claudeCookie = claudeRes.value;
    const claudeProxyUrl = normalizeProxyUrl(raw?.claudeProxyUrl);
    const toolBudgets = {};
    if (raw?.toolBudgets && typeof raw.toolBudgets === 'object' && !Array.isArray(raw.toolBudgets)) {
      for (const [tk, tb] of Object.entries(raw.toolBudgets)) {
        if (!tb || typeof tb !== 'object') continue;
        const entry = {};
        if (Number.isFinite(Number(tb.dailyUsd)) && Number(tb.dailyUsd) > 0) entry.dailyUsd = Number(tb.dailyUsd);
        if (Number.isFinite(Number(tb.weeklyUsd)) && Number(tb.weeklyUsd) > 0) entry.weeklyUsd = Number(tb.weeklyUsd);
        if (Number.isFinite(Number(tb.monthlyUsd)) && Number(tb.monthlyUsd) > 0) entry.monthlyUsd = Number(tb.monthlyUsd);
        if (Object.keys(entry).length > 0) toolBudgets[tk] = entry;
      }
    }
    const planFeesUsd = {};
    if (raw?.planFeesUsd && typeof raw.planFeesUsd === 'object' && !Array.isArray(raw.planFeesUsd)) {
      for (const [tk, fee] of Object.entries(raw.planFeesUsd)) {
        if (Number.isFinite(Number(fee)) && Number(fee) > 0) {
          planFeesUsd[tk] = Number(fee);
        }
      }
    }
    const accountProfiles = Array.isArray(raw?.accountProfiles)
      ? raw.accountProfiles
          .filter((p) => p && typeof p === 'object' && typeof p.tool === 'string' && p.tool.trim())
          .map((p) => {
            const id = typeof p.id === 'string' && p.id.trim() ? p.id.trim() : `acc-${randomUUID().slice(0, 8)}`;
            const secRes = hydrateOrMigrateSecret(p.cookie, `profile:${id}:secret`, keychainStore, useKeychain);
            trackSecret(secRes);
            return {
              id,
              tool: p.tool.trim(),
              label: typeof p.label === 'string' && p.label.trim() ? p.label.trim().slice(0, 48) : null,
              email: typeof p.email === 'string' && p.email.trim() ? p.email.trim() : null,
              geminiRoot: typeof p.geminiRoot === 'string' && p.geminiRoot.trim() ? p.geminiRoot.trim() : null,
              codexHome: typeof p.codexHome === 'string' && p.codexHome.trim() ? p.codexHome.trim() : null,
              cookie: secRes.value || null,
              enabled: typeof p.enabled === 'boolean' ? p.enabled : true,
            };
          })
      : [];
    const fingerprintEndpoints = Array.isArray(raw?.fingerprintEndpoints)
      ? raw.fingerprintEndpoints
          .filter((ep) => ep && typeof ep === 'object' && typeof ep.baseUrl === 'string' && ep.baseUrl.trim())
          .map((ep) => {
            const epId = typeof ep.id === 'string' && ep.id.trim() ? ep.id.trim() : `ep-${randomUUID().slice(0, 8)}`;
            const keyRes = hydrateOrMigrateSecret(ep.apiKey, `fingerprint:${epId}:apiKey`, keychainStore, useKeychain);
            trackSecret(keyRes);
            return {
              id: epId,
              name: typeof ep.name === 'string' && ep.name.trim() ? ep.name.trim() : ep.model || '自定义端点',
              protocol:
                typeof ep.protocol === 'string' && FINGERPRINT_PROTOCOLS.has(ep.protocol.trim().toLowerCase())
                  ? ep.protocol.trim().toLowerCase()
                  : 'openai',
              baseUrl: ep.baseUrl.trim(),
              model: typeof ep.model === 'string' ? ep.model.trim() : '',
              apiKey: keyRes.value || '',
              createdAtMs: Number(ep.createdAtMs) || Date.now(),
            };
          })
      : [];
    return {
      migrated,
      hasPlaintextSecrets,
      hasKeychainSecrets,
      config: {
        enabled: typeof raw?.enabled === 'boolean' ? raw.enabled : true,
        tools,
        inlineEnabled: typeof raw?.inlineEnabled === 'boolean' ? raw.inlineEnabled : true,
        inlineTools,
        useKeychain,
        cursorCookie,
        claudeCookie,
        claudeProxyUrl,
        claudeQuotaEnabled: typeof raw?.claudeQuotaEnabled === 'boolean' ? raw.claudeQuotaEnabled : false,
        quotaRefreshSecs:
          Number.isFinite(Number(raw?.quotaRefreshSecs)) && Number(raw.quotaRefreshSecs) >= 5
            ? Math.min(3600, Math.round(Number(raw.quotaRefreshSecs)))
            : null,
        costBudgetDailyUsd:
          Number.isFinite(Number(raw?.costBudgetDailyUsd)) && Number(raw.costBudgetDailyUsd) > 0
            ? Number(raw.costBudgetDailyUsd)
            : null,
        costBudgetWeeklyUsd:
          Number.isFinite(Number(raw?.costBudgetWeeklyUsd)) && Number(raw.costBudgetWeeklyUsd) > 0
            ? Number(raw.costBudgetWeeklyUsd)
            : null,
        costBudgetMonthlyUsd:
          Number.isFinite(Number(raw?.costBudgetMonthlyUsd)) && Number(raw.costBudgetMonthlyUsd) > 0
            ? Number(raw.costBudgetMonthlyUsd)
            : null,
        alerts: normalizeAlertConfig(raw?.alerts),
        webhookUrl: webhookUrlRes.value ? validateWebhookUrl(webhookUrlRes.value) : null,
        webhookSecret: webhookSecRes.value || null,
        toolBudgets,
        planFeesUsd,
        accountProfiles,
        fingerprintEndpoints,
      },
    };
  } catch {
    return { config: defaults, migrated: false, hasPlaintextSecrets: false, hasKeychainSecrets: false };
  }
}

function publicConfig(cfg, { secretStorage = 'file' } = {}) {
  const claudeProxy = resolveClaudeProxyConfig({ claudeProxyUrl: cfg.claudeProxyUrl });
  return {
    enabled: cfg.enabled,
    tools: cfg.tools,
    inlineEnabled: cfg.inlineEnabled !== false,
    inlineTools: cfg.inlineTools,
    useKeychain: cfg.useKeychain !== false,
    secretStorage,
    hasCursorCookie: Boolean(cfg.cursorCookie && cfg.cursorCookie.trim()),
    hasClaudeCookie: Boolean(cfg.claudeCookie && cfg.claudeCookie.trim()),
    claudeProxyUrl: cfg.claudeProxyUrl || null,
    effectiveClaudeProxyUrl: claudeProxy.proxyUrl || null,
    claudeProxySource: claudeProxy.source,
    claudeQuotaEnabled: cfg.claudeQuotaEnabled === true,
    quotaRefreshSecs: Number.isFinite(cfg.quotaRefreshSecs) ? cfg.quotaRefreshSecs : null,
    costBudgetDailyUsd: Number.isFinite(cfg.costBudgetDailyUsd) ? cfg.costBudgetDailyUsd : null,
    costBudgetWeeklyUsd: Number.isFinite(cfg.costBudgetWeeklyUsd) ? cfg.costBudgetWeeklyUsd : null,
    costBudgetMonthlyUsd: Number.isFinite(cfg.costBudgetMonthlyUsd) ? cfg.costBudgetMonthlyUsd : null,
    alerts: normalizeAlertConfig(cfg.alerts),
    hasWebhookUrl: Boolean(cfg.webhookUrl && cfg.webhookUrl.trim()),
    hasWebhookSecret: Boolean(cfg.webhookSecret && cfg.webhookSecret.trim()),
    toolBudgets: cfg.toolBudgets || {},
    planFeesUsd: cfg.planFeesUsd || {},
    accountProfiles: Array.isArray(cfg.accountProfiles)
      ? cfg.accountProfiles.map(({ cookie, ...rest }) => ({
          ...rest,
          hasCookie: Boolean(cookie && cookie.trim()),
        }))
      : [],
  };
}

function normalizeToolParam(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === 'all') return null;
  return trimmed;
}

export function createMeterServer({
  port = Number(process.env.AI_TURN_METER_PORT || 47831),
  dbPath,
  stateDir,
  providersDir = null,
  geminiRoot = undefined,
  claudeRoot = undefined,
  magpieRoot = undefined,
  devinRoot = undefined,
  opencodeRoot = undefined,
  clineRoots = undefined,
  authToken = null,
  requireAuthToken = true,
  enableWatchers = true,
  enableCdp = process.env.AI_TURN_METER_DISABLE_CDP !== '1',
  enableAntigravityRpc = true,
  enableQuotaProbe = enableWatchers,
  enableStatusProbe = enableQuotaProbe,
  enableExternalProviders = true,
  keychain = undefined,
  useKeychain = undefined,
  claudePluginHomeDir = homedir(),
  claudePluginRoot = undefined,
  enableClaudePluginSync = enableWatchers && claudeRoot === undefined && magpieRoot === undefined,
  loadSessionTitles = loadAntigravitySessionTitles,
  syncCursorQuota = fetchCursorQuota,
  lmfpdDetector = null,
  nowFn = () => Date.now(),
  pricingFeed = false,
} = {}) {
  const store = new TurnStore(dbPath, {
    ...(stateDir ? { customPricingPath: join(stateDir, 'custom-pricing.json') } : {}),
  });
  const effectiveDbPath = dbPath !== undefined ? dbPath : store.dbPath;
  const hookStateDir =
    stateDir || (effectiveDbPath && effectiveDbPath !== ':memory:' ? dirname(effectiveDbPath) : undefined);
  const effectiveToken = authToken || loadOrCreateDaemonToken(hookStateDir);
  const effectiveIngestToken = loadOrCreateIngestToken(hookStateDir);
  const eldMonitor = monitorEventLoopDelay({ resolution: 50 });
  eldMonitor.enable();
  const configPath = hookStateDir ? join(hookStateDir, 'config.json') : null;
  const keychainStore =
    keychain ??
    createKeychainStore({
      enabled: useKeychain ?? isDefaultKeychainEnabled(hookStateDir),
    });
  const loadedCfg = loadMeterConfig(configPath, { keychainStore });
  let config = loadedCfg.config;
  let configHasPlaintextSecrets = Boolean(loadedCfg.hasPlaintextSecrets);
  let configHasKeychainSecrets = Boolean(loadedCfg.hasKeychainSecrets);
  const resolvedProvidersDir = providersDir || defaultExternalProvidersDir(hookStateDir);
  const externalProviders = new ExternalProviderRegistry({
    providersDir: resolvedProvidersDir,
    keychain: keychainStore,
    useKeychain: config.useKeychain !== false,
  });
  const statusMonitor = createStatuspageMonitor();
  const alertDispatcher = createAlertDispatcher({ toolLabels: TOOL_LABELS });
  // Keychain material handed over by「读取本机」. Kept in memory only (never persisted), so a
  // one-time keychain approval keeps quota sync working until the daemon restarts.
  let claudeLocalCreds = { passwords: [], cliCredentials: [] };
  function currentPricingMeta() {
    const customRates = store.customPricingPath ? loadCustomPricing(store.customPricingPath) : null;
    return getPricingDataMeta(customRates);
  }
  function currentSecretStorage() {
    if (config.useKeychain === false || !keychainStore.isAvailable()) return 'file';
    const ext = externalProviders.getSecretStorageSummary?.() || { hasPlaintext: false, hasKeychain: false };
    const hasPlaintext = configHasPlaintextSecrets || Boolean(ext.hasPlaintext);
    const hasKeychain = configHasKeychainSecrets || Boolean(ext.hasKeychain);
    if (hasPlaintext && hasKeychain) return 'partial';
    if (hasPlaintext) return 'file';
    return 'keychain';
  }
  function currentPublicConfig() {
    return publicConfig(config, { secretStorage: currentSecretStorage() });
  }

  function computeCostBudgets(nowMs = nowFn()) {
    try {
      const magpieUsage =
        typeof store.getHostUsageBudget === 'function'
          ? store.getHostUsageBudget({ host: 'claude-magpie', nowMs })
          : null;
      const hasMagpie = Boolean(magpieUsage && magpieUsage.trailing7dTurns > 0);
      const toolBudgetKeys = Object.keys(config.toolBudgets || {});
      const hasGlobalLimits =
        (Number.isFinite(config.costBudgetDailyUsd) && config.costBudgetDailyUsd > 0) ||
        (Number.isFinite(config.costBudgetWeeklyUsd) && config.costBudgetWeeklyUsd > 0) ||
        (Number.isFinite(config.costBudgetMonthlyUsd) && config.costBudgetMonthlyUsd > 0);
      const hasLimits = hasGlobalLimits || toolBudgetKeys.length > 0;
      if (!hasLimits && !hasMagpie) return null;
      const mk = (limit, used) =>
        Number.isFinite(limit) && limit > 0
          ? {
              limitUsd: limit,
              usedUsd: Number((used || 0).toFixed(4)),
              pct: Number(Math.min(999, ((used || 0) / limit) * 100).toFixed(1)),
              exceeded: (used || 0) >= limit,
            }
          : null;
      const usage = hasLimits ? store.getCostBudgetUsage({ nowMs }) : null;
      const byTool = {};
      if (usage?.byTool && toolBudgetKeys.length > 0) {
        for (const tk of toolBudgetKeys) {
          const tb = config.toolBudgets[tk];
          const tu = usage.byTool[tk] || { todayCostUsd: 0, trailing7dCostUsd: 0, monthCostUsd: 0 };
          const d = mk(tb?.dailyUsd, tu.todayCostUsd);
          const w = mk(tb?.weeklyUsd, tu.trailing7dCostUsd);
          const m = mk(tb?.monthlyUsd, tu.monthCostUsd);
          if (d || w || m) {
            byTool[tk] = { ...(d ? { daily: d } : {}), ...(w ? { weekly: w } : {}), ...(m ? { monthly: m } : {}) };
          }
        }
      }
      return {
        daily: hasGlobalLimits ? mk(config.costBudgetDailyUsd, usage?.todayCostUsd) : null,
        weekly: hasGlobalLimits ? mk(config.costBudgetWeeklyUsd, usage?.trailing7dCostUsd) : null,
        ...(hasGlobalLimits && Number.isFinite(config.costBudgetMonthlyUsd) && config.costBudgetMonthlyUsd > 0
          ? { monthly: mk(config.costBudgetMonthlyUsd, usage?.monthCostUsd) }
          : {}),
        ...(Object.keys(byTool).length > 0 ? { byTool } : {}),
        ...(hasMagpie
          ? {
              magpie: {
                ...magpieUsage,
                daily: mk(config.costBudgetDailyUsd, magpieUsage.todayCostUsd),
                weekly: mk(config.costBudgetWeeklyUsd, magpieUsage.trailing7dCostUsd),
              },
            }
          : {}),
      };
    } catch {
      return null;
    }
  }

  function computeUsageRoi(usageSummary) {
    const fees = config.planFeesUsd || {};
    const feeEntries = Object.entries(fees).filter(
      ([tk, val]) => Number.isFinite(val) && val > 0 && config.tools[tk] !== false
    );
    if (feeEntries.length === 0) return null;
    let totalFee = 0;
    let totalApi = 0;
    const byTool = {};
    for (const [tk, fee] of feeEntries) {
      const apiCost = usageSummary?.cards?.[tk]?.month?.costUsd ?? 0;
      totalFee += fee;
      totalApi += apiCost;
      byTool[tk] = {
        planFeeUsd: Number(fee.toFixed(2)),
        apiCostUsd: Number(apiCost.toFixed(4)),
        multiplier: Number((apiCost / fee).toFixed(2)),
        netSavingsUsd: Number((apiCost - fee).toFixed(4)),
      };
    }
    return {
      total: {
        planFeeUsd: Number(totalFee.toFixed(2)),
        apiCostUsd: Number(totalApi.toFixed(4)),
        multiplier: totalFee > 0 ? Number((totalApi / totalFee).toFixed(2)) : null,
        netSavingsUsd: Number((totalApi - totalFee).toFixed(4)),
      },
      byTool,
    };
  }

  function computeReceiptRoi(receipt) {
    const fees = config.planFeesUsd || {};
    const targetTools =
      receipt.toolFilter && receipt.toolFilter !== 'all'
        ? [receipt.toolFilter]
        : Object.keys(fees).filter((tk) => config.tools[tk] !== false);
    let monthlyFee = 0;
    for (const tk of targetTools) {
      const f = fees[tk];
      if (Number.isFinite(f) && f > 0) monthlyFee += f;
    }
    if (!(monthlyFee > 0)) return null;
    const spanDays = receipt.scope === 'week' ? 7 : receipt.scope === 'month' ? 30 : 1;
    const prorated = receipt.scope !== 'month';
    const planFeeUsd = Number(((monthlyFee * spanDays) / 30).toFixed(4));
    const apiCostUsd = receipt?.totals?.estimatedCostUsd;
    if (typeof apiCostUsd !== 'number' || !Number.isFinite(apiCostUsd) || !(planFeeUsd > 0)) return null;
    return {
      planFeeUsd,
      apiCostUsd: Number(apiCostUsd.toFixed(4)),
      multiplier: Number((apiCostUsd / planFeeUsd).toFixed(2)),
      netSavingsUsd: Number((apiCostUsd - planFeeUsd).toFixed(4)),
      prorated,
    };
  }

  function refreshCachedWindowsTime(windows, nowMs) {
    if (!Array.isArray(windows)) return [];
    return windows.map((w) => {
      if (!w || typeof w !== 'object') return w;
      if (typeof w.resetAtMs === 'number' && Number.isFinite(w.resetAtMs)) {
        if (w.resetAtMs <= nowMs) {
          return { ...w, resetText: '预计已重置 · 切回账号后刷新' };
        }
        return { ...w, resetText: `${formatDurationZh((w.resetAtMs - nowMs) / 1000)}后重置` };
      }
      return w;
    });
  }

  function reconcileAndRecordQuotas(quotas, nowMs = nowFn()) {
    if (!quotas || typeof quotas !== 'object') return quotas;
    const snapEntries = [];
    const nextRaw = { ...quotas };
    let mutatedAccounts = false;
    const profileLabelByKey = new Map();
    for (const p of config.accountProfiles || []) {
      if (p?.label && p?.email) profileLabelByKey.set(`${p.tool}:${p.email.toLowerCase()}`, p.label);
      if (p?.label && p?.id) profileLabelByKey.set(`${p.tool}:${p.id}`, p.label);
    }

    for (const toolKey of ['codex', 'claude', 'antigravity', 'cursor', 'devin', 'codebuddy']) {
      if (config.tools[toolKey] === false) continue;
      const toolSnap = quotas[toolKey];
      if (!toolSnap) continue;
      const liveAccounts = Array.isArray(toolSnap.accounts) && toolSnap.accounts.length > 0
        ? toolSnap.accounts
        : toolSnap.accountEmail || (toolSnap.quotaWindows && toolSnap.quotaWindows.length > 0)
          ? [
              {
                id: toolSnap.accountEmail ? toolSnap.accountEmail.toLowerCase() : 'default',
                accountEmail: toolSnap.accountEmail || null,
                planTitle: toolSnap.planTitle || null,
                quotaWindows: toolSnap.quotaWindows || [],
                resetCreditsText: toolSnap.resetCreditsText || null,
                quotaHint: toolSnap.quotaHint || null,
                isActive: true,
                stale: Boolean(toolSnap.stale),
                fetchedAtMs: nowMs,
                source: 'live',
              },
            ]
          : [];

      const liveKeys = new Set();
      for (const acc of liveAccounts) {
        const accKey = (acc.accountEmail || acc.id || 'default').toLowerCase();
        liveKeys.add(accKey);
        const customLabel = acc.label || profileLabelByKey.get(`${toolKey}:${accKey}`) || undefined;
        const payload = { ...acc, ...(customLabel ? { label: customLabel } : {}) };
        if (acc.accountEmail || (acc.quotaWindows && acc.quotaWindows.length > 0)) {
          try {
            store.upsertAccountQuota(toolKey, accKey, payload, nowMs);
          } catch {}
        }
        if (!acc.stale) {
          for (const w of acc.quotaWindows || []) {
            snapEntries.push({
              tool: toolKey,
              accountKey: accKey,
              windowId: w.id,
              windowTitle: w.title,
              windowKind: w.windowKind || null,
              remainingPct: w.remainingPct,
              pacePct: w.pacePct ?? null,
              windowSeconds: w.windowSeconds ?? null,
              resetAtMs: w.resetAtMs ?? null,
            });
          }
        }
      }

      try {
        const cachedRows = store.listAccountQuotas(toolKey);
        if (cachedRows.length > 0) {
          const merged = liveAccounts.map((acc) => {
            const k = (acc.accountEmail || acc.id || 'default').toLowerCase();
            const row = cachedRows.find((r) => r.accountKey === k);
            const label = acc.label || row?.label || profileLabelByKey.get(`${toolKey}:${k}`) || null;
            return label ? { ...acc, label } : acc;
          });
          for (const row of cachedRows) {
            if (liveKeys.has(row.accountKey) || !row.snapshot) continue;
            merged.push({
              ...row.snapshot,
              id: row.accountKey,
              label: row.label || row.snapshot.label || profileLabelByKey.get(`${toolKey}:${row.accountKey}`) || null,
              accountEmail: row.accountEmail || row.snapshot.accountEmail || null,
              planTitle: row.planTitle || row.snapshot.planTitle || null,
              quotaWindows: refreshCachedWindowsTime(row.snapshot.quotaWindows, nowMs),
              isActive: false,
              stale: true,
              fetchedAtMs: row.lastSeenAtMs,
              source: 'cached',
            });
            mutatedAccounts = true;
          }
          if (merged.length > 1 || (liveAccounts.length === 0 && merged.length > 0)) {
            const primary = merged[0];
            nextRaw[toolKey] = {
              ...toolSnap,
              ...(liveAccounts.length === 0 && primary
                ? {
                    accountEmail: primary.accountEmail,
                    planTitle: primary.planTitle,
                    quotaWindows: primary.quotaWindows,
                    resetCreditsText: primary.resetCreditsText,
                    stale: true,
                  }
                : {}),
              accounts: merged,
            };
            mutatedAccounts = true;
          }
        }
      } catch {}
    }

    if (snapEntries.length > 0) {
      try {
        store.recordQuotaSnapshots(snapEntries, nowMs);
      } catch {}
    }

    const resultQuotas = mutatedAccounts ? assembleAllQuotas(nextRaw, config.tools) : quotas;
    try {
      const budgets = computeCostBudgets(nowMs);
      alertDispatcher.evaluate({
        quotas: resultQuotas,
        costBudgets: budgets,
        alertConfig: config.alerts,
        webhookUrl: config.webhookUrl,
        webhookSecret: config.webhookSecret,
        masterEnabled: config.enabled !== false,
        enabledTools: config.tools,
        nowMs,
      });
    } catch {}
    return resultQuotas;
  }
  if (pricingFeed === true) {
    initPricingFeed({
      stateDir: hookStateDir || defaultStateDir(),
      onUpdated: () => {
        try {
          store.invalidateReadCaches?.();
          if (sseClients.size > 0) {
            broadcast('state', { ...store.getState(20, config.tools), config: currentPublicConfig() });
          }
        } catch {}
      },
    });
  }
  /** @type {Map<http.ServerResponse, NodeJS.Timeout>} */
  const sseClients = new Map();
  const MAX_SSE_CLIENTS = 64;
  const MAX_SSE_BACKPRESSURE_BYTES = 2 * 1024 * 1024;
  const fingerprintRunsInFlight = new Set();
  const MAX_CONCURRENT_FINGERPRINT_RUNS = 2;

  function removeSseClient(res) {
    const timer = sseClients.get(res);
    if (timer) clearInterval(timer);
    sseClients.delete(res);
  }

  function quotaOptions(extra = {}) {
    return {
      stateDir: hookStateDir,
      cursorCookie: config.cursorCookie,
      claudeCookie: config.claudeCookie,
      claudeProxyUrl: config.claudeProxyUrl,
      claudeQuotaEnabled: config.claudeQuotaEnabled === true,
      claudeSafeStoragePasswords: claudeLocalCreds.passwords,
      claudeCliCredentials: claudeLocalCreds.cliCredentials,
      enabledTools: config.tools,
      accountProfiles: config.accountProfiles || [],
      ttlMs:
        Number.isFinite(config.quotaRefreshSecs) && config.quotaRefreshSecs >= 5
          ? Math.round(config.quotaRefreshSecs * 1000)
          : null,
      ...extra,
    };
  }

  function isToolEnabled(tool) {
    if (!config.enabled) return false;
    if (!tool) return true;
    return config.tools[tool] !== false;
  }

  function isInlineEnabled(tool) {
    if (!config.enabled || config.inlineEnabled === false) return false;
    if (!tool) return true;
    return config.tools[tool] !== false && config.inlineTools[tool] !== false;
  }

  function syncClaudePluginForConfig(enabled) {
    if (!enableClaudePluginSync) return null;
    const opts = {
      homeDir: claudePluginHomeDir,
      ...(claudePluginRoot ? { root: claudePluginRoot } : {}),
      log: () => {},
    };
    try {
      return enabled ? installClaudePlugin(opts) : uninstallClaudePlugin(opts);
    } catch {
      return null;
    }
  }

  function getClaudePluginSummary() {
    try {
      const targets = inspectClaudePlugin({
        homeDir: claudePluginHomeDir,
        ...(claudePluginRoot ? { root: claudePluginRoot } : {}),
      });
      const existing = targets.filter((t) => t.configRootExists);
      const installed = existing.filter((t) => t.installed);
      const managed = existing.filter((t) => t.installed && t.managed);
      const foreign = existing.filter((t) => t.installed && !t.managed);
      return {
        enabled: isInlineEnabled('claude'),
        sourceAvailable: targets.some((t) => t.sourceAvailable),
        targetCount: existing.length,
        installedCount: installed.length,
        managedCount: managed.length,
        foreignCount: foreign.length,
        targets: targets.map((t) => ({
          key: t.key,
          name: t.name,
          configRootExists: t.configRootExists,
          installed: t.installed,
          managed: t.managed,
          packageVersion: t.packageVersion,
        })),
      };
    } catch {
      return null;
    }
  }

  function persistConfig() {
    if (!configPath) return;
    const canKc = Boolean(config.useKeychain !== false && keychainStore.isAvailable());
    let nextPlaintext = false;
    let nextKeychain = false;
    const persistSecretField = (val, kcAccount) => {
      const clean = typeof val === 'string' && val.trim() ? val.trim() : null;
      if (canKc) {
        if (!clean) {
          keychainStore.delete(kcAccount);
          return null;
        }
        const stored = keychainStore.set(kcAccount, clean);
        if (stored) {
          nextKeychain = true;
          return KEYCHAIN_REF;
        }
        nextPlaintext = true;
        return clean;
      }
      if (keychainStore.isAvailable()) {
        keychainStore.delete(kcAccount);
      }
      if (clean) nextPlaintext = true;
      return clean;
    };

    const diskConfig = {
      ...config,
      cursorCookie: persistSecretField(config.cursorCookie, 'config:cursorCookie'),
      claudeCookie: persistSecretField(config.claudeCookie, 'config:claudeCookie'),
      webhookUrl: persistSecretField(config.webhookUrl, 'config:webhookUrl'),
      webhookSecret: persistSecretField(config.webhookSecret, 'config:webhookSecret'),
      accountProfiles: (config.accountProfiles || []).map((p) => ({
        ...p,
        cookie: persistSecretField(p.cookie, `profile:${p.id}:secret`),
      })),
      fingerprintEndpoints: (config.fingerprintEndpoints || []).map((ep) => ({
        ...ep,
        apiKey: persistSecretField(ep.apiKey, `fingerprint:${ep.id}:apiKey`) || '',
      })),
    };

    mkdirSync(dirname(configPath), { recursive: true });
    const tmpPath = `${configPath}.tmp-${process.pid}-${Date.now()}-${randomUUID().slice(0, 8)}`;
    try {
      writeFileSync(tmpPath, `${JSON.stringify(diskConfig, null, 2)}\n`, { mode: 0o600 });
      chmodSync(tmpPath, 0o600);
      renameSync(tmpPath, configPath);
      configHasPlaintextSecrets = nextPlaintext;
      configHasKeychainSecrets = nextKeychain;
    } catch (err) {
      try {
        unlinkSync(tmpPath);
      } catch {}
      throw err;
    }
  }

  if (loadedCfg.migrated) {
    try {
      persistConfig();
    } catch {
      configHasPlaintextSecrets = true;
    }
  }

  function broadcast(event, data) {
    if (sseClients.size === 0) return;
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of Array.from(sseClients.keys())) {
      if (res.destroyed || res.writableEnded || res.writableLength > MAX_SSE_BACKPRESSURE_BYTES) {
        removeSseClient(res);
        try {
          res.destroy();
        } catch {}
        continue;
      }
      try {
        res.write(payload);
      } catch {
        removeSseClient(res);
        try {
          res.destroy();
        } catch {}
      }
    }
  }

  let cdpInjector = null;

  function onTurnsChanged(records) {
    if (!records || records.length === 0) return;
    if (pricingFeed === true && records.some((r) => r.estimatedCostUsd == null && r.model && r.model !== 'unknown')) {
      triggerFeedRefreshForUnpriced({ stateDir: hookStateDir || defaultStateDir() });
    }
    if (sseClients.size > 0) {
      const state = { ...store.getState(20, config.tools), config: currentPublicConfig() };
      broadcast('state', state);
      if (records.length <= 15) {
        for (const r of records) {
          broadcast('turn', r);
        }
      }
    }
    if (cdpInjector) {
      const liveRecords = records.filter((r) => r.host !== 'cursor-cloud');
      const changedTools = [...new Set(liveRecords.map((r) => r.tool))].filter((t) => isInlineEnabled(t));
      if (changedTools.length > 0) {
        cdpInjector.pushAll({ force: true, tools: changedTools }).catch(() => {});
      }
    }
  }

  let cursorSyncInflight = null;
  let lastCursorSyncAtMs = 0;

  function triggerCursorHistorySync({ force = false } = {}) {
    if (!enableQuotaProbe || !isToolEnabled('cursor')) return null;
    if (cursorSyncInflight) return cursorSyncInflight;
    const now = nowFn();
    const backfilled = store.getMeta?.('cursor_history_backfilled_v1') === '1';
    if (!force && backfilled && now - lastCursorSyncAtMs < 60_000) {
      return null;
    }
    lastCursorSyncAtMs = now;
    cursorSyncInflight = syncCursorHistoryEvents(store, {
      cursorCookie: config.cursorCookie,
      onBatch: (records) => onTurnsChanged(records),
    })
      .catch(() => ({ synced: 0, completed: false }))
      .finally(() => {
        cursorSyncInflight = null;
      });
    return cursorSyncInflight;
  }

  function drainCursorSpoolIfEnabled() {
    if (!isToolEnabled('cursor')) return [];
    return drainCursorSpool(store, hookStateDir);
  }

  const codexAdapter = new CodexAdapter({
    store,
    onTurns: onTurnsChanged,
    isEnabled: () => isToolEnabled('codex'),
  });
  const antigravityAdapter = new AntigravityAdapter({
    store,
    onTurns: onTurnsChanged,
    ...(geminiRoot !== undefined ? { geminiRoot } : {}),
    enableRpc: enableAntigravityRpc,
    isEnabled: () => isToolEnabled('antigravity'),
  });

  let sessionTitlesCache = { atMs: 0, map: null };
  function getSessionTitles(forceRefresh = false) {
    const now = nowFn();
    if (sessionTitlesCache.map) {
      const ageMs = now - sessionTitlesCache.atMs;
      if (!forceRefresh && ageMs < 15_000) {
        return sessionTitlesCache.map;
      }
      if (forceRefresh && ageMs <= 3_000) {
        return sessionTitlesCache.map;
      }
    }
    const map = loadSessionTitles(antigravityAdapter.geminiRoot);
    for (const [sid, entry] of loadDevinSessionTitles(devinAdapter.devinRoot)) {
      if (!map.has(sid)) map.set(sid, entry);
    }
    sessionTitlesCache = { atMs: now, map };
    return map;
  }
  const codeBuddyAdapter = new CodeBuddyAdapter({
    store,
    onTurns: onTurnsChanged,
    isEnabled: () => isToolEnabled('codebuddy'),
  });
  // Explicit claudeRoot is used by tests with isolated fixtures; don't pull in the real Magpie
  // directory in that case unless a magpieRoot was supplied too.
  const magpieProjectsDir =
    magpieRoot !== undefined
      ? join(magpieRoot, 'projects')
      : claudeRoot === undefined
        ? join(homedir(), '.claude-magpie-desktop', 'projects')
        : null;
  const claudeCodeAdapter = new ClaudeCodeAdapter({
    store,
    onTurns: onTurnsChanged,
    ...(claudeRoot !== undefined ? { claudeRoot } : {}),
    additionalRoots: magpieProjectsDir
      ? [{ projectsDir: magpieProjectsDir, host: 'claude-magpie', tool: 'claude' }]
      : [],
    isEnabled: () => isToolEnabled('claude'),
  });
  const devinAdapter = new DevinAdapter({
    store,
    onTurns: onTurnsChanged,
    ...(devinRoot !== undefined ? { devinRoot } : {}),
    isEnabled: () => isToolEnabled('devin'),
  });
  const opencodeAdapter = new OpenCodeAdapter({
    store,
    onTurns: onTurnsChanged,
    ...(opencodeRoot !== undefined ? { opencodeRoot } : {}),
    isEnabled: () => isToolEnabled('opencode'),
  });
  const geminiCliAdapter = new GeminiCliAdapter({
    store,
    onTurns: onTurnsChanged,
    ...(geminiRoot !== undefined ? { geminiRoot } : {}),
    isEnabled: () => isToolEnabled('gemini-cli'),
  });
  const clineAdapter = new ClineAdapter({
    store,
    onTurns: onTurnsChanged,
    ...(clineRoots !== undefined ? { storageRoots: clineRoots } : {}),
    isEnabled: () => isToolEnabled('cline'),
  });

  const adapterScanHealth = new Map();
  function instrumentAdapterScan(tool, adapter) {
    if (!adapter || typeof adapter.scan !== 'function') return;
    const originalScan = adapter.scan.bind(adapter);
    adapterScanHealth.set(tool, {
      tool,
      scanCount: 0,
      errorCount: 0,
      running: false,
      lastScanAtMs: null,
      lastSuccessAtMs: null,
      lastDurationMs: null,
      lastChangedCount: null,
      lastFilesDiscovered: null,
      lastFilesConsidered: null,
      lastFilesSkipped: null,
      lastFilesParsed: null,
      lastFilesFailed: null,
      lastTurnsParsed: null,
      lastErrorFiles: null,
      lastError: null,
    });
    adapter.scan = function instrumentedScan(...args) {
      const health = adapterScanHealth.get(tool);
      const scanStatsBefore = adapter.lastScanStats;
      const startedAtMs = Date.now();
      health.scanCount += 1;
      health.running = true;
      health.lastScanAtMs = startedAtMs;
      const finish = (result, error) => {
        health.running = false;
        health.lastDurationMs = Date.now() - startedAtMs;
        if (error) {
          health.errorCount += 1;
          health.lastError = String(error?.message || error || 'scan failed').slice(0, 240);
        } else {
          health.lastSuccessAtMs = Date.now();
          health.lastChangedCount = Array.isArray(result) ? result.length : null;
          const scanStats = adapter.lastScanStats;
          if (scanStats && scanStats !== scanStatsBefore && typeof scanStats === 'object') {
            health.lastFilesDiscovered = Number.isFinite(scanStats.filesDiscovered) ? scanStats.filesDiscovered : null;
            health.lastFilesConsidered = Number.isFinite(scanStats.filesConsidered) ? scanStats.filesConsidered : null;
            health.lastFilesSkipped = Number.isFinite(scanStats.filesSkipped) ? scanStats.filesSkipped : null;
            health.lastFilesParsed = Number.isFinite(scanStats.filesParsed) ? scanStats.filesParsed : null;
            health.lastFilesFailed = Number.isFinite(scanStats.filesFailed) ? scanStats.filesFailed : null;
            health.lastTurnsParsed = Number.isFinite(scanStats.turnsParsed) ? scanStats.turnsParsed : null;
            health.lastErrorFiles = Array.isArray(scanStats.errorFiles) ? scanStats.errorFiles.slice(0, 3) : [];
          }
          health.lastError = null;
        }
      };
      let result;
      try {
        result = originalScan(...args);
      } catch (err) {
        finish(null, err);
        throw err;
      }
      if (result && typeof result.then === 'function') {
        return result.then(
          (value) => {
            finish(value, null);
            return value;
          },
          (err) => {
            finish(null, err);
            throw err;
          }
        );
      }
      finish(result, null);
      return result;
    };
  }
  instrumentAdapterScan('codex', codexAdapter);
  instrumentAdapterScan('claude', claudeCodeAdapter);
  instrumentAdapterScan('antigravity', antigravityAdapter);
  instrumentAdapterScan('codebuddy', codeBuddyAdapter);
  instrumentAdapterScan('devin', devinAdapter);
  instrumentAdapterScan('opencode', opencodeAdapter);
  instrumentAdapterScan('gemini-cli', geminiCliAdapter);
  instrumentAdapterScan('cline', clineAdapter);

  function getAdapterScanHealth() {
    return Object.fromEntries(
      Array.from(adapterScanHealth.values()).map((entry) => [entry.tool, { ...entry }])
    );
  }

  if (enableCdp) {
    cdpInjector = new CdpInlineInjector({
      shouldPushTool: (tool) => isInlineEnabled(tool),
      getTurnsByUid: (uids) => store.getTurnsByUid(uids),
      getTurnsForSession: (tool, sessionId) => store.getRecentTurns(-1, tool, { sessionId, excludeHosts: ['antigravity-subagent'] }),
      getTurnsForTool: (tool) => {
        if (tool === 'antigravity') {
          return store.getRecentTurns(60, tool, { excludeHosts: ['antigravity-subagent'] });
        }
        if (tool === 'cursor') {
          return store.getRecentTurns(60, tool, { excludeHosts: ['cursor-cloud'] });
        }
        return store.getRecentTurns(60, tool);
      },
    });
  }

  let appSnapshotCache = { atMs: 0, apps: null, inflight: null, seq: 0 };
  async function getCachedAppsStatus(forceRefresh = false) {
    const now = Date.now();
    if (!forceRefresh && appSnapshotCache.apps && now - appSnapshotCache.atMs < 5000) {
      return appSnapshotCache.apps;
    }
    if (!forceRefresh && appSnapshotCache.inflight) {
      return appSnapshotCache.inflight;
    }
    const seq = ++appSnapshotCache.seq;
    let p;
    p = inspectAppsStatusAsync({ allowMdfind: false })
      .then((apps) => {
        if (seq >= appSnapshotCache.seq) {
          appSnapshotCache.apps = apps;
          appSnapshotCache.atMs = Date.now();
        }
        return apps;
      })
      .finally(() => {
        if (appSnapshotCache.inflight === p) {
          appSnapshotCache.inflight = null;
        }
      });
    appSnapshotCache.inflight = p;
    return p;
  }

  const server = http.createServer((req, res) => {
    const localCheck = validateLocalRequest(req);
    if (!localCheck.ok) {
      res.writeHead(localCheck.status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: localCheck.error }));
      return;
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'options forbidden' }));
      return;
    }

    let url;
    try {
      url = new URL(req.url || '/', `http://127.0.0.1:${port}`);
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'invalid url' }));
      return;
    }
    try {
    const isOpenHealthRoute = req.method === 'GET' && url.pathname === '/health';
    const isIngestRoute =
      req.method === 'POST' && (url.pathname === '/v1/ingest' || url.pathname === '/v1/ingest/cursor-hook');
    if (requireAuthToken && !isOpenHealthRoute) {
      const authed =
        verifyDaemonToken(req, effectiveToken) ||
        (isIngestRoute && verifyDaemonToken(req, effectiveIngestToken));
      if (!authed) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
        return;
      }
    }

    if (req.method === 'GET' && url.pathname === '/health') {
      const meta = getPackageMeta();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      const adapterCaches = Object.fromEntries(
        [
          ['codex', codexAdapter],
          ['claude', claudeCodeAdapter],
          ['antigravity', antigravityAdapter],
          ['codebuddy', codeBuddyAdapter],
          ['devin', devinAdapter],
          ['opencode', opencodeAdapter],
          ['gemini-cli', geminiCliAdapter],
          ['cline', clineAdapter],
        ].map(([key, adapter]) => [
          key,
          {
            fileMtimes: adapter?.fileMtimes?.size ?? null,
            fileParsers: adapter?.fileParsers?.size ?? null,
            watchers: adapter?.watchers?.length ?? null,
          },
        ])
      );
      const eventLoopDelayMs = {
        mean: Math.round((eldMonitor.mean / 1e6) * 100) / 100,
        p99: Math.round((eldMonitor.percentile(99) / 1e6) * 100) / 100,
        max: Math.round((eldMonitor.max / 1e6) * 100) / 100,
      };
      eldMonitor.reset();
      res.end(JSON.stringify({
        ok: true,
        pid: process.pid,
        port,
        version: meta.version,
        root: meta.root,
        adapters: getAdapterScanHealth(),
        adapterCaches,
        cdp: cdpInjector ? cdpInjector.getStats() : null,
        sqlite: typeof store.getSqlitePerformanceStats === 'function' ? store.getSqlitePerformanceStats() : null,
        process: {
          memory: process.memoryUsage(),
          uptimeSec: Math.round(process.uptime()),
          eventLoopDelayMs,
        },
      }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/v1/state') {
      const parsedLimit = Math.trunc(Number(url.searchParams.get('limit')));
      const limit = Number.isFinite(parsedLimit) && parsedLimit >= 1 ? Math.min(100, parsedLimit) : 20;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ...store.getState(limit, config.tools), config: currentPublicConfig() }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/v1/apps') {
      const forceRefresh = url.searchParams.get('refresh') === '1';
      const meta = getPackageMeta();
      const listeningPort = server.address()?.port || port;
      Promise.all([
        getCachedAppsStatus(forceRefresh),
        enableExternalProviders
          ? externalProviders.listMetadata({ enabledTools: config.tools }).catch(() => [])
          : Promise.resolve([]),
      ])
        .then(async ([baseApps, extList]) => {
          const state = { ...store.getState(30, config.tools), config: currentPublicConfig() };
          const apps = Object.fromEntries(await Promise.all(Object.entries(baseApps).map(async ([k, entry]) => {
            const inlinePages = cdpInjector && entry.cdpPort && isInlineEnabled(k)
              ? await cdpInjector.getMountReports(k) : undefined;
            const claudePlugin = k === 'claude' ? getClaudePluginSummary() : undefined;
            return [k, {
              ...entry,
              inlinePages,
              ...(claudePlugin ? { claudePlugin } : {}),
              latestTurn: state.byTool?.[k] || null,
            }];
          })));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              version: meta.version,
              port: listeningPort,
              online: true,
              config: state.config,
              apps,
              externalProviders: extList,
              providersDir: externalProviders.providersDir,
              incidents: statusMonitor.getCached(),
              state,
            })
          );
        })
        .catch(() => {
          if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'failed to inspect apps' }));
          }
        });
      return;
    }

    if (req.method === 'DELETE' && url.pathname === '/v1/providers/auth') {
      const key = url.searchParams.get('key') || '';
      if (!isExternalProviderKey(key)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'invalid key' }));
        return;
      }
      const cleared = externalProviders.clearCredentials(key);
      (enableExternalProviders
        ? externalProviders.fetchAll({ nowMs: Date.now(), enabledTools: config.tools, onlyKey: key })
        : Promise.resolve({ providers: [] })
      )
        .catch(() => ({ providers: [] }))
        .then((out) => {
          broadcast('state', { ...store.getState(20, config.tools), config: currentPublicConfig() });
          if (!res.headersSent) {
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: true, cleared, providers: out.providers || [] }));
          }
        });
      return;
    }

    if (req.method === 'DELETE' && url.pathname === '/v1/providers') {
      const fileName = url.searchParams.get('fileName') || null;
      const key = url.searchParams.get('key') || null;
      if (!fileName && !key) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'missing fileName or key' }));
        return;
      }
      externalProviders
        .removePlugin({ fileName, key })
        .then(async (rmRes) => {
          if (rmRes.key && Object.prototype.hasOwnProperty.call(config.tools, rmRes.key)) {
            delete config.tools[rmRes.key];
            persistConfig();
            broadcast('state', { ...store.getState(20, config.tools), config: currentPublicConfig() });
          }
          const providers = enableExternalProviders
            ? await externalProviders.listMetadata({ enabledTools: config.tools }).catch(() => [])
            : [];
          if (!res.headersSent) {
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(
              JSON.stringify({
                ok: true,
                deleted: rmRes.deleted,
                fileName: rmRes.fileName,
                key: rmRes.key,
                providersDir: externalProviders.providersDir,
                providers,
              })
            );
          }
        })
        .catch((err) => {
          if (!res.headersSent) {
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: err?.message || '移除插件失败' }));
          }
        });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/v1/providers') {
      const forceRefresh = url.searchParams.get('refresh') === '1';
      const run = enableExternalProviders
        ? forceRefresh
          ? externalProviders
              .fetchAll({ nowMs: Date.now(), forceRefresh: true, enabledTools: config.tools })
              .then((out) => ({ providersDir: out.providersDir, providers: out.providers, cards: out.cards }))
          : externalProviders
              .listMetadata({ enabledTools: config.tools })
              .then((providers) => ({ providersDir: externalProviders.providersDir, providers }))
        : Promise.resolve({ providersDir: externalProviders.providersDir, providers: [] });
      run
        .then((payload) => {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(payload));
        })
        .catch(() => {
          if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'failed to inspect providers' }));
          }
        });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/v1/config') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(currentPublicConfig()));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/v1/pricing') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          ...currentPricingMeta(),
          customPricingPath: store.customPricingPath || null,
          customPricingExists: Boolean(store.customPricingPath && existsSync(store.customPricingPath)),
          unpricedModels: store.getUnpricedModels({ limit: 30 }),
        })
      );
      return;
    }

    if (req.method === 'GET' && url.pathname === '/v1/incidents') {
      const force = url.searchParams.get('refresh') === '1';
      if (force && enableStatusProbe) {
        statusMonitor
          .refresh({ force: true, enabledTools: config.tools, claudeProxyUrl: config.claudeProxyUrl, nowMs: nowFn() })
          .then((incidents) => {
            if (!res.headersSent) {
              res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ incidents }));
            }
          })
          .catch(() => {
            if (!res.headersSent) {
              res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ incidents: statusMonitor.getCached() }));
            }
          });
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ incidents: statusMonitor.getCached() }));
      }
      return;
    }

    if (req.method === 'GET' && url.pathname === '/v1/claude/statusline') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(inspectClaudeStatusline({ homeDir: claudePluginHomeDir })));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/v1/remote/ssh-info') {
      const host = url.searchParams.get('host') || '<remote-host>';
      const tool = url.searchParams.get('tool') || 'all';
      const listeningPort = server.address()?.port || port;
      try {
        const info = buildRemoteToolSetup({ host, tool, port: listeningPort, token: effectiveIngestToken });
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, ...info }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: err?.message || 'invalid host parameter' }));
      }
      return;
    }

    if (req.method === 'GET' && url.pathname === '/v1/providers/templates') {
      const templatesDir = join(resolvePackageRoot(), 'examples', 'providers');
      const loadTemplates = async () => {
        if (!existsSync(templatesDir)) return [];
        const files = readdirSync(templatesDir)
          .filter((fn) => VALID_TEMPLATE_FILENAME_RE.test(fn))
          .sort();
        const items = [];
        for (const fn of files) {
          try {
            const mod = await import(`${pathToFileURL(join(templatesDir, fn)).href}`);
            const def = mod?.default || mod;
            items.push({
              fileName: fn,
              id: def?.id || fn.replace(/\.mjs$/, ''),
              name: def?.name || fn,
              shortName: def?.shortName || def?.name || fn,
              description: def?.description || '',
              icon: def?.icon || 'puzzlepiece.extension',
              accentColor: def?.accentColor || '#6B7280',
              authType: def?.auth?.type || 'token',
              authHint: def?.auth?.hint || '',
            });
          } catch {}
        }
        return items;
      };
      loadTemplates()
        .then((templates) => {
          if (!res.headersSent) {
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: true, templates }));
          }
        })
        .catch(() => {
          if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: 'failed to load templates' }));
          }
        });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/v1/turns') {
      const parsedLimit = Math.trunc(Number(url.searchParams.get('limit')));
      const limit = Number.isFinite(parsedLimit) && parsedLimit >= 1 ? Math.min(200, parsedLimit) : 30;
      const tool = normalizeToolParam(url.searchParams.get('tool'));
      const account = url.searchParams.get('account') || null;
      const rawExcludeCloud = (url.searchParams.get('excludeCloud') || '').trim().toLowerCase();
      const excludeCloud = rawExcludeCloud === '1' || rawExcludeCloud === 'true';
      const rawIncAuto = (url.searchParams.get('includeAutomation') || '').trim().toLowerCase();
      const includeAutomation = rawIncAuto === '1' || rawIncAuto === 'true';
      const turns = store.getRecentTurns(
        limit,
        tool,
        {
          ...(excludeCloud ? { excludeHosts: ['cursor-cloud'] } : {}),
          ...(account ? { account } : {}),
          includeAutomation,
        }
      );
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ turns }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/v1/turns/search') {
      const parseMs = (raw) => {
        if (!raw) return null;
        const asNum = Number(raw);
        if (Number.isFinite(asNum) && asNum > 0) return asNum;
        const parsed = Date.parse(raw);
        return Number.isFinite(parsed) ? parsed : null;
      };
      const parsedLimit = Math.trunc(Number(url.searchParams.get('limit')));
      const result = store.searchTurns({
        q: url.searchParams.get('q'),
        tool: normalizeToolParam(url.searchParams.get('tool')),
        model: url.searchParams.get('model'),
        workspace: url.searchParams.get('workspace'),
        account: url.searchParams.get('account') || null,
        fromMs: parseMs(url.searchParams.get('from')),
        toMs: parseMs(url.searchParams.get('to')),
        limit: Number.isFinite(parsedLimit) && parsedLimit >= 1 ? Math.min(200, parsedLimit) : 50,
        cursor: url.searchParams.get('cursor'),
        includeAutomation: ['1', 'true'].includes(
          (url.searchParams.get('includeAutomation') || '').trim().toLowerCase()
        ),
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/v1/sessions') {
      const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 10));
      const tool = normalizeToolParam(url.searchParams.get('tool'));
      const forceRefresh = url.searchParams.get('refresh') === '1';
      const sessionTitles = getSessionTitles(forceRefresh);
      const sessions = store.getRecentSessions({
        tool,
        limit,
        nowMs: nowFn(),
        sessionTitles,
        enabledTools: tool ? null : config.tools,
      });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ sessions }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/v1/quota/history') {
      const tool = normalizeToolParam(url.searchParams.get('tool'));
      if (!tool) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'missing tool' }));
        return;
      }
      const accountKey = url.searchParams.get('account') || null;
      const windowId = url.searchParams.get('windowId') || null;
      const hours = Number(url.searchParams.get('hours')) || 168;
      const data = store.getQuotaHistory({ tool, accountKey, windowId, hours, nowMs: nowFn() });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(data));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/v1/sessions/turns') {
      const tool = normalizeToolParam(url.searchParams.get('tool'));
      const sessionId = url.searchParams.get('sessionId') || '';
      if (!tool || !sessionId) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'missing tool or sessionId' }));
        return;
      }
      const limit = Number(url.searchParams.get('limit')) || 200;
      const data = store.getSessionTurns({ tool, sessionId, limit });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(data));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/v1/analytics') {
      const rawDays = url.searchParams.get('days');
      const days = rawDays === 'all' || rawDays === '0' ? 0 : Number(rawDays) || 7;
      const tool = normalizeToolParam(url.searchParams.get('tool'));
      const data = store.getAnalytics({ days, tool, nowMs: nowFn() });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(data));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/v1/export') {
      const format = (url.searchParams.get('format') || 'csv').toLowerCase() === 'json' ? 'json' : 'csv';
      const rawGran = (url.searchParams.get('granularity') || 'daily').toLowerCase();
      const granularity = rawGran === 'turns' || rawGran === 'sessions' ? rawGran : 'daily';
      const rawDays = url.searchParams.get('days');
      const days = rawDays === 'all' || rawDays === '0' ? 0 : Number(rawDays) || 30;
      const tool = normalizeToolParam(url.searchParams.get('tool'));
      const limit = Number(url.searchParams.get('limit')) || 10000;
      const rows = store.getExportRows({ granularity, days, tool, limit, nowMs: nowFn() });
      if (format === 'json') {
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Disposition': `attachment; filename="ai-turn-meter-${granularity}.json"`,
        });
        res.end(JSON.stringify({ granularity, days, tool: tool || 'all', rows }, null, 2));
        return;
      }
      const csvEscape = (v) => {
        if (v === null || v === undefined) return '';
        const s = String(v);
        if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
        return s;
      };
      const cols = rows.length > 0 ? Object.keys(rows[0]) : ['empty'];
      const csvLines = [cols.join(',')];
      for (const r of rows) {
        csvLines.push(cols.map((c) => csvEscape(r[c])).join(','));
      }
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="ai-turn-meter-${granularity}.csv"`,
      });
      res.end(csvLines.join('\n'));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/v1/accounts') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          profiles: currentPublicConfig().accountProfiles,
          cached: store.listAccountQuotas(),
        })
      );
      return;
    }

    if (req.method === 'DELETE' && url.pathname === '/v1/accounts') {
      const id = url.searchParams.get('id') || '';
      const tool = normalizeToolParam(url.searchParams.get('tool'));
      const accountKey = url.searchParams.get('accountKey') || '';
      let deleted = false;
      if (id) {
        const prevLen = (config.accountProfiles || []).length;
        config.accountProfiles = (config.accountProfiles || []).filter((p) => p.id !== id);
        if (config.accountProfiles.length < prevLen) {
          deleted = true;
          if (keychainStore.isAvailable()) keychainStore.delete(`profile:${id}:secret`);
          persistConfig();
        }
      }
      if (tool && accountKey) {
        if (store.deleteAccountQuota(tool, accountKey)) deleted = true;
      }
      broadcast('state', { ...store.getState(20, config.tools), config: currentPublicConfig() });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, deleted, profiles: currentPublicConfig().accountProfiles, cached: store.listAccountQuotas() }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/v1/usage') {
      const rawDays = url.searchParams.get('days');
      const parsedDays = Number(rawDays);
      const days =
        rawDays === 'all' || rawDays === '0'
          ? 0
          : rawDays && Number.isFinite(parsedDays) && parsedDays > 0
            ? Math.min(36500, Math.max(1, Math.round(parsedDays)))
            : 7;
      const tool = normalizeToolParam(url.searchParams.get('tool'));
      const forceRefresh = url.searchParams.get('refresh') === '1';
      if (forceRefresh) {
        triggerCursorHistorySync({ force: false });
      }
      const sendUsage = async () => {
        const nowMs = nowFn();
        const sessionTitles = getSessionTitles(forceRefresh);
        const quotaBudgetMs = forceRefresh ? 4000 : 2000;
        const withQuotaBudget = (promise) => {
          let timer = null;
          const timeout = new Promise((resolve) => {
            timer = setTimeout(() => resolve({ value: null, timedOut: true }), quotaBudgetMs);
            timer.unref?.();
          });
          return Promise.race([
            promise.then((value) => ({ value, timedOut: false })).catch(() => ({ value: null, timedOut: false })),
            timeout,
          ]).finally(() => clearTimeout(timer));
        };
        const [quotasByTool, externalData] = await Promise.all([
          enableQuotaProbe
            ? withQuotaBudget(getAllQuotas(nowMs, quotaOptions({ forceRefresh })))
            : Promise.resolve(null),
          enableExternalProviders
            ? withQuotaBudget(
                externalProviders.fetchAll({
                  nowMs,
                  forceRefresh,
                  enabledTools: config.tools,
                })
              )
            : Promise.resolve(null),
        ]);
        const rawQuotas = quotasByTool?.value ?? quotasByTool;
        const reconciledQuotas = rawQuotas ? reconcileAndRecordQuotas(rawQuotas, nowMs) : null;
        const usageSummary = store.getUsageSummary({
          days,
          tool,
          nowMs,
          quotasByTool: reconciledQuotas,
          enabledTools: config.tools,
          externalData: externalData?.value ?? externalData,
          sessionTitles,
        });
        const costBudgets = computeCostBudgets(nowMs);
        const roi = computeUsageRoi(usageSummary);
        const usageBody = JSON.stringify({
          ...usageSummary,
          pricing: currentPricingMeta(),
          quotaPartial: Boolean(quotasByTool?.timedOut) || Boolean(externalData?.timedOut),
          quotaFetchedAtMs: nowMs,
          ...(costBudgets ? { costBudgets } : {}),
          ...(roi ? { roi } : {}),
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(usageBody);
      };
      sendUsage().catch(() => {
        if (!res.headersSent) {
          try {
            const fallbackSummary = store.getUsageSummary({
              days,
              tool,
              nowMs: nowFn(),
              enabledTools: config.tools,
              sessionTitles: getSessionTitles(false),
            });
            const fallbackBody = JSON.stringify({ ...fallbackSummary, pricing: currentPricingMeta() });
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(fallbackBody);
          } catch (err) {
            if (!res.headersSent) {
              res.writeHead(500, { 'Content-Type': 'application/json' });
              res.end(
                JSON.stringify({ ok: false, error: err?.message || 'failed to compute usage summary' })
              );
            }
          }
        }
      });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/v1/receipt') {
      try {
        const date = url.searchParams.get('date') || null;
        const scope = url.searchParams.get('scope') || 'day';
        const tool = normalizeToolParam(url.searchParams.get('tool'));
        const groupBy = url.searchParams.get('groupBy') || 'model';
        const format = (url.searchParams.get('format') || 'json').toLowerCase();
        const theme = url.searchParams.get('theme') === 'dark' ? 'dark' : 'paper';
        const currency = url.searchParams.get('currency') || 'both';
        const metric = url.searchParams.get('metric') === 'tokens' ? 'tokens' : 'cost';
        const rateRaw = Number(url.searchParams.get('rate'));
        const usdToCny = Number.isFinite(rateRaw) && rateRaw > 0 ? rateRaw : 7;
        const hideProjects = url.searchParams.get('hideProjects') === '1' || url.searchParams.get('hideProjects') === 'true';
        const punchlineIndex = Number(url.searchParams.get('punchline')) || 0;

        const baseReceipt = store.getReceiptData({
          date,
          scope,
          tool,
          groupBy,
          enabledTools: config.tools,
        });
        const receiptRoi = computeReceiptRoi(baseReceipt);
        const receipt = receiptRoi ? { ...baseReceipt, roi: receiptRoi } : baseReceipt;

        if (format === 'ascii' || format === 'text') {
          res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end(renderReceiptAscii(receipt, { currency, usdToCny, hideProjects, punchlineIndex, metric }));
          return;
        }
        if (format === 'svg') {
          res.writeHead(200, {
            'Content-Type': 'image/svg+xml; charset=utf-8',
            'Content-Security-Policy': 'sandbox',
            'X-Content-Type-Options': 'nosniff',
          });
          res.end(renderReceiptSvg(receipt, { theme, currency, usdToCny, hideProjects, punchlineIndex, metric }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ...receipt, pricing: currentPricingMeta() }));
      } catch (err) {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: err?.message || 'receipt generation failed' }));
        }
      }
      return;
    }

    if (req.method === 'GET' && url.pathname === '/v1/fingerprint/overview') {
      inspectLocalFingerprintTargetsAsync({
        bypassCache: url.searchParams.get('fresh') === '1',
      })
        .then(({ codex: codexRaw, claude: claudeRaw, codebuddy: codebuddyRaw, cursor: cursorRaw }) => {
          const codex = {
            configured: codexRaw.configured,
            authMode: codexRaw.authMode,
            model: codexRaw.model,
            modelProvider: codexRaw.modelProvider,
            baseUrl: codexRaw.baseUrl,
            wireApi: codexRaw.wireApi,
            hasAccessToken: codexRaw.hasAccessToken,
            hasApiKey: codexRaw.hasApiKey,
          };
          const claude = {
            configured: claudeRaw.configured,
            authMode: claudeRaw.authMode,
            model: claudeRaw.model,
            baseUrl: claudeRaw.baseUrl,
            hasApiKey: claudeRaw.hasApiKey,
            cliPath: claudeRaw.cliPath || null,
          };
          const codebuddy = {
            configured: codebuddyRaw.configured,
            authMode: codebuddyRaw.authMode,
            model: codebuddyRaw.model,
            cliPath: codebuddyRaw.cliPath,
          };
          const cursor = {
            configured: cursorRaw.configured,
            authMode: cursorRaw.authMode,
            model: cursorRaw.model,
            cliPath: cursorRaw.cliPath,
          };
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(
            JSON.stringify({
              codex,
              claude,
              codebuddy,
              cursor,
              endpoints: (config.fingerprintEndpoints || []).map(sanitizeEndpoint),
              runs: store.listFingerprintRuns(20),
              incidents: statusMonitor.getCached(),
              engine: {
                name: 'lm.ikale.io',
                url: 'https://lm.ikale.io/',
                roundsPerCheck: 3,
                ...readLmfpdCacheMeta(hookStateDir),
              },
            })
          );
        })
        .catch((err) => {
          if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: err?.message || 'failed to inspect targets' }));
          }
        });
      return;
    }

    if (req.method === 'DELETE' && url.pathname === '/v1/fingerprint/endpoints') {
      const id = url.searchParams.get('id');
      if (!id) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'missing id' }));
        return;
      }
      try {
        const prevLen = (config.fingerprintEndpoints || []).length;
        config.fingerprintEndpoints = (config.fingerprintEndpoints || []).filter((ep) => ep.id !== id);
        if (config.fingerprintEndpoints.length < prevLen && keychainStore.isAvailable()) {
          keychainStore.delete(`fingerprint:${id}:apiKey`);
        }
        persistConfig();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            deleted: config.fingerprintEndpoints.length < prevLen,
            endpoints: config.fingerprintEndpoints.map(sanitizeEndpoint),
          })
        );
      } catch (err) {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: err?.message || 'failed to delete endpoint' }));
        }
      }
      return;
    }

    if (req.method === 'GET' && url.pathname === '/v1/match') {
      const tool = url.searchParams.get('tool') || null;
      const workspacePath = url.searchParams.get('workspace') || null;
      const workspaceHash = url.searchParams.get('workspaceHash') || null;
      if (!isInlineEnabled(tool)) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ turn: null, disabled: true }));
        return;
      }
      const turn = store.getMatchForIde({ tool, workspacePath, workspaceHash });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ turn }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/events') {
      if (sseClients.size >= MAX_SSE_CLIENTS) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'too many sse clients' }));
        return;
      }
      const initialState = JSON.stringify({ ...store.getState(20, config.tools), config: currentPublicConfig() });
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      const cleanup = () => {
        removeSseClient(res);
      };
      const keepAlive = setInterval(() => {
        if (res.destroyed || res.writableEnded) {
          cleanup();
          return;
        }
        try {
          res.write(': keepalive\n\n');
        } catch {
          cleanup();
        }
      }, 15000);
      keepAlive.unref?.();
      sseClients.set(res, keepAlive);
      req.on('close', cleanup);
      res.on('error', cleanup);
      res.write(`event: state\ndata: ${initialState}\n\n`);
      return;
    }

    if (
      req.method === 'POST' &&
      (url.pathname === '/v1/ingest' ||
        url.pathname === '/v1/ingest/cursor-hook' ||
        url.pathname === '/v1/config' ||
        url.pathname === '/v1/cursor/sync-local' ||
        url.pathname === '/v1/claude/sync-local' ||
        url.pathname === '/v1/providers/reload' ||
        url.pathname === '/v1/providers/import' ||
        url.pathname === '/v1/providers/templates/install' ||
        url.pathname === '/v1/providers/auth' ||
        url.pathname === '/v1/providers/auth/resume' ||
        url.pathname === '/v1/fingerprint/endpoints' ||
        url.pathname === '/v1/fingerprint/run' ||
        url.pathname === '/v1/pricing/refresh' ||
        url.pathname === '/v1/pricing/init-custom' ||
        url.pathname === '/v1/claude/statusline' ||
        url.pathname === '/v1/alerts/test' ||
        url.pathname === '/v1/accounts')
    ) {
      let body = '';
      let aborted = false;
      req.setEncoding('utf8');
      req.on('data', (chunk) => {
        if (aborted) return;
        body += chunk;
        if (Buffer.byteLength(body, 'utf8') > 1024 * 1024) {
          aborted = true;
          if (!res.headersSent) {
            res.writeHead(413, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'Payload too large' }));
          }
          req.destroy();
        }
      });
      req.on('end', () => {
        if (aborted) return;
        let payload;
        try {
          payload = body.trim() ? JSON.parse(body) : {};
        } catch {
          if (!res.headersSent) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'invalid json' }));
          }
          return;
        }
        try {
          if (url.pathname === '/v1/fingerprint/endpoints') {
            const baseUrl = typeof payload?.baseUrl === 'string' ? payload.baseUrl.trim() : '';
            const model = typeof payload?.model === 'string' ? payload.model.trim() : '';
            if (!baseUrl || !model) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ ok: false, error: '请填写 Base URL 和模型名称' }));
              return;
            }
            const urlCheck = validateEndpointBaseUrl(baseUrl);
            if (!urlCheck.ok) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ ok: false, error: urlCheck.error }));
              return;
            }
            const id =
              typeof payload?.id === 'string' && payload.id.trim()
                ? payload.id.trim()
                : `ep-${randomUUID().slice(0, 8)}`;
            const existing = (config.fingerprintEndpoints || []).find((e) => e.id === id);
            const rawProto = typeof payload?.protocol === 'string' ? payload.protocol.trim().toLowerCase() : 'openai';
            const allowedProto = FINGERPRINT_PROTOCOLS.has(rawProto) ? rawProto : 'openai';
            const nextEp = {
              id,
              name:
                typeof payload?.name === 'string' && payload.name.trim()
                  ? payload.name.trim()
                  : model,
              protocol: allowedProto,
              baseUrl: urlCheck.url,
              model,
              apiKey:
                typeof payload?.apiKey === 'string' && payload.apiKey.trim()
                  ? payload.apiKey.trim()
                  : existing?.apiKey || '',
              createdAtMs: existing?.createdAtMs || Date.now(),
            };
            config.fingerprintEndpoints = [
              ...(config.fingerprintEndpoints || []).filter((e) => e.id !== id),
              nextEp,
            ];
            persistConfig();
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                ok: true,
                endpoint: sanitizeEndpoint(nextEp),
                endpoints: config.fingerprintEndpoints.map(sanitizeEndpoint),
              })
            );
            return;
          }

          if (url.pathname === '/v1/fingerprint/run') {
            const target = typeof payload?.target === 'string' && payload.target.trim() ? payload.target.trim() : 'codex';
            const modelOverride =
              typeof payload?.model === 'string' && payload.model.trim() ? payload.model.trim() : null;
            const targetKey = `${target}:${modelOverride || ''}`;
            if (fingerprintRunsInFlight.has(targetKey)) {
              res.writeHead(409, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ ok: false, mode: 'lmfpd', error: '该目标正在检测中，请稍候' }));
              return;
            }
            if (fingerprintRunsInFlight.size >= MAX_CONCURRENT_FINGERPRINT_RUNS) {
              res.writeHead(429, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ ok: false, mode: 'lmfpd', error: '已有过多检测任务在运行，请稍候重试' }));
              return;
            }
            fingerprintRunsInFlight.add(targetKey);
            const handleRun = async () => {
              let targetType = 'endpoint';
              let targetName = null;
              let endpointConfig = null;

              if (target === 'codex' || target === 'claude' || target === 'codebuddy' || target === 'cursor') {
                targetType = target;
                endpointConfig = modelOverride ? { model: modelOverride } : undefined;
              } else {
                const savedEp = (config.fingerprintEndpoints || []).find(
                  (e) => e.id === target || e.id === payload?.endpointId
                );
                if (savedEp) {
                  endpointConfig = modelOverride ? { ...savedEp, model: modelOverride } : savedEp;
                  targetName = savedEp.name;
                } else if (payload?.endpoint && typeof payload.endpoint === 'object') {
                  endpointConfig = payload.endpoint;
                  targetName = payload.endpoint.name || payload.endpoint.model || '临时端点';
                } else {
                  return { ok: false, mode: 'lmfpd', error: '未找到指定端点配置' };
                }
              }

              const result = await runLmfpdCheck({
                targetType,
                targetName,
                endpointConfig,
                stateDir: hookStateDir,
                detectorOverride: lmfpdDetector,
              });
              const saved = store.saveFingerprintRun(result);
              return {
                ok: result.ok,
                mode: 'lmfpd',
                run: saved,
                ...(result.ok ? {} : { error: result.summary }),
              };
            };

            handleRun()
              .then((out) => {
                if (!res.headersSent) {
                  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
                  res.end(JSON.stringify(out));
                }
              })
              .catch((err) => {
                if (!res.headersSent) {
                  res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
                  res.end(JSON.stringify({ ok: false, error: err?.message || '检测执行失败' }));
                }
              })
              .finally(() => {
                fingerprintRunsInFlight.delete(targetKey);
              });
            return;
          }

          if (url.pathname === '/v1/cursor/sync-local') {
            const safeStoragePasswords = Array.isArray(payload?.passwords)
              ? payload.passwords.filter((p) => typeof p === 'string' && p.length > 0)
              : [];
            syncCursorQuota(nowFn(), {
              allowNetwork: true,
              cursorCookie: null,
              safeStoragePasswords,
            })
              .then((q) => {
                if (q?.resolvedCookieHeader) {
                  config.cursorCookie = q.resolvedCookieHeader;
                  persistConfig();
                  const pubCfg = currentPublicConfig();
                  broadcast('state', { ...store.getState(20, config.tools), config: pubCfg });
                  triggerCursorHistorySync({ force: true });
                  res.writeHead(200, { 'Content-Type': 'application/json' });
                  res.end(
                    JSON.stringify({
                      ok: true,
                      email: q.accountEmail || null,
                      quotaWindows: q.quotaWindows || [],
                    })
                  );
                  return;
                }
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(
                  JSON.stringify({
                    ok: false,
                    hasEncryptedTokenWithoutKey: Boolean(q?.hasEncryptedTokenWithoutKey),
                    error: q?.quotaHint || '未读取到有效的 Cursor 登录会话',
                  })
                );
              })
              .catch(() => {
                if (!res.headersSent) {
                  res.writeHead(500, { 'Content-Type': 'application/json' });
                  res.end(JSON.stringify({ ok: false, error: '同步 Cursor 本地登录态失败' }));
                }
              });
            return;
          }
          if (url.pathname === '/v1/claude/sync-local') {
            if (!config.claudeQuotaEnabled) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              res.end(
                JSON.stringify({
                  ok: false,
                  error: '已关闭 Claude 联网配额同步，请先在设置中开启后再同步',
                })
              );
              return;
            }
            const safeStoragePasswords = Array.isArray(payload?.passwords)
              ? payload.passwords.filter((p) => typeof p === 'string' && p.length > 0)
              : [];
            const cliCredentialsList = Array.isArray(payload?.cliCredentials)
              ? payload.cliCredentials.filter((p) => typeof p === 'string' && p.length > 0)
              : [];
            fetchClaudeQuota(Date.now(), {
              allowNetwork: true,
              forceRefresh: true,
              claudeCookie: null,
              claudeProxyUrl: config.claudeProxyUrl,
              safeStoragePasswords,
              cliCredentialsList,
            })
              .then(async (q) => {
                if (!config.claudeQuotaEnabled) {
                  if (!res.headersSent) {
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    res.end(
                      JSON.stringify({
                        ok: false,
                        error: 'Claude 联网配额同步已在请求期间被关闭',
                      })
                    );
                  }
                  return;
                }
                if (q?.resolvedCookieHeader) {
                  config.claudeCookie = q.resolvedCookieHeader;
                  persistConfig();
                  const pubCfg = currentPublicConfig();
                  broadcast('state', { ...store.getState(20, config.tools), config: pubCfg });
                }
                if (q?._ok) {
                  if (safeStoragePasswords.length > 0 || cliCredentialsList.length > 0) {
                    // Without this, an OAuth success (which yields no cookie to persist) would be
                    // lost on the very next refresh unless the keychain item was set to "Always Allow".
                    claudeLocalCreds = { passwords: safeStoragePasswords, cliCredentials: cliCredentialsList };
                  }
                  if (enableQuotaProbe) {
                    await getAllQuotas(Date.now(), quotaOptions({ forceRefresh: true })).catch(() => {});
                  }
                  res.writeHead(200, { 'Content-Type': 'application/json' });
                  res.end(
                    JSON.stringify({
                      ok: true,
                      email: q.accountEmail || null,
                      planTitle: q.planTitle || null,
                      quotaWindows: q.quotaWindows || [],
                      source: q.source || null,
                    })
                  );
                  return;
                }
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(
                  JSON.stringify({
                    ok: false,
                    hasEncryptedTokenWithoutKey: Boolean(q?.hasEncryptedTokenWithoutKey),
                    error: q?.quotaHint || '未读取到有效的 Claude 登录会话',
                  })
                );
              })
              .catch(() => {
                if (!res.headersSent) {
                  res.writeHead(500, { 'Content-Type': 'application/json' });
                  res.end(JSON.stringify({ ok: false, error: '同步 Claude 本地登录态失败' }));
                }
              });
            return;
          }
          if (url.pathname === '/v1/providers/auth/resume') {
            const key = payload?.key;
            externalProviders.resumeWebSession(key, payload?.credentials, payload?.savedAtMs,
              () => enableExternalProviders && config.enabled !== false && config.tools[key] !== false)
              .catch(() => false)
              .then(ok => {
                res.writeHead(ok ? 200 : 409, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok }));
              });
            return;
          }
          if (url.pathname === '/v1/providers/auth') {
            const key = typeof payload?.key === 'string' ? payload.key : '';
            if (!isExternalProviderKey(key)) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ ok: false, error: 'invalid key' }));
              return;
            }
            try {
              externalProviders.setCredentials(key, payload?.credentials || {});
            } catch (err) {
              res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ ok: false, error: err?.message || '保存凭证失败' }));
              return;
            }
            (enableExternalProviders
              ? externalProviders.fetchAll({ nowMs: Date.now(), enabledTools: config.tools, onlyKey: key })
              : Promise.resolve({ providers: [], cards: {} })
            )
              .catch(() => ({ providers: [], cards: {} }))
              .then((out) => {
                broadcast('state', { ...store.getState(20, config.tools), config: currentPublicConfig() });
                const prov = (out.providers || []).find((p) => p.key === key) || null;
                if (!res.headersSent) {
                  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
                  res.end(
                    JSON.stringify({
                      ok: true,
                      provider: prov,
                      providers: out.providers || [],
                      card: out.cards?.[key] || null,
                    })
                  );
                }
              });
            return;
          }
          if (url.pathname === '/v1/providers/import') {
            const fileName = typeof payload?.fileName === 'string' ? payload.fileName : '';
            const content = typeof payload?.content === 'string' ? payload.content : '';
            externalProviders
              .importPluginSource({ fileName, content })
              .then(async (imp) => {
                config.tools[imp.meta.key] = true;
                persistConfig();
                broadcast('state', { ...store.getState(20, config.tools), config: currentPublicConfig() });
                const out = enableExternalProviders
                  ? await externalProviders.fetchAll({
                      nowMs: Date.now(),
                      enabledTools: config.tools,
                      onlyKey: imp.meta.key,
                    })
                  : { providersDir: externalProviders.providersDir, providers: [imp.meta], cards: {} };
                if (!res.headersSent) {
                  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
                  res.end(
                    JSON.stringify({
                      ok: true,
                      imported: imp.meta,
                      providersDir: out.providersDir,
                      providers: out.providers,
                      card: out.cards?.[imp.meta.key] || null,
                    })
                  );
                }
              })
              .catch((err) => {
                if (!res.headersSent) {
                  res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
                  res.end(JSON.stringify({ ok: false, error: err?.message || '导入插件失败' }));
                }
              });
            return;
          }
          if (url.pathname === '/v1/providers/reload') {
            externalProviders.clearCaches();
            const run = enableExternalProviders
              ? externalProviders.fetchAll({
                  nowMs: Date.now(),
                  forceRefresh: true,
                  enabledTools: config.tools,
                })
              : Promise.resolve({
                  providersDir: externalProviders.providersDir,
                  providers: [],
                  cards: {},
                });
            run
              .then((out) => {
                if (!res.headersSent) {
                  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
                  res.end(
                    JSON.stringify({
                      ok: true,
                      providersDir: out.providersDir,
                      providers: out.providers,
                    })
                  );
                }
              })
              .catch(() => {
                if (!res.headersSent) {
                  res.writeHead(500, { 'Content-Type': 'application/json' });
                  res.end(JSON.stringify({ ok: false, error: 'failed to reload providers' }));
                }
              });
            return;
          }
          if (url.pathname === '/v1/pricing/refresh') {
            refreshPricingFeedNow({ stateDir: hookStateDir || defaultStateDir(), force: true })
              .then(() => {
                store.invalidateReadCaches?.();
                broadcast('state', { ...store.getState(20, config.tools), config: currentPublicConfig() });
                if (!res.headersSent) {
                  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
                  res.end(
                    JSON.stringify({
                      ok: true,
                      ...currentPricingMeta(),
                      customPricingPath: store.customPricingPath || null,
                      customPricingExists: Boolean(store.customPricingPath && existsSync(store.customPricingPath)),
                      unpricedModels: store.getUnpricedModels({ limit: 30 }),
                    })
                  );
                }
              })
              .catch((err) => {
                if (!res.headersSent) {
                  res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
                  res.end(JSON.stringify({ ok: false, error: err?.message || '刷新价格源失败' }));
                }
              });
            return;
          }
          if (url.pathname === '/v1/alerts/test') {
            const targetUrl =
              typeof payload?.webhookUrl === 'string' && payload.webhookUrl.trim()
                ? payload.webhookUrl.trim()
                : config.webhookUrl;
            const targetSecret =
              typeof payload?.webhookSecret === 'string' && payload.webhookSecret.trim()
                ? payload.webhookSecret.trim()
                : config.webhookSecret;
            if (!targetUrl) {
              res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ ok: false, error: '请先填写 Webhook URL' }));
              return;
            }
            sendWebhook(
              targetUrl,
              {
                type: 'test',
                dedupeKey: `test:${Date.now()}`,
                title: 'AI Turn Meter 测试通知',
                body: '这是一条来自 AI Turn Meter 的 Webhook 连通性测试消息。',
                timestampMs: nowFn(),
              },
              { secret: targetSecret }
            )
              .then((result) => {
                if (!res.headersSent) {
                  res.writeHead(result.ok ? 200 : 502, { 'Content-Type': 'application/json; charset=utf-8' });
                  res.end(JSON.stringify(result));
                }
              })
              .catch((err) => {
                if (!res.headersSent) {
                  res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
                  res.end(JSON.stringify({ ok: false, error: err?.message || '测试通知发送失败' }));
                }
              });
            return;
          }
          if (url.pathname === '/v1/accounts') {
            const tool = normalizeToolParam(payload?.tool);
            if (!tool) {
              res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ ok: false, error: '缺少 tool 参数' }));
              return;
            }
            const accountKey = typeof payload?.accountKey === 'string' && payload.accountKey.trim()
              ? payload.accountKey.trim()
              : null;
            const label = typeof payload?.label === 'string' && payload.label.trim()
              ? payload.label.trim().slice(0, 48)
              : null;
            if (accountKey && !payload?.id && !payload?.geminiRoot && !payload?.codexHome && !payload?.cookie) {
              store.setAccountLabel(tool, accountKey, label);
            }
            if (payload?.id || payload?.geminiRoot || payload?.codexHome || payload?.cookie || payload?.email || label) {
              const id =
                typeof payload?.id === 'string' && payload.id.trim()
                  ? payload.id.trim()
                  : `acc-${randomUUID().slice(0, 8)}`;
              const existing = (config.accountProfiles || []).find((p) => p.id === id);
              const nextProfile = {
                id,
                tool,
                label: label ?? existing?.label ?? null,
                email:
                  typeof payload?.email === 'string' && payload.email.trim()
                    ? payload.email.trim()
                    : accountKey || existing?.email || null,
                geminiRoot:
                  typeof payload?.geminiRoot === 'string' && payload.geminiRoot.trim()
                    ? payload.geminiRoot.trim()
                    : existing?.geminiRoot || null,
                codexHome:
                  typeof payload?.codexHome === 'string' && payload.codexHome.trim()
                    ? payload.codexHome.trim()
                    : existing?.codexHome || null,
                cookie:
                  typeof payload?.cookie === 'string' && payload.cookie.trim()
                    ? payload.cookie.trim()
                    : payload?.cookie === null
                      ? null
                      : existing?.cookie || null,
                enabled: typeof payload?.enabled === 'boolean' ? payload.enabled : existing?.enabled ?? true,
              };
              config.accountProfiles = [
                ...(config.accountProfiles || []).filter((p) => p.id !== id),
                nextProfile,
              ];
              persistConfig();
            }
            if (enableQuotaProbe) {
              getAllQuotas(nowFn(), quotaOptions({ forceRefresh: true }))
                .then((q) => reconcileAndRecordQuotas(q, nowFn()))
                .catch(() => {});
            }
            broadcast('state', { ...store.getState(20, config.tools), config: currentPublicConfig() });
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(
              JSON.stringify({
                ok: true,
                profiles: currentPublicConfig().accountProfiles,
                cached: store.listAccountQuotas(),
              })
            );
            return;
          }
          if (url.pathname === '/v1/claude/statusline') {
            try {
              const enabled = payload?.enabled !== false;
              const status = enabled
                ? installClaudeStatusline({
                    homeDir: claudePluginHomeDir,
                    format: typeof payload?.format === 'string' ? payload.format : null,
                    force: payload?.force === true,
                  })
                : uninstallClaudeStatusline({ homeDir: claudePluginHomeDir });
              res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ ok: true, ...status }));
            } catch (err) {
              res.writeHead(409, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ ok: false, error: err?.message || '操作 Claude statusLine 失败' }));
            }
            return;
          }
          if (url.pathname === '/v1/providers/templates/install') {
            const fileName = typeof payload?.fileName === 'string' ? payload.fileName.trim() : '';
            if (!VALID_TEMPLATE_FILENAME_RE.test(fileName)) {
              res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ ok: false, error: '无效的模板文件名' }));
              return;
            }
            const tplPath = join(resolvePackageRoot(), 'examples', 'providers', fileName);
            if (!existsSync(tplPath)) {
              res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ ok: false, error: '未找到指定官方模板' }));
              return;
            }
            const source = readFileSync(tplPath, 'utf8');
            externalProviders
              .importPluginSource({ fileName, content: source })
              .then(async (imp) => {
                config.tools[imp.meta.key] = true;
                persistConfig();
                broadcast('state', { ...store.getState(20, config.tools), config: currentPublicConfig() });
                const out = enableExternalProviders
                  ? await externalProviders.fetchAll({
                      nowMs: Date.now(),
                      enabledTools: config.tools,
                      onlyKey: imp.meta.key,
                    })
                  : { providersDir: externalProviders.providersDir, providers: [imp.meta], cards: {} };
                if (!res.headersSent) {
                  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
                  res.end(
                    JSON.stringify({
                      ok: true,
                      imported: imp.meta,
                      providersDir: out.providersDir,
                      providers: out.providers,
                      card: out.cards?.[imp.meta.key] || null,
                    })
                  );
                }
              })
              .catch((err) => {
                if (!res.headersSent) {
                  res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
                  res.end(JSON.stringify({ ok: false, error: err?.message || '安装模板失败' }));
                }
              });
            return;
          }
          if (url.pathname === '/v1/pricing/init-custom') {
            const initRes = writeCustomPricingTemplateIfMissing(store.customPricingPath);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: true, created: initRes.created, path: initRes.path }));
            return;
          }
          if (url.pathname === '/v1/config') {
            let nextClaudeProxyUrl = undefined;
            if (payload?.claudeProxyUrl !== undefined) {
              if (payload.claudeProxyUrl === null) {
                nextClaudeProxyUrl = null;
              } else if (typeof payload.claudeProxyUrl === 'string') {
                const trimmedProxy = payload.claudeProxyUrl.trim();
                if (!trimmedProxy) {
                  nextClaudeProxyUrl = null;
                } else {
                  const normalizedProxy = normalizeProxyUrl(trimmedProxy);
                  if (!normalizedProxy) {
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    res.end(
                      JSON.stringify({
                        ok: false,
                        error: '代理地址格式无效，请使用 http://、https:// 或 socks5://host:port',
                      })
                    );
                    return;
                  }
                  nextClaudeProxyUrl = normalizedProxy;
                }
              } else {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(
                  JSON.stringify({
                    ok: false,
                    error: '代理地址格式无效，请使用 http://、https:// 或 socks5://host:port',
                  })
                );
                return;
              }
            }
            const prevInline = Object.fromEntries(TOOL_KEYS.map((k) => [k, isInlineEnabled(k)]));
            const prevTools = { ...config.tools };
            const prevEnabled = config.enabled;
            let refreshQuota = false;
            if (typeof payload?.enabled === 'boolean') config.enabled = payload.enabled;
            if (payload?.tools && typeof payload.tools === 'object') {
              for (const k of TOOL_KEYS) {
                if (typeof payload.tools[k] === 'boolean') config.tools[k] = payload.tools[k];
              }
              for (const [k, v] of Object.entries(payload.tools)) {
                if (isExternalProviderKey(k) && typeof v === 'boolean') {
                  config.tools[k] = v;
                }
              }
            }
            if (typeof payload?.inlineEnabled === 'boolean') config.inlineEnabled = payload.inlineEnabled;
            if (payload?.inlineTools && typeof payload.inlineTools === 'object') {
              for (const k of TOOL_KEYS) {
                if (typeof payload.inlineTools[k] === 'boolean') config.inlineTools[k] = payload.inlineTools[k];
              }
            }
            if (payload?.cursorCookie !== undefined) {
              config.cursorCookie =
                typeof payload.cursorCookie === 'string' && payload.cursorCookie.trim()
                  ? payload.cursorCookie.trim()
                  : null;
              refreshQuota = true;
            }
            if (payload?.claudeCookie !== undefined) {
              config.claudeCookie =
                typeof payload.claudeCookie === 'string' && payload.claudeCookie.trim()
                  ? payload.claudeCookie.trim()
                  : null;
              refreshQuota = true;
            }
            if (nextClaudeProxyUrl !== undefined) {
              config.claudeProxyUrl = nextClaudeProxyUrl;
              refreshQuota = true;
            }
            if (typeof payload?.claudeQuotaEnabled === 'boolean') {
              if (config.claudeQuotaEnabled !== payload.claudeQuotaEnabled) {
                config.claudeQuotaEnabled = payload.claudeQuotaEnabled;
                if (!payload.claudeQuotaEnabled) {
                  claudeLocalCreds = { passwords: [], cliCredentials: [] };
                }
                refreshQuota = true;
              }
            }
            if (typeof payload?.useKeychain === 'boolean') {
              config.useKeychain = payload.useKeychain;
              externalProviders.setKeychainPreference?.(payload.useKeychain);
            }
            if (payload?.quotaRefreshSecs !== undefined) {
              if (payload.quotaRefreshSecs === null) {
                config.quotaRefreshSecs = null;
                refreshQuota = true;
              } else if (Number.isFinite(Number(payload.quotaRefreshSecs)) && Number(payload.quotaRefreshSecs) >= 5) {
                config.quotaRefreshSecs = Math.min(3600, Math.round(Number(payload.quotaRefreshSecs)));
                refreshQuota = true;
              }
            }
            for (const key of ['costBudgetDailyUsd', 'costBudgetWeeklyUsd', 'costBudgetMonthlyUsd']) {
              if (payload?.[key] !== undefined) {
                if (payload[key] === null) {
                  config[key] = null;
                } else if (Number.isFinite(Number(payload[key])) && Number(payload[key]) > 0) {
                  config[key] = Number(payload[key]);
                }
              }
            }
            if (payload?.alerts && typeof payload.alerts === 'object') {
              config.alerts = normalizeAlertConfig({ ...config.alerts, ...payload.alerts });
            }
            if (payload?.webhookUrl !== undefined) {
              if (payload.webhookUrl === null || payload.webhookUrl === '') {
                config.webhookUrl = null;
              } else {
                const validUrl = validateWebhookUrl(payload.webhookUrl);
                if (!validUrl) {
                  res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
                  res.end(JSON.stringify({ ok: false, error: 'Webhook URL 格式无效（仅支持 http/https）' }));
                  return;
                }
                config.webhookUrl = validUrl;
              }
            }
            if (payload?.webhookSecret !== undefined) {
              config.webhookSecret =
                typeof payload.webhookSecret === 'string' && payload.webhookSecret.trim()
                  ? payload.webhookSecret.trim()
                  : null;
            }
            if (payload?.toolBudgets && typeof payload.toolBudgets === 'object' && !Array.isArray(payload.toolBudgets)) {
              const nextToolBudgets = {};
              for (const [tk, tb] of Object.entries(payload.toolBudgets)) {
                if (!tb || typeof tb !== 'object') continue;
                const entry = {};
                if (Number.isFinite(Number(tb.dailyUsd)) && Number(tb.dailyUsd) > 0) entry.dailyUsd = Number(tb.dailyUsd);
                if (Number.isFinite(Number(tb.weeklyUsd)) && Number(tb.weeklyUsd) > 0) entry.weeklyUsd = Number(tb.weeklyUsd);
                if (Number.isFinite(Number(tb.monthlyUsd)) && Number(tb.monthlyUsd) > 0) entry.monthlyUsd = Number(tb.monthlyUsd);
                if (Object.keys(entry).length > 0) nextToolBudgets[tk] = entry;
              }
              config.toolBudgets = nextToolBudgets;
            }
            if (payload?.planFeesUsd && typeof payload.planFeesUsd === 'object' && !Array.isArray(payload.planFeesUsd)) {
              const nextFees = {};
              for (const [tk, fee] of Object.entries(payload.planFeesUsd)) {
                if (Number.isFinite(Number(fee)) && Number(fee) > 0) nextFees[tk] = Number(fee);
              }
              config.planFeesUsd = nextFees;
            }
            persistConfig();
            const wasClaudeInline = prevInline.claude;
            const nowClaudeInline = isInlineEnabled('claude');
            let claudePluginSync = null;
            if (wasClaudeInline !== nowClaudeInline) {
              claudePluginSync = syncClaudePluginForConfig(nowClaudeInline);
            } else if (nowClaudeInline && payload?.inlineTools?.claude === true) {
              claudePluginSync = syncClaudePluginForConfig(true);
            }
            const pubCfg = currentPublicConfig();
            broadcast('state', { ...store.getState(20, config.tools), config: pubCfg });
            if (cdpInjector) {
              for (const k of TOOL_KEYS) {
                const was = prevInline[k];
                const now = isInlineEnabled(k);
                if (was && !now) cdpInjector.clearTool(k).catch(() => {});
                else if (!was && now) cdpInjector.pushAll({ force: true, tools: [k] }).catch(() => {});
              }
            }
            if (config.enabled) {
              const becameEnabled = (k) => (!prevEnabled && config.tools[k] !== false) || (prevTools[k] === false && config.tools[k] !== false);
              if (enableWatchers) {
                if (becameEnabled('codex')) {
                  codexAdapter.scan({ maxRecentFiles: 12 }).catch(() => {});
                }
                if (becameEnabled('claude')) {
                  claudeCodeAdapter.scanGuarded({ maxRecentFiles: 12 });
                }
                if (becameEnabled('antigravity')) {
                  antigravityAdapter.scan({ maxRecentFiles: 8 }).catch(() => {});
                }
                if (becameEnabled('codebuddy')) {
                  codeBuddyAdapter.scanGuarded({ maxRecent: 10 });
                }
                if (becameEnabled('devin')) {
                  devinAdapter.scan({ maxRecentSessions: 20 }).catch(() => {});
                }
                if (becameEnabled('opencode')) {
                  opencodeAdapter.scanGuarded({ maxRecentFiles: 40 });
                }
                if (becameEnabled('gemini-cli')) {
                  geminiCliAdapter.scanGuarded({ maxRecentFiles: 20 });
                }
                if (becameEnabled('cline')) {
                  clineAdapter.scanGuarded({ maxRecentFiles: 20 });
                }
              }
              if (becameEnabled('cursor')) {
                const drained = drainCursorSpoolIfEnabled();
                if (drained.length > 0) onTurnsChanged(drained);
              }
            }
            if (refreshQuota && enableQuotaProbe) {
              getAllQuotas(nowFn(), quotaOptions({ forceRefresh: true })).catch(() => {});
              triggerCursorHistorySync({ force: true });
            } else if (
              isToolEnabled('cursor') &&
              (payload?.tools?.cursor === true || (!prevEnabled && config.enabled))
            ) {
              triggerCursorHistorySync({ force: false });
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                ok: true,
                config: pubCfg,
                ...(claudePluginSync ? { claudePlugin: getClaudePluginSummary() } : {}),
              })
            );
            return;
          }

          if (url.pathname === '/v1/ingest' && (Array.isArray(payload) || Array.isArray(payload?.turns))) {
            const rawTurns = Array.isArray(payload) ? payload : payload.turns;
            if (rawTurns.length > 500) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ ok: false, error: 'batch exceeds 500 turns limit' }));
              return;
            }
            const validTurns = rawTurns.filter(
              (t) => t && typeof t === 'object' && t.turnUid && t.tool && t.sessionId && t.turnId && isToolEnabled(t.tool)
            );
            const batchRes =
              validTurns.length > 0
                ? store.upsertTurnsBatch(validTurns, { enrichChanged: true })
                : { changedCount: 0, changedRecords: [] };
            if (batchRes.changedCount > 0) onTurnsChanged(batchRes.changedRecords);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                ok: true,
                accepted: validTurns.length,
                changedCount: batchRes.changedCount,
                skipped: rawTurns.length - validTurns.length,
              })
            );
            return;
          }

          let turn = payload;
          if (url.pathname === '/v1/ingest/cursor-hook') {
            const evName = payload?.hook_event_name || payload?.event;
            if (typeof evName !== 'string' || !CURSOR_EVENT_SET.has(evName)) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ ok: false, error: 'invalid cursor hook event' }));
              return;
            }
            if (!isToolEnabled('cursor')) {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ ok: true, ignored: true, reason: 'disabled' }));
              return;
            }
            turn = processCursorHookPayload(payload, hookStateDir ? { stateDir: hookStateDir } : undefined);
            if (!turn) {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ ok: true, buffered: true }));
              return;
            }
          }
          if (!turn || !turn.turnUid || !turn.tool || !turn.sessionId || !turn.turnId) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'invalid turn payload' }));
            return;
          }
          if (!isToolEnabled(turn.tool)) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, ignored: true, reason: 'disabled' }));
            return;
          }
          const result = store.upsertTurn(turn);
          if (result.changed) onTurnsChanged([result.record]);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, record: result.record }));
        } catch (err) {
          if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: err?.message || 'internal server error' }));
          }
        }
      });
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err?.message || 'internal server error' }));
      }
    }
  });

  let spoolTimer = null;
  let cursorHistoryTimer = null;
  let cursorInitialSyncTimer = null;
  let statusProbeTimer = null;
  let quotaPollTimer = null;

  async function start() {
    await new Promise((resolve, reject) => {
      const onError = (err) => {
        server.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, '127.0.0.1');
    });

    const spooled = drainCursorSpoolIfEnabled();
    if (spooled.length > 0) onTurnsChanged(spooled);

    if (enableWatchers) {
      codexAdapter.start();
      claudeCodeAdapter.start();
      devinAdapter.start().catch(() => {});
      antigravityAdapter.start().catch(() => {});
      codeBuddyAdapter.start();
      opencodeAdapter.start();
      geminiCliAdapter.start();
      clineAdapter.start();
      spoolTimer = setInterval(() => {
        try {
          const drained = drainCursorSpoolIfEnabled();
          if (drained.length > 0) onTurnsChanged(drained);
        } catch {}
      }, 2500);
      spoolTimer.unref?.();
    }
    cdpInjector?.start();
    if (enableExternalProviders) {
      externalProviders
        .fetchAll({ nowMs: Date.now(), forceRefresh: false, enabledTools: config.tools })
        .catch(() => {});
    }
    if (enableQuotaProbe) {
      getAllQuotas(Date.now(), quotaOptions())
        .then((q) => reconcileAndRecordQuotas(q, nowFn()))
        .catch(() => {});
      const pollMs = Math.max(60, Number(config.quotaRefreshSecs) || 300) * 1000;
      quotaPollTimer = setInterval(() => {
        getAllQuotas(Date.now(), quotaOptions())
          .then((q) => reconcileAndRecordQuotas(q, nowFn()))
          .catch(() => {});
      }, pollMs);
      quotaPollTimer.unref?.();
      cursorInitialSyncTimer = setTimeout(() => {
        cursorInitialSyncTimer = null;
        triggerCursorHistorySync({ force: true });
      }, 400);
      cursorInitialSyncTimer.unref?.();
      cursorHistoryTimer = setInterval(() => {
        triggerCursorHistorySync({ force: false });
      }, 300_000);
      cursorHistoryTimer.unref?.();
    }
    if (enableStatusProbe) {
      statusMonitor
        .refresh({ force: false, enabledTools: config.tools, claudeProxyUrl: config.claudeProxyUrl, nowMs: nowFn() })
        .catch(() => {});
      statusProbeTimer = setInterval(() => {
        statusMonitor
          .refresh({ force: false, enabledTools: config.tools, claudeProxyUrl: config.claudeProxyUrl, nowMs: nowFn() })
          .catch(() => {});
      }, 600_000);
      statusProbeTimer.unref?.();
    }

    return server.address();
  }

  async function stop() {
    codexAdapter.stop();
    claudeCodeAdapter.stop();
    devinAdapter.stop();
    antigravityAdapter.stop();
    codeBuddyAdapter.stop();
    opencodeAdapter.stop();
    geminiCliAdapter.stop();
    clineAdapter.stop();
    cdpInjector?.stop();
    if (cdpInjector) {
      await Promise.race([
        cdpInjector.clearAll().catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 800)),
      ]);
    }
    if (spoolTimer) clearInterval(spoolTimer);
    if (cursorHistoryTimer) clearInterval(cursorHistoryTimer);
    if (cursorInitialSyncTimer) clearTimeout(cursorInitialSyncTimer);
    if (statusProbeTimer) clearInterval(statusProbeTimer);
    if (quotaPollTimer) clearInterval(quotaPollTimer);
    for (const [res, timer] of sseClients) {
      clearInterval(timer);
      try {
        res.end();
      } catch {}
    }
    sseClients.clear();
    await Promise.race([
      Promise.allSettled([
        codexAdapter.waitIdle?.(),
        antigravityAdapter.waitIdle?.(),
        opencodeAdapter.waitIdle?.(),
        geminiCliAdapter.waitIdle?.(),
        clineAdapter.waitIdle?.(),
        cursorSyncInflight,
      ]),
      new Promise((resolve) => setTimeout(resolve, 1500)),
    ]);
    server.closeIdleConnections?.();
    await new Promise((resolve) => server.close(resolve));
    externalProviders.close?.();
    store.close();
  }

  return {
    server,
    store,
    authToken: effectiveToken,
    ingestToken: effectiveIngestToken,
    externalProviders,
    start,
    stop,
    codexAdapter,
    claudeCodeAdapter,
    antigravityAdapter,
    codeBuddyAdapter,
    devinAdapter,
    opencodeAdapter,
    geminiCliAdapter,
    clineAdapter,
    triggerCursorHistorySync,
  };
}

/**
 * Install process-level uncaughtException / unhandledRejection guards for long-lived daemons.
 * - `uncaughtException` logs once and triggers `onFatal` (never keeps a possibly corrupted process alive).
 * - `unhandledRejection` deduplicates and rate-limits log lines per time window so daemon.err.log
 *   cannot grow unbounded on repeating timer/network errors.
 */
export function installDaemonErrorGuards({
  proc = process,
  ts = () => new Date().toISOString(),
  logError = (...a) => console.error(...a),
  onFatal = () => proc.exit(1),
  windowMs = 60_000,
  maxRejectionsPerWindow = 20,
  nowFn = () => Date.now(),
} = {}) {
  let fatalTriggered = false;
  let windowStartMs = 0;
  let loggedInWindow = 0;
  let suppressedInWindow = 0;
  const seenKeys = new Set();

  const onUncaughtException = (err) => {
    if (fatalTriggered) return;
    fatalTriggered = true;
    try {
      logError(`[${ts()}] [ai-turn-meter] uncaughtException (exiting): ${err?.stack || err}`);
    } catch {}
    try {
      onFatal(err);
    } catch {
      try {
        proc.exit(1);
      } catch {}
    }
  };

  const onUnhandledRejection = (reason) => {
    const now = nowFn();
    if (windowStartMs === 0 || now < windowStartMs || now - windowStartMs >= windowMs) {
      if (suppressedInWindow > 0) {
        try {
          logError(
            `[${ts()}] [ai-turn-meter] suppressed ${suppressedInWindow} duplicate/excess unhandledRejection log(s) in previous ${Math.round(windowMs / 1000)}s`
          );
        } catch {}
      }
      windowStartMs = now;
      loggedInWindow = 0;
      suppressedInWindow = 0;
      seenKeys.clear();
    }
    const text = String(reason?.stack || reason || 'unknown rejection');
    const key = text.split('\n')[0].slice(0, 200);
    if (seenKeys.has(key) || loggedInWindow >= maxRejectionsPerWindow) {
      suppressedInWindow += 1;
      return;
    }
    seenKeys.add(key);
    loggedInWindow += 1;
    try {
      logError(`[${ts()}] [ai-turn-meter] unhandledRejection (daemon kept alive): ${text}`);
    } catch {}
  };

  proc.on('uncaughtException', onUncaughtException);
  proc.on('unhandledRejection', onUnhandledRejection);

  return () => {
    proc.off('uncaughtException', onUncaughtException);
    proc.off('unhandledRejection', onUnhandledRejection);
  };
}
