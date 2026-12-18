import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { normalizeAlertConfig, sendWebhook, validateWebhookUrl } from '../alerts.mjs';
import { defaultStateDir } from '../auth.mjs';
import { isExternalProviderKey } from '../external-providers.mjs';
import { inspectClaudeStatusline, installClaudeStatusline, uninstallClaudeStatusline } from '../installer.mjs';
import { ACCOUNT_RE } from '../keychain.mjs';
import { normalizeProxyUrl } from '../net.mjs';
import { writeCustomPricingTemplateIfMissing } from '../pricing.mjs';
import { refreshPricingFeedNow } from '../pricing-feed.mjs';
import { fetchClaudeQuota, getAllQuotas } from '../quota.mjs';
import { TOOL_KEYS } from '../tools.mjs';

export function handleConfigRequest(req, res, url, ctx) {
  const {
    store,
    config,
    keychainStore,
    persistConfigAsync,
    broadcast,
    currentPublicConfig,
    currentPricingMeta,
    claudePluginHomeDir,
    normalizeToolParam,
  } = ctx;

  if (req.method === 'GET' && url.pathname === '/v1/config') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(currentPublicConfig()));
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/v1/pricing') {
    const pricingBody = JSON.stringify({
      ...currentPricingMeta(),
      customPricingPath: store.customPricingPath || null,
      customPricingExists: Boolean(store.customPricingPath && existsSync(store.customPricingPath)),
      unpricedModels: store.getUnpricedModels({ limit: 30 }),
    });
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(pricingBody);
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/v1/claude/statusline') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(inspectClaudeStatusline({ homeDir: claudePluginHomeDir })));
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/v1/accounts') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        profiles: currentPublicConfig().accountProfiles,
        cached: store.listAccountQuotas(),
      })
    );
    return true;
  }

  if (req.method === 'DELETE' && url.pathname === '/v1/accounts') {
    const id = url.searchParams.get('id') || '';
    const tool = normalizeToolParam(url.searchParams.get('tool'));
    const accountKey = url.searchParams.get('accountKey') || '';
    (async () => {
      let deleted = false;
      if (id) {
        const prevLen = (config.accountProfiles || []).length;
        config.accountProfiles = (config.accountProfiles || []).filter((p) => p.id !== id);
        if (config.accountProfiles.length < prevLen) {
          deleted = true;
          if (typeof keychainStore.isAvailableAsync === 'function' ? await keychainStore.isAvailableAsync() : keychainStore.isAvailable()) {
            if (typeof keychainStore.deleteAsync === 'function') await keychainStore.deleteAsync(`profile:${id}:secret`);
            else keychainStore.delete(`profile:${id}:secret`);
          }
          await persistConfigAsync();
        }
      }
      if (tool && accountKey) {
        if (store.deleteAccountQuota(tool, accountKey)) deleted = true;
      }
      broadcast('state', { ...store.getState(20, config.tools), config: currentPublicConfig() });
      if (!res.headersSent) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, deleted, profiles: currentPublicConfig().accountProfiles, cached: store.listAccountQuotas() }));
      }
    })().catch((err) => {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err?.message || 'failed to delete account' }));
      }
    });
    return true;
  }

  return false;
}

export function handleConfigPost(req, res, url, payload, ctx) {
  const {
    store,
    config,
    externalProviders,
    persistConfigAsync,
    broadcast,
    currentPublicConfig,
    currentPricingMeta,
    quotaOptions,
    reconcileAndRecordQuotas,
    triggerCursorHistorySync,
    rescheduleQuotaPollTimer,
    syncCursorQuota,
    nowFn,
    enableQuotaProbe,
    hookStateDir,
    claudePluginHomeDir,
    normalizeToolParam,
    isInlineEnabled,
    setClaudeLocalCreds,
    applyConfigPostSideEffects,
  } = ctx;

  if (url.pathname === '/v1/cursor/sync-local') {
    const safeStoragePasswords = Array.isArray(payload?.passwords)
      ? payload.passwords.filter((p) => typeof p === 'string' && p.length > 0)
      : [];
    syncCursorQuota(nowFn(), {
      allowNetwork: true,
      cursorCookie: null,
      safeStoragePasswords,
    })
      .then(async (q) => {
        if (q?.resolvedCookieHeader) {
          config.cursorCookie = q.resolvedCookieHeader;
          await persistConfigAsync();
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
    return true;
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
      return true;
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
          await persistConfigAsync();
          const pubCfg = currentPublicConfig();
          broadcast('state', { ...store.getState(20, config.tools), config: pubCfg });
        }
        if (q?._ok) {
          if (safeStoragePasswords.length > 0 || cliCredentialsList.length > 0) {
            // Without this, an OAuth success (which yields no cookie to persist) would be
            // lost on the very next refresh unless the keychain item was set to "Always Allow".
            setClaudeLocalCreds({ passwords: safeStoragePasswords, cliCredentials: cliCredentialsList });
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
    return true;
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
    return true;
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
      return true;
    }
    sendWebhook(
      targetUrl,
      {
        type: 'test',
        dedupeKey: `test:${Date.now()}`,
        title: 'Wick 测试通知',
        body: '这是一条来自 Wick 的 Webhook 连通性测试消息。',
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
    return true;
  }

  if (url.pathname === '/v1/accounts') {
    const tool = normalizeToolParam(payload?.tool);
    if (!tool) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '缺少 tool 参数' }));
      return true;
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
    const needsConfigPersist = Boolean(
      payload?.id || payload?.geminiRoot || payload?.codexHome || payload?.cookie || payload?.email || label
    );
    if (needsConfigPersist) {
      const id =
        typeof payload?.id === 'string' && payload.id.trim()
          ? payload.id.trim()
          : `acc-${randomUUID().slice(0, 8)}`;
      if (!ACCOUNT_RE.test(id) || id.length > 96) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: '账号 ID 格式无效' }));
        return true;
      }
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
    }
    (needsConfigPersist ? persistConfigAsync() : Promise.resolve())
      .then(() => {
        if (enableQuotaProbe) {
          getAllQuotas(nowFn(), quotaOptions({ forceRefresh: true }))
            .then((q) => reconcileAndRecordQuotas(q, nowFn()))
            .catch(() => {});
        }
        broadcast('state', { ...store.getState(20, config.tools), config: currentPublicConfig() });
        if (!res.headersSent) {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(
            JSON.stringify({
              ok: true,
              profiles: currentPublicConfig().accountProfiles,
              cached: store.listAccountQuotas(),
            })
          );
        }
      })
      .catch((err) => {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: err?.message || '保存账号配置失败' }));
        }
      });
    return true;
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
    return true;
  }

  if (url.pathname === '/v1/pricing/init-custom') {
    const initRes = writeCustomPricingTemplateIfMissing(store.customPricingPath);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, created: initRes.created, path: initRes.path }));
    return true;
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
            return true;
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
        return true;
      }
    }
    let nextWebhookUrl = undefined;
    if (payload?.webhookUrl !== undefined) {
      if (payload.webhookUrl === null || payload.webhookUrl === '') {
        nextWebhookUrl = null;
      } else {
        const validUrl = validateWebhookUrl(payload.webhookUrl);
        if (!validUrl) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: 'Webhook URL 格式无效（仅支持 http/https 且不可为元数据地址）' }));
          return true;
        }
        nextWebhookUrl = validUrl;
      }
    }
    const prevInline = Object.fromEntries(TOOL_KEYS.map((k) => [k, isInlineEnabled(k)]));
    const prevTools = { ...config.tools };
    const prevEnabled = config.enabled;
    const prevQuotaRefreshSecs = config.quotaRefreshSecs ?? null;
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
          setClaudeLocalCreds({ passwords: [], cliCredentials: [] });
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
    if (nextWebhookUrl !== undefined) {
      config.webhookUrl = nextWebhookUrl;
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
    persistConfigAsync()
      .then(() => {
        if ((config.quotaRefreshSecs ?? null) !== prevQuotaRefreshSecs) {
          rescheduleQuotaPollTimer();
        }
        const { pubCfg, claudePluginSummary } = applyConfigPostSideEffects({
          payload,
          prevInline,
          prevTools,
          prevEnabled,
          refreshQuota,
        });
        if (!res.headersSent) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              ok: true,
              config: pubCfg,
              ...(claudePluginSummary ? { claudePlugin: claudePluginSummary } : {}),
            })
          );
        }
      })
      .catch((err) => {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: err?.message || '保存配置失败' }));
        }
      });
    return true;
  }

  return false;
}
