import { existsSync } from 'node:fs';
import { formatTokens, formatTps } from './format.mjs';
import { defaultDbPath, toLocalDateKey } from './store/helpers.mjs';

export const DEFAULT_STANDALONE_FORMAT = 'AI {today_cost}/today | {turns} turns | out {out} | {quota}';
export const DEFAULT_CLAUDE_STDIN_FORMAT = '[{model}] ctx {ctx_pct} | ses {session_cost} | today {today_cost} | {quota}';

export async function readStdinJson(stream = process.stdin, timeoutMs = 120) {
  if (!stream || stream.isTTY) return null;
  return new Promise((resolve) => {
    let raw = '';
    let settled = false;
    const done = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stream.off?.('data', onData);
      stream.off?.('end', onEnd);
      stream.off?.('error', onErr);
      stream.pause?.();
      stream.unref?.();
      resolve(val);
    };
    const onData = (chunk) => {
      raw += String(chunk || '');
      if (raw.length > 512 * 1024) done(null);
    };
    const onEnd = () => {
      const trimmed = raw.trim();
      if (!trimmed) return done(null);
      try {
        const parsed = JSON.parse(trimmed);
        done(parsed && typeof parsed === 'object' ? parsed : null);
      } catch {
        done(null);
      }
    };
    const onErr = () => done(null);
    const timer = setTimeout(() => {
      if (raw.trim()) onEnd();
      else done(null);
    }, timeoutMs);
    timer.unref?.();
    stream.setEncoding?.('utf8');
    stream.on?.('data', onData);
    stream.once?.('end', onEnd);
    stream.once?.('error', onErr);
    stream.resume?.();
  });
}

function fmtMoney(val) {
  if (typeof val !== 'number' || !Number.isFinite(val)) return '';
  if (val > 0 && val < 0.01) return `$${val.toFixed(4)}`;
  return `$${val.toFixed(2)}`;
}

function collapseStatuslineSegments(rendered) {
  const cleaned = String(rendered || '')
    .replace(/\[\s*\]/g, '')
    .split('|')
    .map((seg) => seg.trim())
    .filter((seg) => seg.length > 0 && !/^(ctx|ses|today|out|in|tps)\s*$/i.test(seg));
  return cleaned.join(' | ');
}

export function renderStatusline({
  stdinData = null,
  usage = null,
  latestTurn = null,
  format = null,
  tool = null,
} = {}) {
  const hasStdin = Boolean(stdinData && typeof stdinData === 'object');
  const template =
    typeof format === 'string' && format.trim()
      ? format.trim()
      : hasStdin
        ? DEFAULT_CLAUDE_STDIN_FORMAT
        : DEFAULT_STANDALONE_FORMAT;

  const totals = usage?.today || usage?.totals || {};
  const todayCostNum = totals?.estimatedCostUsd;
  const turnsCount = totals?.turnCount ?? 0;
  const outTokens = totals?.outputTokens ?? 0;
  const inTokens = totals?.totalInputTokens ?? 0;

  const targetCard =
    (tool && tool !== 'all' ? usage?.cards?.[tool] : null) ||
    (hasStdin ? usage?.cards?.claude : null) ||
    usage?.cards?.all ||
    null;

  const firstWin = Array.isArray(targetCard?.quotaWindows) ? targetCard.quotaWindows[0] : null;
  const win5h =
    (Array.isArray(targetCard?.quotaWindows)
      ? targetCard.quotaWindows.find((w) => w.windowKind === '5h')
      : null) || firstWin;

  let quotaPct = firstWin && Number.isFinite(firstWin.remainingPct) ? firstWin.remainingPct : null;
  let quota5hPct = win5h && Number.isFinite(win5h.remainingPct) ? win5h.remainingPct : null;
  if (quota5hPct === null && typeof stdinData?.rate_limits?.five_hour?.used_percentage === 'number') {
    quota5hPct = Math.max(0, Math.min(100, 100 - stdinData.rate_limits.five_hour.used_percentage));
  }
  if (quotaPct === null) quotaPct = quota5hPct;

  const ctxPctRaw = stdinData?.context_window?.used_percentage;
  const ctxUsedTok = stdinData?.context_window?.used_tokens;
  const ctxTotalTok = stdinData?.context_window?.total_tokens;

  const modelName =
    stdinData?.model?.display_name ||
    stdinData?.model?.id ||
    latestTurn?.model ||
    targetCard?.topModel ||
    '';
  const sessionCost =
    typeof stdinData?.cost?.total_cost_usd === 'number'
      ? fmtMoney(stdinData.cost.total_cost_usd)
      : '';
  const todayCost =
    typeof todayCostNum === 'number' && Number.isFinite(todayCostNum)
      ? fmtMoney(todayCostNum)
      : hasStdin
        ? ''
        : '$-';
  const ctxPctText =
    typeof ctxPctRaw === 'number' && Number.isFinite(ctxPctRaw)
      ? `${Math.round(ctxPctRaw)}%`
      : '';
  const ctxText =
    typeof ctxUsedTok === 'number' && typeof ctxTotalTok === 'number' && ctxTotalTok > 0
      ? `${formatTokens(ctxUsedTok)}/${formatTokens(ctxTotalTok)}`
      : ctxPctText;
  const tpsVal = latestTurn?.tps;
  const tpsText = typeof tpsVal === 'number' && Number.isFinite(tpsVal) && tpsVal > 0 ? formatTps(tpsVal) : '';
  const quotaText = quotaPct !== null ? `${Math.round(quotaPct)}% left` : '';
  const quota5hText = quota5hPct !== null ? `${Math.round(quota5hPct)}% left` : '';
  const branchText = stdinData?.workspace?.git_worktree || '';

  const vars = {
    model: String(modelName || ''),
    ctx: ctxText,
    ctx_pct: ctxPctText,
    session_cost: sessionCost,
    today_cost: todayCost,
    turns: String(turnsCount),
    out: formatTokens(outTokens),
    in: formatTokens(inTokens),
    tps: tpsText,
    quota: quotaText,
    quota_5h: quota5hText,
    branch: String(branchText || ''),
    tool: tool && tool !== 'all' ? tool : hasStdin ? 'claude' : 'all',
  };

  let out = template.replace(/\{([a-z0-9_]+)\}/gi, (_, key) => {
    const k = key.toLowerCase();
    return Object.prototype.hasOwnProperty.call(vars, k) ? vars[k] : '';
  });
  out = collapseStatuslineSegments(out);
  return {
    text: out,
    vars,
    quotaRemainingPct: quotaPct,
    todayCostUsd: typeof todayCostNum === 'number' ? todayCostNum : null,
    turns: turnsCount,
    outputTokens: outTokens,
  };
}

export async function readStatuslineFastOffline(
  dbPath = defaultDbPath(),
  { nowMs = Date.now() } = {}
) {
  if (!dbPath || (dbPath !== ':memory:' && !existsSync(dbPath))) return null;
  let db = null;
  try {
    const { DatabaseSync } = await import('node:sqlite');
    db = new DatabaseSync(dbPath, { readOnly: true });
    const unmat = db.prepare(`SELECT 1 FROM turns WHERE local_day = '' LIMIT 1`).get();
    if (unmat) return null;
    const localDay = toLocalDateKey(nowMs);
    const agg = db
      .prepare(
        `SELECT
           COALESCE(SUM(turn_count), 0) AS turn_count,
           COALESCE(SUM(total_input_tokens), 0) AS total_input_tokens,
           COALESCE(SUM(output_tokens), 0) AS output_tokens,
           COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
           COALESCE(SUM(cost_usd_sum), 0.0) AS cost_usd_sum,
           COALESCE(SUM(priced_turn_count), 0) AS priced_turn_count,
           COALESCE(SUM(tps_output_sum), 0.0) AS tps_output_sum,
           COALESCE(SUM(tps_duration_sec_sum), 0.0) AS tps_duration_sec_sum
         FROM daily_rollup
         WHERE local_day = ? AND model NOT LIKE 'grok-bot%'`
      )
      .get(localDay);

    const turnCount = Number(agg?.turn_count) || 0;
    const totalInputTokens = Number(agg?.total_input_tokens) || 0;
    const outputTokens = Number(agg?.output_tokens) || 0;
    const cacheReadTokens = Number(agg?.cache_read_tokens) || 0;
    const pricedTurnCount = Number(agg?.priced_turn_count) || 0;
    const tpsOut = Number(agg?.tps_output_sum) || 0;
    const tpsDur = Number(agg?.tps_duration_sec_sum) || 0;

    const latestRow = db
      .prepare(
        `SELECT tool, model, tps, total_input_tokens, output_tokens, cache_rate_pct,
                cached_cost_usd, cached_cost_priced, completed_at_ms
         FROM turns
         WHERE host != 'cursor-cloud' AND (model IS NULL OR model NOT LIKE 'grok-bot%')
         ORDER BY completed_at_ms DESC
         LIMIT 1`
      )
      .get();

    const latestTurn = latestRow
      ? {
          tool: latestRow.tool,
          model: latestRow.model,
          tps: latestRow.tps ?? null,
          totalInputTokens: Number(latestRow.total_input_tokens) || 0,
          outputTokens: Number(latestRow.output_tokens) || 0,
          cacheRatePct: latestRow.cache_rate_pct ?? null,
          estimatedCostUsd:
            Number(latestRow.cached_cost_priced) === 1
              ? Number((Number(latestRow.cached_cost_usd) || 0).toFixed(4))
              : null,
          completedAtMs: Number(latestRow.completed_at_ms) || 0,
        }
      : null;

    return {
      usage: {
        totals: {
          turnCount,
          totalInputTokens,
          outputTokens,
          totalTokens: totalInputTokens + outputTokens,
          estimatedCostUsd:
            turnCount === 0
              ? 0
              : pricedTurnCount > 0
                ? Number((Number(agg?.cost_usd_sum) || 0).toFixed(4))
                : null,
          cacheRatePct:
            totalInputTokens > 0
              ? Number(Math.min(100, Math.max(0, (cacheReadTokens / totalInputTokens) * 100)).toFixed(1))
              : null,
          avgTps:
            tpsOut > 0 && tpsDur > 0 ? Number((tpsOut / tpsDur).toFixed(1)) : null,
        },
      },
      latestTurn,
    };
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {}
  }
}
