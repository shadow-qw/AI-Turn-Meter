import { processCursorHookPayload } from '../adapters/cursor.mjs';
import { CURSOR_EVENTS } from '../installer.mjs';
import { getAllQuotas } from '../quota.mjs';
import { renderReceiptAscii, renderReceiptSvg } from '../receipt.mjs';
import { TOOL_KEY_SET } from '../tools.mjs';

const CURSOR_EVENT_SET = new Set(CURSOR_EVENTS);

export function handleUsageRequest(req, res, url, ctx) {
  const {
    store,
    config,
    externalProviders,
    enableQuotaProbe,
    enableExternalProviders,
    nowFn,
    getSessionTitles,
    triggerCursorHistorySync,
    quotaOptions,
    reconcileAndRecordQuotas,
    computeCostBudgets,
    computeUsageRoi,
    computeReceiptRoi,
    currentPricingMeta,
    normalizeToolParam,
    getLastReconciledQuotas,
    isInlineEnabled,
  } = ctx;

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
    return true;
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
    return true;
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
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/v1/quota/history') {
    const tool = normalizeToolParam(url.searchParams.get('tool'));
    if (!tool) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'missing tool' }));
      return true;
    }
    const accountKey = url.searchParams.get('account') || null;
    const windowId = url.searchParams.get('windowId') || null;
    const hours = Number(url.searchParams.get('hours')) || 168;
    const data = store.getQuotaHistory({ tool, accountKey, windowId, hours, nowMs: nowFn() });
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(data));
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/v1/sessions/turns') {
    const tool = normalizeToolParam(url.searchParams.get('tool'));
    const sessionId = url.searchParams.get('sessionId') || '';
    if (!tool || !sessionId) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'missing tool or sessionId' }));
      return true;
    }
    const limit = Number(url.searchParams.get('limit')) || 200;
    const data = store.getSessionTurns({ tool, sessionId, limit });
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(data));
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/v1/analytics') {
    const rawDays = url.searchParams.get('days');
    const days = rawDays === 'all' || rawDays === '0' ? 0 : Number(rawDays) || 7;
    const tool = normalizeToolParam(url.searchParams.get('tool'));
    const data = store.getAnalytics({ days, tool, nowMs: nowFn() });
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(data));
    return true;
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
      return true;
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
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/v1/statusline') {
    const nowMs = nowFn();
    const rawDays = url.searchParams.get('days');
    const parsedDays = Number(rawDays);
    const days =
      rawDays === 'all' || rawDays === '0'
        ? 0
        : rawDays && Number.isFinite(parsedDays) && parsedDays > 0
          ? Math.min(36500, Math.max(1, Math.round(parsedDays)))
          : 1;
    const tool = normalizeToolParam(url.searchParams.get('tool'));
    const quotasByTool = getLastReconciledQuotas();
    const usageSummary = store.getUsageSummary({
      days,
      tool,
      nowMs,
      quotasByTool,
      enabledTools: config.tools,
      sessionTitles: getSessionTitles(false),
    });
    const stateSnap = store.getState(1, config.tools);
    const latestTurn = stateSnap?.recent?.[0] || null;
    const costBudgets = computeCostBudgets(nowMs);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        usage: {
          ...usageSummary,
          ...(costBudgets ? { costBudgets } : {}),
        },
        latestTurn,
        generatedAtMs: nowMs,
      })
    );
    return true;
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
    const includeQuotas = !['0', 'false'].includes((url.searchParams.get('quotas') || '').trim().toLowerCase());
    if (forceRefresh && includeQuotas) {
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
      const [quotasByTool, externalData] = includeQuotas
        ? await Promise.all([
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
          ])
        : [null, null];
      const rawQuotas = quotasByTool?.value ?? quotasByTool;
      const reconciledQuotas = rawQuotas ? reconcileAndRecordQuotas(rawQuotas, nowMs, { persist: forceRefresh }) : null;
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
    return true;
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
        return true;
      }
      if (format === 'svg') {
        res.writeHead(200, {
          'Content-Type': 'image/svg+xml; charset=utf-8',
          'Content-Security-Policy': 'sandbox',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(renderReceiptSvg(receipt, { theme, currency, usdToCny, hideProjects, punchlineIndex, metric }));
        return true;
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ...receipt, pricing: currentPricingMeta() }));
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: err?.message || 'receipt generation failed' }));
      }
    }
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/v1/match') {
    const tool = url.searchParams.get('tool') || null;
    const workspacePath = url.searchParams.get('workspace') || null;
    const workspaceHash = url.searchParams.get('workspaceHash') || null;
    if (!isInlineEnabled(tool)) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ turn: null, disabled: true }));
      return true;
    }
    const turn = store.getMatchForIde({ tool, workspacePath, workspaceHash });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ turn }));
    return true;
  }

  return false;
}

export function handleUsagePost(req, res, url, payload, ctx) {
  const { store, hookStateDir, isToolEnabled, onTurnsChanged } = ctx;

  if (url.pathname !== '/v1/ingest' && url.pathname !== '/v1/ingest/cursor-hook') {
    return false;
  }

  if (url.pathname === '/v1/ingest' && (Array.isArray(payload) || Array.isArray(payload?.turns))) {
    const rawTurns = Array.isArray(payload) ? payload : payload.turns;
    if (rawTurns.length > 500) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'batch exceeds 500 turns limit' }));
      return true;
    }
    const isValidExplicitCost = (v) =>
      v === undefined || v === null || (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 10_000);
    for (const t of rawTurns) {
      if (t && typeof t === 'object' && t.tool !== undefined && !TOOL_KEY_SET.has(t.tool)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: `unsupported tool: ${String(t.tool)}` }));
        return true;
      }
      if (t && typeof t === 'object' && !isValidExplicitCost(t.explicitCostUsd)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'invalid explicitCostUsd' }));
        return true;
      }
    }
    const validTurns = rawTurns.filter(
      (t) =>
        t &&
        typeof t === 'object' &&
        t.turnUid &&
        t.tool &&
        TOOL_KEY_SET.has(t.tool) &&
        t.sessionId &&
        t.turnId &&
        isToolEnabled(t.tool)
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
    return true;
  }

  let turn = payload;
  if (url.pathname === '/v1/ingest/cursor-hook') {
    const evName = payload?.hook_event_name || payload?.event;
    if (typeof evName !== 'string' || !CURSOR_EVENT_SET.has(evName)) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'invalid cursor hook event' }));
      return true;
    }
    if (!isToolEnabled('cursor')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, ignored: true, reason: 'disabled' }));
      return true;
    }
    turn = processCursorHookPayload(payload, hookStateDir ? { stateDir: hookStateDir } : undefined);
    if (!turn) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, buffered: true }));
      return true;
    }
  }
  if (!turn || !turn.turnUid || !turn.tool || !turn.sessionId || !turn.turnId) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'invalid turn payload' }));
    return true;
  }
  if (!TOOL_KEY_SET.has(turn.tool)) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: `unsupported tool: ${String(turn.tool)}` }));
    return true;
  }
  if (
    turn.explicitCostUsd !== undefined &&
    turn.explicitCostUsd !== null &&
    (typeof turn.explicitCostUsd !== 'number' ||
      !Number.isFinite(turn.explicitCostUsd) ||
      turn.explicitCostUsd < 0 ||
      turn.explicitCostUsd > 10_000)
  ) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'invalid explicitCostUsd' }));
    return true;
  }
  if (!isToolEnabled(turn.tool)) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, ignored: true, reason: 'disabled' }));
    return true;
  }
  const result = store.upsertTurn(turn);
  if (result.changed) onTurnsChanged([result.record]);
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: true, record: result.record }));
  return true;
}
