import { join } from 'node:path';
import { homedir } from 'node:os';
import { normalizeFsPath } from '../auth.mjs';
import { estimateTurnCost, sanitizeUsageBuckets } from '../pricing.mjs';

export const CARD_WINDOW_TITLES = ['当前窗口', '上一窗口', '2 个窗口前', '3 个窗口前'];
export const UNBOUND_WORKSPACE_LABEL = '未关联工作区';
export const ACTIVE_SESSION_WINDOW_MS = 90_000;
export const RECENT_SESSIONS_CACHE_TTL_MS = 600_000;
export const RECENT_TURNS_CACHE_MAX_ENTRIES = 32;
export const RECENT_TURNS_CACHE_MAX_ROWS = 200;
export const TURNS_BY_UID_CACHE_MAX_ENTRIES = 16;
export const TURNS_BY_UID_CACHE_MAX_ROWS = 500;
export const ROLLUP_SCHEMA_REV = '2';

/**
 * Revision of what the session-file adapters extract per turn. Bump it whenever a parser starts
 * producing data that historical files must be re-parsed for (e.g. usage buckets); every file
 * ingested under an older revision is then re-parsed once on the next scan.
 */
export const INGEST_PARSER_REV = 5;

export const STATS_MODEL_SQL = "(model IS NULL OR model NOT LIKE 'grok-bot%')";

export function currentTzSig() {
  let tz = '';
  try {
    tz = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
  } catch {}
  return `${process.env.TZ || ''}|${tz}|${new Date(2025, 0, 1).getTimezoneOffset()}|${new Date(2025, 6, 1).getTimezoneOffset()}`;
}

export function buildEnabledToolsKey(enabledTools) {
  if (!enabledTools || typeof enabledTools !== 'object') return '';
  return Object.entries(enabledTools)
    .filter(([, enabled]) => enabled === false)
    .map(([k]) => k)
    .sort()
    .join(',');
}

export function getBoundedCache(map, key) {
  if (!map.has(key)) return undefined;
  const val = map.get(key);
  map.delete(key);
  map.set(key, val);
  return val;
}

export function setBoundedCache(map, key, val, maxSize = 16) {
  if (map.has(key)) map.delete(key);
  while (map.size >= maxSize) {
    const oldest = map.keys().next().value;
    map.delete(oldest);
  }
  map.set(key, val);
}

export function startOfLocalDayMs(nowMs = Date.now()) {
  const d = new Date(nowMs);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

export function shiftLocalDayStartMs(nowMs, deltaDays) {
  const d = new Date(nowMs);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + deltaDays).getTime();
}

export function toLocalDateKey(ms) {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function toZhMonthDay(ms) {
  const d = new Date(ms);
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}

export function formatZhRange(startMs, endMs) {
  const fmt = (ms) => {
    const d = new Date(ms);
    const m = d.getMonth() + 1;
    const day = d.getDate();
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    return `${m}月${day}日 ${hh}:${mm}`;
  };
  return `${fmt(startMs)} – ${fmt(endMs)}`;
}

export function normalizeWorkspacePath(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  return trimmed.length > 1 ? trimmed.replace(/\/+$/, '') : trimmed;
}

export function workspaceBasename(workspacePath) {
  const normalized = normalizeWorkspacePath(workspacePath);
  if (!normalized) return null;
  return normalized.split('/').filter(Boolean).pop() || normalized;
}

export function truncateSessionTitle(raw, maxLen = 60) {
  if (typeof raw !== 'string') return null;
  const clean = raw.replace(/\s+/g, ' ').trim();
  if (!clean) return null;
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

export function shortSessionId(sessionId) {
  const s = String(sessionId || '').trim();
  if (!s) return 'session';
  return s.length > 12 ? s.slice(0, 8) : s;
}

export function bucketsHaveNamedModel(buckets) {
  return (
    Array.isArray(buckets) &&
    buckets.some((b) => typeof b?.m === 'string' && b.m.trim() && b.m.trim().toLowerCase() !== 'unknown')
  );
}

// Cursor Grok Bot automation traffic (grok-bot-default/cua/automation) is machine-generated
// background churn rather than user-initiated usage; statistics exclude it while raw history
// and search keep the full record.
export function isStatsExcludedModel(model) {
  return typeof model === 'string' && model.toLowerCase().startsWith('grok-bot');
}

export function createUsageAccumulator() {
  return {
    turnCount: 0,
    callCount: 0,
    totalInputTokens: 0,
    uncachedInputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    tpsOutputSum: 0,
    tpsDurationSecSum: 0,
    estimatedCostUsd: 0,
    cacheSavingsUsd: 0,
    pricedTurnCount: 0,
    unpricedTurnCount: 0,
  };
}

export function resolveTimedOutputTokens(row, out) {
  const raw = row?.timed_output_tokens;
  if (raw === null || raw === undefined || raw === '') return out;
  const num = Number(raw);
  return Number.isFinite(num) && num >= 0 ? Math.min(out, num) : out;
}

export function addTurnToAccumulator(acc, row, customRates) {
  const totalIn = Number(row.total_input_tokens) || 0;
  const uncachedIn = Number(row.uncached_input_tokens) || 0;
  const cacheRead = Number(row.cache_read_tokens) || 0;
  const cacheWrite = Number(row.cache_write_tokens) || 0;
  const out = Number(row.output_tokens) || 0;
  const thinking = Number(row.thinking_tokens) || 0;
  const calls = Math.max(1, Number(row.call_count) || 1);
  const tps = typeof row.tps === 'number' && Number.isFinite(row.tps) && row.tps > 0 ? row.tps : null;
  const timedOut = resolveTimedOutputTokens(row, out);

  acc.turnCount += 1;
  acc.callCount += calls;
  acc.totalInputTokens += totalIn;
  acc.uncachedInputTokens += uncachedIn;
  acc.cacheReadTokens += cacheRead;
  acc.cacheWriteTokens += cacheWrite;
  acc.outputTokens += out;
  acc.thinkingTokens += thinking;
  if (tps !== null && timedOut > 0) {
    acc.tpsOutputSum += timedOut;
    acc.tpsDurationSecSum += timedOut / tps;
  }

  const cost = estimateTurnCost(
    {
      host: row.host,
      model: row.model,
      completedAtMs: row.completed_at_ms,
      totalInputTokens: totalIn,
      uncachedInputTokens: uncachedIn,
      cacheReadTokens: cacheRead,
      cacheWriteTokens: cacheWrite,
      outputTokens: out,
      callCount: calls,
      explicitCostUsd: row.explicit_cost_usd,
      usageBuckets: sanitizeUsageBuckets(row.usage_buckets_json),
      serviceTier: row.service_tier ?? null,
    },
    customRates
  );
  if (cost.priced && cost.costUsd !== null) {
    acc.pricedTurnCount += 1;
    acc.estimatedCostUsd += cost.costUsd;
    acc.cacheSavingsUsd += cost.savingsUsd || 0;
    if (cost.partial) acc.unpricedTurnCount += 1;
  } else {
    acc.unpricedTurnCount += 1;
  }
}

export function addCachedRowToAccumulator(acc, row) {
  const totalIn = Number(row.total_input_tokens) || 0;
  const uncachedIn = Number(row.uncached_input_tokens) || 0;
  const cacheRead = Number(row.cache_read_tokens) || 0;
  const cacheWrite = Number(row.cache_write_tokens) || 0;
  const out = Number(row.output_tokens) || 0;
  const thinking = Number(row.thinking_tokens) || 0;
  const calls = Math.max(1, Number(row.call_count) || 1);
  const tps = typeof row.tps === 'number' && Number.isFinite(row.tps) && row.tps > 0 ? row.tps : null;
  const timedOut = resolveTimedOutputTokens(row, out);

  acc.turnCount += 1;
  acc.callCount += calls;
  acc.totalInputTokens += totalIn;
  acc.uncachedInputTokens += uncachedIn;
  acc.cacheReadTokens += cacheRead;
  acc.cacheWriteTokens += cacheWrite;
  acc.outputTokens += out;
  acc.thinkingTokens += thinking;
  if (tps !== null && timedOut > 0) {
    acc.tpsOutputSum += timedOut;
    acc.tpsDurationSecSum += timedOut / tps;
  }

  if (Number(row.cached_cost_priced) === 1) {
    acc.pricedTurnCount += 1;
    acc.estimatedCostUsd += Number(row.cached_cost_usd) || 0;
    acc.cacheSavingsUsd += Number(row.cached_savings_usd) || 0;
    if (Number(row.cached_cost_partial) === 1) acc.unpricedTurnCount += 1;
  } else {
    acc.unpricedTurnCount += 1;
  }
}

export function addRollupToAccumulator(acc, r) {
  acc.turnCount += Number(r.turn_count) || 0;
  acc.callCount += Number(r.call_count) || 0;
  acc.totalInputTokens += Number(r.total_input_tokens) || 0;
  acc.uncachedInputTokens += Number(r.uncached_input_tokens) || 0;
  acc.cacheReadTokens += Number(r.cache_read_tokens) || 0;
  acc.cacheWriteTokens += Number(r.cache_write_tokens) || 0;
  acc.outputTokens += Number(r.output_tokens) || 0;
  acc.thinkingTokens += Number(r.thinking_tokens) || 0;
  acc.tpsOutputSum += Math.max(0, Number(r.tps_output_sum) || 0);
  acc.tpsDurationSecSum += Math.max(0, Number(r.tps_duration_sec_sum) || 0);
  acc.estimatedCostUsd += Math.max(0, Number(r.cost_usd_sum) || 0);
  acc.cacheSavingsUsd += Math.max(0, Number(r.savings_usd_sum) || 0);
  acc.pricedTurnCount += Number(r.priced_turn_count) || 0;
  acc.unpricedTurnCount += Number(r.unpriced_turn_count) || 0;
}

export function computeCachedCostFields(turnObj, customRates) {
  const cost = estimateTurnCost(turnObj, customRates);
  if (cost.priced && cost.costUsd !== null) {
    return {
      costUsd: cost.costUsd,
      savingsUsd: cost.savingsUsd || 0,
      priced: 1,
      partial: cost.partial ? 1 : 0,
    };
  }
  return { costUsd: 0, savingsUsd: 0, priced: 0, partial: 0 };
}

export function finalizeAccumulator(acc) {
  const totalTokens = acc.totalInputTokens + acc.outputTokens;
  const cacheRatePct =
    acc.totalInputTokens > 0
      ? Number(Math.min(100, Math.max(0, (acc.cacheReadTokens / acc.totalInputTokens) * 100)).toFixed(1))
      : null;
  const avgTps =
    acc.tpsOutputSum > 0 && acc.tpsDurationSecSum > 0
      ? Number((acc.tpsOutputSum / acc.tpsDurationSecSum).toFixed(1))
      : null;
  const estimatedCostUsd =
    acc.turnCount === 0
      ? 0
      : acc.pricedTurnCount > 0
        ? Number(acc.estimatedCostUsd.toFixed(4))
        : null;
  const cacheSavingsUsd =
    acc.turnCount === 0
      ? 0
      : acc.pricedTurnCount > 0
        ? Number(acc.cacheSavingsUsd.toFixed(4))
        : null;

  return {
    turnCount: Math.round(acc.turnCount),
    callCount: Math.round(acc.callCount),
    totalInputTokens: Math.round(acc.totalInputTokens),
    uncachedInputTokens: Math.round(acc.uncachedInputTokens),
    cacheReadTokens: Math.round(acc.cacheReadTokens),
    cacheWriteTokens: Math.round(acc.cacheWriteTokens),
    outputTokens: Math.round(acc.outputTokens),
    thinkingTokens: Math.round(acc.thinkingTokens),
    totalTokens: Math.round(totalTokens),
    cacheRatePct,
    avgTps,
    estimatedCostUsd,
    cacheSavingsUsd,
    pricedTurnCount: Math.round(acc.pricedTurnCount),
    unpricedTurnCount: Math.round(acc.unpricedTurnCount),
  };
}

export function defaultDbPath() {
  const envPath = normalizeFsPath(process.env.AI_TURN_METER_DB);
  return (
    envPath ||
    join(homedir(), '.local', 'share', 'ai-turn-meter', 'meter.db')
  );
}
