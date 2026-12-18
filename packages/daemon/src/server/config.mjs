import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { chmod, mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { DEFAULT_ALERT_CONFIG, normalizeAlertConfig, validateWebhookUrl } from '../alerts.mjs';
import { isExternalProviderKey } from '../external-providers.mjs';
import { KEYCHAIN_REF } from '../keychain.mjs';
import { normalizeProxyUrl } from '../net.mjs';
import { resolveClaudeProxyConfig } from '../quota.mjs';
import { buildDefaultToolFlags, TOOL_KEYS } from '../tools.mjs';

export const FINGERPRINT_PROTOCOLS = new Set(['openai', 'responses', 'anthropic', 'gemini']);

export function hydrateOrMigrateSecret(rawVal, kcAccount, keychainStore, useKeychain) {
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

export function loadMeterConfig(configPath, { keychainStore = null } = {}) {
  const defaults = {
    enabled: true,
    tools: buildDefaultToolFlags(true),
    inlineEnabled: true,
    inlineTools: buildDefaultToolFlags(true),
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

export function publicConfig(cfg, { secretStorage = 'file' } = {}) {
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

export function createConfigPersister({
  configPath,
  config,
  keychainStore,
  onSecretStorageUpdated = null,
}) {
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
      onSecretStorageUpdated?.({ hasPlaintextSecrets: nextPlaintext, hasKeychainSecrets: nextKeychain });
    } catch (err) {
      try {
        unlinkSync(tmpPath);
      } catch {}
      throw err;
    }
  }

  let configWriteChain = Promise.resolve();
  async function persistConfigAsync() {
    const run = configWriteChain
      .catch(() => {})
      .then(async () => {
        if (!configPath) return;
        const kcAvail =
          typeof keychainStore.isAvailableAsync === 'function'
            ? Boolean(await keychainStore.isAvailableAsync())
            : Boolean(keychainStore.isAvailable?.());
        const kcSet = async (acct, v) =>
          typeof keychainStore.setAsync === 'function'
            ? Boolean(await keychainStore.setAsync(acct, v))
            : Boolean(keychainStore.set?.(acct, v));
        const kcDelete = async (acct) =>
          typeof keychainStore.deleteAsync === 'function'
            ? Boolean(await keychainStore.deleteAsync(acct))
            : Boolean(keychainStore.delete?.(acct));

        const canKc = Boolean(config.useKeychain !== false && kcAvail);
        let nextPlaintext = false;
        let nextKeychain = false;
        const persistSecretField = async (val, kcAccount) => {
          const clean = typeof val === 'string' && val.trim() ? val.trim() : null;
          if (canKc) {
            if (!clean) {
              await kcDelete(kcAccount);
              return null;
            }
            const stored = await kcSet(kcAccount, clean);
            if (stored) {
              nextKeychain = true;
              return KEYCHAIN_REF;
            }
            nextPlaintext = true;
            return clean;
          }
          if (kcAvail) {
            await kcDelete(kcAccount);
          }
          if (clean) nextPlaintext = true;
          return clean;
        };

        const accountProfiles = [];
        for (const p of config.accountProfiles || []) {
          accountProfiles.push({
            ...p,
            cookie: await persistSecretField(p.cookie, `profile:${p.id}:secret`),
          });
        }
        const fingerprintEndpoints = [];
        for (const ep of config.fingerprintEndpoints || []) {
          fingerprintEndpoints.push({
            ...ep,
            apiKey: (await persistSecretField(ep.apiKey, `fingerprint:${ep.id}:apiKey`)) || '',
          });
        }

        const diskConfig = {
          ...config,
          cursorCookie: await persistSecretField(config.cursorCookie, 'config:cursorCookie'),
          claudeCookie: await persistSecretField(config.claudeCookie, 'config:claudeCookie'),
          webhookUrl: await persistSecretField(config.webhookUrl, 'config:webhookUrl'),
          webhookSecret: await persistSecretField(config.webhookSecret, 'config:webhookSecret'),
          accountProfiles,
          fingerprintEndpoints,
        };

        await mkdir(dirname(configPath), { recursive: true });
        const tmpPath = `${configPath}.tmp-${process.pid}-${Date.now()}-${randomUUID().slice(0, 8)}`;
        try {
          await writeFile(tmpPath, `${JSON.stringify(diskConfig, null, 2)}\n`, { mode: 0o600 });
          await chmod(tmpPath, 0o600);
          await rename(tmpPath, configPath);
          onSecretStorageUpdated?.({ hasPlaintextSecrets: nextPlaintext, hasKeychainSecrets: nextKeychain });
        } catch (err) {
          try {
            await unlink(tmpPath);
          } catch {}
          throw err;
        }
      });
    configWriteChain = run;
    return run;
  }

  return { persistConfig, persistConfigAsync };
}
