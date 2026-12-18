import http from 'node:http';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { URL } from 'node:url';
import { CodexAdapter } from './adapters/codex.mjs';
import { AntigravityAdapter, loadAntigravitySessionTitles } from './adapters/antigravity.mjs';
import { ClaudeCodeAdapter } from './adapters/claude-code.mjs';
import { DevinAdapter, loadDevinSessionTitles } from './adapters/devin.mjs';
import { CodeBuddyAdapter } from './adapters/codebuddy.mjs';
import { OpenCodeAdapter } from './adapters/opencode.mjs';
import { GeminiCliAdapter } from './adapters/gemini-cli.mjs';
import { ClineAdapter } from './adapters/cline.mjs';
import { drainCursorSpool, syncCursorHistoryEvents } from './adapters/cursor.mjs';
import { inspectAppsStatusAsync } from './apps.mjs';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import {
  defaultStateDir,
  loadOrCreateDaemonToken,
  loadOrCreateIngestToken,
  validateLocalRequest,
  verifyDaemonToken,
} from './auth.mjs';
import { CdpInlineInjector } from './cdp-injector.mjs';
import {
  defaultExternalProvidersDir,
  ExternalProviderRegistry,
  isExternalProviderKey,
} from './external-providers.mjs';
import {
  buildRemoteToolSetup,
  getPackageMeta,
  inspectClaudePlugin,
  installClaudePlugin,
  uninstallClaudePlugin,
} from './installer.mjs';
import { getPricingDataMeta, loadCustomPricing } from './pricing.mjs';
import { fetchCursorQuota, getAllQuotas } from './quota.mjs';
import { TurnStore } from './store.mjs';
import { initPricingFeed, triggerFeedRefreshForUnpriced } from './pricing-feed.mjs';
import { createKeychainStore, isDefaultKeychainEnabled } from './keychain.mjs';
import { createStatuspageMonitor } from './statuspage.mjs';
import { createAlertDispatcher } from './alerts.mjs';
import { TOOL_LABELS } from './format.mjs';
import { TOOL_KEYS } from './tools.mjs';
import {
  createConfigPersister,
  loadMeterConfig,
  publicConfig,
} from './server/config.mjs';
import {
  computeCostBudgets as computeCostBudgetsMetric,
  computeReceiptRoi as computeReceiptRoiMetric,
  computeUsageRoi as computeUsageRoiMetric,
  reconcileAndRecordQuotas as reconcileAndRecordQuotasMetric,
} from './server/metrics.mjs';
import { handleProvidersPost, handleProvidersRequest } from './server/routes-providers.mjs';
import { handleFingerprintPost, handleFingerprintRequest } from './server/routes-fingerprint.mjs';
import { handleConfigPost, handleConfigRequest } from './server/routes-config.mjs';
import { handleUsagePost, handleUsageRequest } from './server/routes-usage.mjs';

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
    daemonPort: () => {
      try {
        return server?.address?.()?.port || port;
      } catch {
        return port;
      }
    },
  });
  let quotaPollTimer = null;
  let isServerStarted = false;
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

  let lastReconciledQuotas = null;

  function computeCostBudgets(nowMs = nowFn()) {
    return computeCostBudgetsMetric({ store, config, nowMs });
  }

  function computeUsageRoi(usageSummary) {
    return computeUsageRoiMetric({ config, usageSummary });
  }

  function computeReceiptRoi(receipt) {
    return computeReceiptRoiMetric({ config, receipt });
  }

  function reconcileAndRecordQuotas(quotas, nowMs = nowFn(), { persist = true } = {}) {
    return reconcileAndRecordQuotasMetric({
      quotas,
      nowMs,
      persist,
      config,
      store,
      alertDispatcher,
      onQuotasUpdated: (q) => {
        lastReconciledQuotas = q;
      },
    });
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

  let claudePluginCache = { atMs: 0, value: null, inlineOn: null };
  function getClaudePluginSummary(forceRefresh = false) {
    const now = Date.now();
    const inlineOn = isInlineEnabled('claude');
    if (
      !forceRefresh &&
      claudePluginCache.value !== null &&
      claudePluginCache.inlineOn === inlineOn &&
      now - claudePluginCache.atMs < 5000
    ) {
      return claudePluginCache.value;
    }
    try {
      const targets = inspectClaudePlugin({
        homeDir: claudePluginHomeDir,
        ...(claudePluginRoot ? { root: claudePluginRoot } : {}),
      });
      const existing = targets.filter((t) => t.configRootExists);
      const installed = existing.filter((t) => t.installed);
      const managed = existing.filter((t) => t.installed && t.managed);
      const foreign = existing.filter((t) => t.installed && !t.managed);
      const summary = {
        enabled: inlineOn,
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
      claudePluginCache = { atMs: now, value: summary, inlineOn };
      return summary;
    } catch {
      return null;
    }
  }

  const { persistConfig, persistConfigAsync } = createConfigPersister({
    configPath,
    config,
    keychainStore,
    onSecretStorageUpdated: ({ hasPlaintextSecrets, hasKeychainSecrets }) => {
      configHasPlaintextSecrets = hasPlaintextSecrets;
      configHasKeychainSecrets = hasKeychainSecrets;
    },
  });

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
      adapter.lastScanError = null;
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
          const internalErr =
            typeof adapter.lastScanError === 'string' && adapter.lastScanError.trim()
              ? adapter.lastScanError.trim()
              : null;
          const failedCount = Number(scanStats?.filesFailed || 0);
          if (internalErr || failedCount > 0) {
            health.errorCount += 1;
            health.lastError = String(internalErr || `${failedCount} file(s) failed to parse`).slice(0, 240);
          } else {
            health.lastError = null;
          }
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

  function applyConfigPostSideEffects({ payload, prevInline, prevTools, prevEnabled, refreshQuota }) {
    const wasClaudeInline = prevInline.claude;
    const nowClaudeInline = isInlineEnabled('claude');
    let claudePluginSync = null;
    if (wasClaudeInline !== nowClaudeInline) {
      claudePluginCache.atMs = 0;
      claudePluginSync = syncClaudePluginForConfig(nowClaudeInline);
    } else if (nowClaudeInline && payload?.inlineTools?.claude === true) {
      claudePluginCache.atMs = 0;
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
    return {
      pubCfg,
      claudePluginSummary: claudePluginSync ? getClaudePluginSummary() : null,
    };
  }

  const routeCtx = {
    store,
    config,
    keychainStore,
    externalProviders,
    statusMonitor,
    enableQuotaProbe,
    enableExternalProviders,
    hookStateDir,
    claudePluginHomeDir,
    persistConfigAsync,
    broadcast,
    currentPublicConfig,
    currentPricingMeta,
    quotaOptions,
    reconcileAndRecordQuotas,
    computeCostBudgets,
    computeUsageRoi,
    computeReceiptRoi,
    getSessionTitles,
    triggerCursorHistorySync,
    rescheduleQuotaPollTimer,
    syncCursorQuota,
    lmfpdDetector,
    onTurnsChanged,
    nowFn,
    normalizeToolParam,
    isInlineEnabled,
    isToolEnabled,
    fingerprintRunsInFlight,
    MAX_CONCURRENT_FINGERPRINT_RUNS,
    getLastReconciledQuotas: () => lastReconciledQuotas,
    getClaudeLocalCreds: () => claudeLocalCreds,
    setClaudeLocalCreds: (next) => {
      claudeLocalCreds = next;
    },
    applyConfigPostSideEffects,
  };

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
            const claudePlugin = k === 'claude' ? getClaudePluginSummary(forceRefresh) : undefined;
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

    if (handleProvidersRequest(req, res, url, routeCtx)) return;
    if (handleConfigRequest(req, res, url, routeCtx)) return;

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

    if (handleUsageRequest(req, res, url, routeCtx)) return;
    if (handleFingerprintRequest(req, res, url, routeCtx)) return;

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
          if (handleFingerprintPost(req, res, url, payload, routeCtx)) return;
          if (handleProvidersPost(req, res, url, payload, routeCtx)) return;
          if (handleConfigPost(req, res, url, payload, routeCtx)) return;
          if (handleUsagePost(req, res, url, payload, routeCtx)) return;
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

  function rescheduleQuotaPollTimer() {
    if (quotaPollTimer) {
      clearInterval(quotaPollTimer);
      quotaPollTimer = null;
    }
    if (!enableQuotaProbe || !isServerStarted) return;
    const pollMs = Math.max(60, Number(config.quotaRefreshSecs) || 300) * 1000;
    quotaPollTimer = setInterval(() => {
      getAllQuotas(Date.now(), quotaOptions())
        .then((q) => reconcileAndRecordQuotas(q, nowFn()))
        .catch(() => {});
    }, pollMs);
    quotaPollTimer.unref?.();
  }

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
    isServerStarted = true;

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
      rescheduleQuotaPollTimer();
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
    isServerStarted = false;
    try {
      eldMonitor.disable();
    } catch {}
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
        devinAdapter.waitIdle?.(),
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
