import { createHmac } from 'node:crypto';
import { formatDurationZh } from './quota-format.mjs';

export const DEFAULT_ALERT_CONFIG = {
  quotaWarningPct: 20,
  quotaCriticalPct: 5,
  budgetWarningPct: 80,
  budgetCriticalPct: 90,
  longContextTokens: 200_000,
  paceAlertEnabled: true,
  paceMinElapsedRatio: 0.15,
  paceMinDeficitPct: 10,
  quietHoursStart: null,
  quietHoursEnd: null,
};

export function normalizeAlertConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const clamp = (val, min, max, fallback) => {
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
  };
  const normHour = (val) => {
    if (val === null || val === undefined || val === '') return null;
    const n = Math.trunc(Number(val));
    if (!Number.isFinite(n) || n < 0 || n > 23) return null;
    return n;
  };
  const warnPct = clamp(src.quotaWarningPct, 1, 90, DEFAULT_ALERT_CONFIG.quotaWarningPct);
  const critPct = clamp(src.quotaCriticalPct, 0, Math.max(0, warnPct - 1), DEFAULT_ALERT_CONFIG.quotaCriticalPct);
  const budWarn = clamp(src.budgetWarningPct, 10, 99, DEFAULT_ALERT_CONFIG.budgetWarningPct);
  const budCrit = clamp(src.budgetCriticalPct, Math.min(99, budWarn + 1), 100, DEFAULT_ALERT_CONFIG.budgetCriticalPct);

  const quietStart = normHour(src.quietHoursStart);
  const quietEnd = normHour(src.quietHoursEnd);

  return {
    quotaWarningPct: warnPct,
    quotaCriticalPct: critPct,
    budgetWarningPct: budWarn,
    budgetCriticalPct: budCrit,
    longContextTokens: Math.round(clamp(src.longContextTokens, 10_000, 2_000_000, DEFAULT_ALERT_CONFIG.longContextTokens)),
    paceAlertEnabled: typeof src.paceAlertEnabled === 'boolean' ? src.paceAlertEnabled : DEFAULT_ALERT_CONFIG.paceAlertEnabled,
    paceMinElapsedRatio: clamp(src.paceMinElapsedRatio, 0.05, 0.9, DEFAULT_ALERT_CONFIG.paceMinElapsedRatio),
    paceMinDeficitPct: clamp(src.paceMinDeficitPct, 1, 50, DEFAULT_ALERT_CONFIG.paceMinDeficitPct),
    quietHoursStart: quietStart !== null && quietEnd !== null ? quietStart : null,
    quietHoursEnd: quietStart !== null && quietEnd !== null ? quietEnd : null,
  };
}

export function isWithinQuietHours(nowDate, startHour, endHour) {
  if (startHour === null || startHour === undefined || endHour === null || endHour === undefined) {
    return false;
  }
  const s = Math.trunc(Number(startHour));
  const e = Math.trunc(Number(endHour));
  if (!Number.isFinite(s) || !Number.isFinite(e) || s < 0 || s > 23 || e < 0 || e > 23 || s === e) {
    return false;
  }
  const hour = nowDate instanceof Date ? nowDate.getHours() : new Date(nowDate).getHours();
  if (s < e) {
    return hour >= s && hour < e;
  }
  // Midnight wrap e.g. 23 -> 8
  return hour >= s || hour < e;
}

export function validateWebhookUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (
      !host ||
      host === 'metadata.google.internal' ||
      host === 'metadata' ||
      host.startsWith('169.254.') ||
      host.startsWith('fe80:') ||
      host.startsWith('::ffff:169.254.') ||
      host.startsWith('::ffff:a9fe:')
    ) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

export function formatWebhookPayload(webhookUrl, event) {
  let host = '';
  let pathname = '';
  try {
    const u = new URL(webhookUrl);
    host = u.hostname.toLowerCase();
    pathname = u.pathname.toLowerCase();
  } catch {}

  const title = String(event?.title || 'Wick 提醒');
  const body = String(event?.body || '');
  const fullText = body ? `${title}\n${body}` : title;

  if (host.includes('open.feishu.cn') || host.includes('open.larksuite.com')) {
    return {
      msg_type: 'text',
      content: { text: fullText },
    };
  }
  if (host.includes('oapi.dingtalk.com')) {
    return {
      msgtype: 'text',
      text: { content: fullText },
    };
  }
  if (host.includes('hooks.slack.com')) {
    return {
      text: `*${title}*${body ? `\n${body}` : ''}`,
    };
  }
  if (host.includes('discord.com') || host.includes('discordapp.com')) {
    return {
      content: `**${title}**${body ? `\n${body}` : ''}`,
    };
  }
  if (host.includes('api.day.app') || pathname.endsWith('/push')) {
    return {
      title,
      body,
      group: 'Wick',
    };
  }
  return {
    source: 'ai-turn-meter',
    type: event?.type || 'alert',
    dedupeKey: event?.dedupeKey || null,
    title,
    body,
    timestampMs: event?.timestampMs || Date.now(),
  };
}

export async function sendWebhook(
  webhookUrl,
  event,
  { secret = null, timeoutMs = 5000, fetchImpl = fetch } = {}
) {
  const safeUrl = validateWebhookUrl(webhookUrl);
  if (!safeUrl) {
    return { ok: false, status: null, error: '无效的 Webhook URL（仅支持 http/https）' };
  }
  const payload = formatWebhookPayload(safeUrl, event);
  const trimmedSecret = typeof secret === 'string' && secret.trim() ? secret.trim() : '';
  if (trimmedSecret) {
    try {
      const host = new URL(safeUrl).hostname.toLowerCase();
      if (host.includes('open.feishu.cn') || host.includes('open.larksuite.com')) {
        const tsSec = String(Math.floor(Date.now() / 1000));
        const feishuSign = createHmac('sha256', `${tsSec}\n${trimmedSecret}`).update('').digest('base64');
        payload.timestamp = tsSec;
        payload.sign = feishuSign;
      }
    } catch {}
  }
  const rawBody = JSON.stringify(payload);
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'User-Agent': 'ai-turn-meter',
  };
  if (trimmedSecret) {
    const sig = createHmac('sha256', trimmedSecret).update(rawBody).digest('hex');
    headers['X-ATM-Signature'] = `sha256=${sig}`;
  }
  try {
    const res = await fetchImpl(safeUrl, {
      method: 'POST',
      headers,
      body: rawBody,
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      return { ok: false, status: res.status, error: `HTTP ${res.status}` };
    }
    return { ok: true, status: res.status, error: null };
  } catch (err) {
    return { ok: false, status: null, error: err?.message || 'Webhook 请求失败' };
  }
}

export function createAlertDispatcher({
  cooldownMs = 30 * 60_000,
  fetchImpl = fetch,
  toolLabels = {},
} = {}) {
  let baselineSeeded = false;
  const lastRemainingByWindow = new Map();
  const alertedTiersByWindow = new Map();
  const alertedBudgetTiers = new Map();
  const lastSentAtByKey = new Map();

  function reset() {
    baselineSeeded = false;
    lastRemainingByWindow.clear();
    alertedTiersByWindow.clear();
    alertedBudgetTiers.clear();
    lastSentAtByKey.clear();
  }

  function shouldEmit(dedupeKey, nowMs) {
    const prev = lastSentAtByKey.get(dedupeKey);
    if (prev !== undefined && nowMs - prev < cooldownMs) return false;
    if (lastSentAtByKey.size >= 500) {
      const oldest = Array.from(lastSentAtByKey.entries()).sort((a, b) => a[1] - b[1]).slice(0, 100);
      for (const [k] of oldest) lastSentAtByKey.delete(k);
    }
    lastSentAtByKey.set(dedupeKey, nowMs);
    return true;
  }

  function evaluate({
    quotas = null,
    costBudgets = null,
    alertConfig = DEFAULT_ALERT_CONFIG,
    webhookUrl = null,
    webhookSecret = null,
    masterEnabled = true,
    enabledTools = null,
    nowMs = Date.now(),
  } = {}) {
    const cfg = normalizeAlertConfig(alertConfig);
    if (!masterEnabled) return [];

    const quotaEntries = [];
    if (quotas && typeof quotas === 'object') {
      for (const [toolKey, snap] of Object.entries(quotas)) {
        if (!snap || toolKey === 'all') continue;
        if (enabledTools && enabledTools[toolKey] === false) continue;
        const accounts = Array.isArray(snap.accounts) && snap.accounts.length > 0 ? snap.accounts : [snap];
        for (const acc of accounts) {
          if (!acc || acc.stale) continue;
          const accTag = acc.accountEmail || acc.id || 'default';
          const label = acc.label || acc.accountEmail || toolLabels[toolKey] || toolKey;
          for (const win of acc.quotaWindows || []) {
            if (typeof win?.remainingPct !== 'number' || !Number.isFinite(win.remainingPct)) continue;
            quotaEntries.push({
              windowKey: `${toolKey}:${accTag}:${win.id}`,
              toolKey,
              label: `${toolLabels[toolKey] || toolKey}${acc.accountEmail ? ` (${label})` : ''}`,
              win,
            });
          }
        }
      }
    }

    const seedBudget = (key, status) => {
      if (!status || !(status.limitUsd > 0)) return;
      const pct = (status.usedUsd / status.limitUsd) * 100;
      const tiers = new Set();
      if (pct >= cfg.budgetCriticalPct) {
        tiers.add('warning');
        tiers.add('critical');
      } else if (pct >= cfg.budgetWarningPct) {
        tiers.add('warning');
      }
      alertedBudgetTiers.set(key, tiers);
    };

    if (!baselineSeeded) {
      baselineSeeded = true;
      for (const item of quotaEntries) {
        lastRemainingByWindow.set(item.windowKey, item.win.remainingPct);
        const tiers = new Set();
        if (item.win.remainingPct <= cfg.quotaCriticalPct) {
          tiers.add('warning');
          tiers.add('critical');
        } else if (item.win.remainingPct <= cfg.quotaWarningPct) {
          tiers.add('warning');
        }
        alertedTiersByWindow.set(item.windowKey, tiers);
      }
      if (costBudgets) {
        seedBudget('global:daily', costBudgets.daily);
        seedBudget('global:weekly', costBudgets.weekly);
        seedBudget('global:monthly', costBudgets.monthly);
        if (costBudgets.byTool && typeof costBudgets.byTool === 'object') {
          for (const [tKey, tb] of Object.entries(costBudgets.byTool)) {
            seedBudget(`tool:${tKey}:daily`, tb?.daily);
            seedBudget(`tool:${tKey}:weekly`, tb?.weekly);
            seedBudget(`tool:${tKey}:monthly`, tb?.monthly);
          }
        }
      }
      return [];
    }

    const inQuietHours = isWithinQuietHours(new Date(nowMs), cfg.quietHoursStart, cfg.quietHoursEnd);
    const events = [];
    for (const item of quotaEntries) {
      const { windowKey, label, win } = item;
      const prev = lastRemainingByWindow.get(windowKey);
      lastRemainingByWindow.set(windowKey, win.remainingPct);

      if (prev !== undefined && prev < 50 && win.remainingPct >= 95) {
        alertedTiersByWindow.set(windowKey, new Set());
        if (!inQuietHours) {
          const dk = `quota-reset:${windowKey}`;
          if (shouldEmit(dk, nowMs)) {
            events.push({
              type: 'quota_reset',
              dedupeKey: dk,
              title: `${label} 配额已重置`,
              body: `${win.title} 已恢复至 ${Math.round(win.remainingPct)}%`,
              timestampMs: nowMs,
            });
          }
        }
        continue;
      }

      if (win.remainingPct > cfg.quotaWarningPct + 5) {
        alertedTiersByWindow.set(windowKey, new Set());
      }

      if (inQuietHours) continue;

      const tiers = alertedTiersByWindow.get(windowKey) || new Set();
      const resetSuffix = win.resetText ? `（${win.resetText}）` : '';

      if (win.remainingPct <= cfg.quotaCriticalPct) {
        if (!tiers.has('critical')) {
          tiers.add('warning');
          tiers.add('critical');
          alertedTiersByWindow.set(windowKey, tiers);
          const dk = `quota:${windowKey}:critical`;
          if (shouldEmit(dk, nowMs)) {
            events.push({
              type: 'quota_critical',
              dedupeKey: dk,
              title: `${label} 配额告急`,
              body: `${win.title} 仅剩 ${Math.round(win.remainingPct)}%${resetSuffix}`,
              timestampMs: nowMs,
            });
          }
        }
      } else if (win.remainingPct <= cfg.quotaWarningPct) {
        if (!tiers.has('warning')) {
          tiers.add('warning');
          alertedTiersByWindow.set(windowKey, tiers);
          const dk = `quota:${windowKey}:warning`;
          if (shouldEmit(dk, nowMs)) {
            events.push({
              type: 'quota_warning',
              dedupeKey: dk,
              title: `${label} 配额偏低`,
              body: `${win.title} 剩余 ${Math.round(win.remainingPct)}%${resetSuffix}`,
              timestampMs: nowMs,
            });
          }
        }
      } else if (
        cfg.paceAlertEnabled &&
        typeof win.pacePct === 'number' &&
        typeof win.runoutSec === 'number' &&
        win.runoutSec > 0 &&
        typeof win.windowSeconds === 'number' &&
        win.windowSeconds > 0 &&
        typeof win.resetAtMs === 'number' &&
        win.resetAtMs > nowMs
      ) {
        const timeLeftSec = (win.resetAtMs - nowMs) / 1000;
        const elapsedRatio = (win.windowSeconds - Math.min(win.windowSeconds, timeLeftSec)) / win.windowSeconds;
        const deficit = win.pacePct - win.remainingPct;
        if (elapsedRatio >= cfg.paceMinElapsedRatio && deficit >= cfg.paceMinDeficitPct && win.runoutSec < timeLeftSec) {
          const dk = `pace:${windowKey}`;
          if (shouldEmit(dk, nowMs)) {
            events.push({
              type: 'quota_pace',
              dedupeKey: dk,
              title: `${label} 消耗过快预警`,
              body: `${win.title} 剩余 ${Math.round(win.remainingPct)}%，按当前速率预计 ${formatDurationZh(win.runoutSec)} 后耗尽（早于重置）`,
              timestampMs: nowMs,
            });
          }
        }
      }
    }

    const checkBudget = (key, titlePrefix, status) => {
      if (!status || !(status.limitUsd > 0)) return;
      const pct = (status.usedUsd / status.limitUsd) * 100;
      if (pct < Math.max(0, cfg.budgetWarningPct - 10)) {
        alertedBudgetTiers.set(key, new Set());
        return;
      }
      if (inQuietHours) return;
      const tiers = alertedBudgetTiers.get(key) || new Set();
      if (pct >= cfg.budgetCriticalPct && !tiers.has('critical')) {
        tiers.add('warning');
        tiers.add('critical');
        alertedBudgetTiers.set(key, tiers);
        const dk = `budget:${key}:critical`;
        if (shouldEmit(dk, nowMs)) {
          events.push({
            type: 'budget_critical',
            dedupeKey: dk,
            title: `${titlePrefix} 预算即将耗尽`,
            body: `已用 $${status.usedUsd.toFixed(2)} / $${status.limitUsd.toFixed(2)}（${Math.round(pct)}%）`,
            timestampMs: nowMs,
          });
        }
      } else if (pct >= cfg.budgetWarningPct && !tiers.has('warning')) {
        tiers.add('warning');
        alertedBudgetTiers.set(key, tiers);
        const dk = `budget:${key}:warning`;
        if (shouldEmit(dk, nowMs)) {
          events.push({
            type: 'budget_warning',
            dedupeKey: dk,
            title: `${titlePrefix} 预算预警`,
            body: `已用 $${status.usedUsd.toFixed(2)} / $${status.limitUsd.toFixed(2)}（${Math.round(pct)}%）`,
            timestampMs: nowMs,
          });
        }
      }
    };

    if (costBudgets) {
      checkBudget('global:daily', '今日总', costBudgets.daily);
      checkBudget('global:weekly', '本周总', costBudgets.weekly);
      checkBudget('global:monthly', '本月总', costBudgets.monthly);
      if (costBudgets.byTool && typeof costBudgets.byTool === 'object') {
        for (const [tKey, tb] of Object.entries(costBudgets.byTool)) {
          const tName = toolLabels[tKey] || tKey;
          checkBudget(`tool:${tKey}:daily`, `${tName} 今日`, tb?.daily);
          checkBudget(`tool:${tKey}:weekly`, `${tName} 本周`, tb?.weekly);
          checkBudget(`tool:${tKey}:monthly`, `${tName} 本月`, tb?.monthly);
        }
      }
    }

    if (events.length > 0 && webhookUrl && !inQuietHours) {
      for (const ev of events) {
        sendWebhook(webhookUrl, ev, { secret: webhookSecret, fetchImpl }).catch(() => {});
      }
    }
    return events;
  }

  return {
    reset,
    evaluate,
  };
}
