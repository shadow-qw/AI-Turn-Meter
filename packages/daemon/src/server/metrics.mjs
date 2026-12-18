import { assembleAllQuotas } from '../quota.mjs';
import { formatDurationZh } from '../quota-format.mjs';
import { QUOTA_TOOL_KEYS } from '../tools.mjs';

export function computeCostBudgets({ store, config, nowMs }) {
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

export function computeUsageRoi({ config, usageSummary }) {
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

export function computeReceiptRoi({ config, receipt }) {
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

export function refreshCachedWindowsTime(windows, nowMs) {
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

export function reconcileAndRecordQuotas({
  quotas,
  nowMs,
  persist = true,
  config,
  store,
  alertDispatcher,
  onQuotasUpdated = null,
}) {
  if (!quotas || typeof quotas !== 'object') return quotas;
  const snapEntries = [];
  const nextRaw = { ...quotas };
  let mutatedAccounts = false;
  const profileLabelByKey = new Map();
  for (const p of config.accountProfiles || []) {
    if (p?.label && p?.email) profileLabelByKey.set(`${p.tool}:${p.email.toLowerCase()}`, p.label);
    if (p?.label && p?.id) profileLabelByKey.set(`${p.tool}:${p.id}`, p.label);
  }

  for (const toolKey of QUOTA_TOOL_KEYS) {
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
      if (persist && (acc.accountEmail || (acc.quotaWindows && acc.quotaWindows.length > 0))) {
        try {
          store.upsertAccountQuota(toolKey, accKey, payload, nowMs);
        } catch {}
      }
      if (persist && !acc.stale) {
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

  if (persist && snapEntries.length > 0) {
    try {
      store.recordQuotaSnapshots(snapEntries, nowMs);
    } catch {}
  }

  const resultQuotas = mutatedAccounts ? assembleAllQuotas(nextRaw, config.tools) : quotas;
  onQuotasUpdated?.(resultQuotas, nowMs);
  if (persist) {
    try {
      const budgets = computeCostBudgets({ store, config, nowMs });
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
  }
  return resultQuotas;
}
