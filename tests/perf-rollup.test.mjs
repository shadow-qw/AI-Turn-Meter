import assert from 'node:assert/strict';
import test from 'node:test';
import { CdpInlineInjector } from '../packages/daemon/src/cdp-injector.mjs';
import {
  resolveModelPricing,
  sanitizeUsageBuckets,
} from '../packages/daemon/src/pricing.mjs';
import { TurnStore } from '../packages/daemon/src/store.mjs';

function makeSampleTurn(overrides = {}) {
  const id = overrides.turnId || 't1';
  const sessionId = overrides.sessionId || 's1';
  const tool = overrides.tool || 'claude';
  return {
    turnUid: `${tool}:${sessionId}:${id}`,
    tool,
    host: 'cli',
    sessionId,
    turnId: id,
    model: 'claude-sonnet-4-5',
    workspacePath: '/tmp/ws-alpha',
    completedAtMs: Date.UTC(2026, 10, 20, 12, 0, 0),
    callCount: 2,
    totalInputTokens: 1000,
    uncachedInputTokens: 400,
    cacheReadTokens: 600,
    cacheWriteTokens: 0,
    outputTokens: 200,
    thinkingTokens: 50,
    tps: 40,
    tpsMethod: 'streaming_decode',
    ...overrides,
  };
}

test('daily_rollup stays in exact parity across batch insert, update, delete, syncFileTurns, and raw SQL insert', () => {
  const store = new TurnStore(':memory:');
  try {
    const day1 = new Date(2026, 10, 18, 10, 0, 0).getTime();
    const day2 = new Date(2026, 10, 19, 14, 0, 0).getTime();

    const t1 = makeSampleTurn({ turnId: 'a1', completedAtMs: day1, workspacePath: '/tmp/ws-1' });
    const t2 = makeSampleTurn({ turnId: 'a2', tool: 'codex', model: 'gpt-5.1', completedAtMs: day2, outputTokens: 300, tps: 60 });
    const t3 = makeSampleTurn({ turnId: 'a3', completedAtMs: day2, workspacePath: null });

    const batchRes = store.upsertTurnsBatch([t1, t2, t3], { enrichChanged: true });
    assert.equal(batchRes.changedCount, 3);
    assert.equal(batchRes.changedRecords.length, 3);

    // Raw SQL insert bypassing upsertTurn must be materialized lazily by ensureRollupsReady().
    store.db
      .prepare(
        `INSERT INTO turns (
          turn_uid, tool, host, session_id, turn_id, model, workspace_path, workspace_hash,
          started_at_ms, completed_at_ms, call_count, total_input_tokens, uncached_input_tokens,
          cache_read_tokens, cache_write_tokens, output_tokens, thinking_tokens,
          cache_rate_pct, duration_ms, model_active_ms, ttft_ms, tps, tps_method,
          reply_preview, explicit_cost_usd, usage_buckets_json
        ) VALUES (
          'claude:s1:raw1', 'claude', 'cli', 's1', 'raw1', 'claude-sonnet-4-5', '/tmp/ws-1', NULL,
          NULL, ?, 1, 500, 500, 0, 0, 100, 10, 0, NULL, NULL, NULL, 50, 'streaming_decode',
          NULL, 0.25, NULL
        )`
      )
      .run(day2);

    const summaryBefore = store.getUsageSummary({ days: 0, nowMs: day2 });
    assert.equal(summaryBefore.totals.turnCount, 4);
    assert.equal(summaryBefore.totals.outputTokens, 800);
    assert.equal(summaryBefore.totals.totalInputTokens, 3500);

    // Update model & day on t1 -> old rollup bucket decremented/pruned, new bucket created.
    store.upsertTurn({ ...t1, model: 'claude-opus-4-5', completedAtMs: day2, outputTokens: 500 });
    const summaryUpdated = store.getUsageSummary({ days: 0, nowMs: day2 });
    assert.equal(summaryUpdated.totals.turnCount, 4);
    assert.equal(summaryUpdated.totals.outputTokens, 1100);
    assert.equal(summaryUpdated.byModel.some((m) => m.model === 'claude-opus-4-5'), true);

    // syncFileTurns incremental diff & no-op short-circuit
    store.syncFileTurns('/tmp/file-1.jsonl', [t1.turnUid, t3.turnUid]);
    assert.equal(store.syncFileTurns('/tmp/file-1.jsonl', [t1.turnUid, t3.turnUid]), 0);
    const removedBySync = store.syncFileTurns('/tmp/file-1.jsonl', [t1.turnUid]);
    assert.equal(removedBySync, 1);

    // deleteTurnByUid & deleteTurns
    assert.equal(store.deleteTurnByUid('claude:s1:raw1'), true);
    assert.equal(store.deleteTurns([t2.turnUid]), 1);

    const summaryFinal = store.getUsageSummary({ days: 0, nowMs: day2 });
    assert.equal(summaryFinal.totals.turnCount, 1);
    assert.equal(summaryFinal.totals.outputTokens, 500);
    assert.equal(store.getTodaySummary(day2).turnCount, 1);

    const receipt = store.getReceiptData({ date: '2026-11-19', nowMs: day2 });
    assert.equal(receipt.totals.turnCount, 1);
    assert.equal(receipt.streakDays, 1);

    const sqlitePerf = store.getSqlitePerformanceStats();
    assert.equal(sqlitePerf.operations.upsertTurnsBatch.calls, 1);
    assert.equal(sqlitePerf.operations.upsertTurnsBatch.totalRows, 3);
    assert.ok(sqlitePerf.operations.upsertTurn.calls >= 4);
    assert.ok(sqlitePerf.operations.ensureRollupsReady.calls >= 2);
    assert.ok(sqlitePerf.operations.ensureRollupsReady.workRuns >= 1);
    assert.ok(sqlitePerf.operations.getUsageSummary.calls >= 3);
    assert.equal(sqlitePerf.operations.syncFileTurns.calls, 3);
    assert.equal(sqlitePerf.operations.deleteTurns.calls, 1);
    assert.equal(sqlitePerf.operations.deleteTurnByUid.calls, 1);
    assert.equal(sqlitePerf.lastOperation.name, 'getReceiptData');
  } finally {
    store.close();
  }
});

test('getLatestByTool query plan avoids TEMP B-TREE via idx_turns_tool_host_excl_cloud_completed', () => {
  const store = new TurnStore(':memory:');
  try {
    const plan = store.db
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT * FROM turns WHERE tool = ? AND host != 'cursor-cloud' ORDER BY completed_at_ms DESC LIMIT 1`
      )
      .all('codex');
    const details = plan.map((r) => String(r.detail || '')).join(' | ');
    assert.ok(details.includes('idx_turns_tool_host_excl_cloud_completed'), `unexpected plan: ${details}`);
    assert.ok(!details.includes('TEMP B-TREE'), `unexpected temp b-tree in plan: ${details}`);
  } finally {
    store.close();
  }
});

test('cdp-injector pushes lightweight diff expression after first injection and falls back cleanly', async () => {
  let turnsVersion = 1;
  const injector = new CdpInlineInjector({
    specs: [{ tool: 'codex', port: 47921 }],
    getTurnsForTool: () => [
      makeSampleTurn({
        tool: 'codex',
        turnId: `t-${turnsVersion}`,
        turnUid: `codex:s1:t-${turnsVersion}`,
        replyPreview: `reply ${turnsVersion}`,
      }),
    ],
  });
  injector.findTargets = async () => [
    { id: 'win-1', type: 'page', url: 'app://-/index.html', webSocketDebuggerUrl: 'ws://127.0.0.1:47921/1' },
  ];

  const expressions = [];
  let failFast = false;
  injector.evaluateOnTarget = async (_ws, expr) => {
    expressions.push(expr);
    if (failFast && expr.includes('ai-turn-meter runtime unavailable')) {
      return false;
    }
    return true;
  };

  // First push includes full runtimeSource
  assert.equal(await injector.pushTool(injector.specs[0]), true);
  assert.equal(expressions.length, 1);
  assert.ok(expressions[0].includes('__aiTurnMeterVersion ='));

  // Second push with updated turn to same URL omits runtimeSource
  turnsVersion = 2;
  assert.equal(await injector.pushTool(injector.specs[0]), true);
  assert.equal(expressions.length, 2);
  assert.ok(!expressions[1].includes('__aiTurnMeterVersion ='));
  assert.ok(expressions[1].includes('__aiTurnMeterUpdateTurns('));

  // If page reloaded secretly (fast path returns false), injector falls back to full runtimeSource
  turnsVersion = 3;
  failFast = true;
  assert.equal(await injector.pushTool(injector.specs[0]), true);
  assert.equal(expressions.length, 4);
  assert.ok(!expressions[2].includes('__aiTurnMeterVersion ='));
  assert.ok(expressions[3].includes('__aiTurnMeterVersion ='));
});

test('pricing sanitizeUsageBuckets is idempotent and resolveModelPricing memoizes lookups', () => {
  const sanitized = sanitizeUsageBuckets([
    { u: 100, cr: 50, cw5: 0, cw1h: 0, out: 20, m: 'claude-sonnet-4-5', c: 1 },
  ]);
  assert.ok(Array.isArray(sanitized));
  assert.strictEqual(sanitizeUsageBuckets(sanitized), sanitized);

  const r1 = resolveModelPricing('claude-sonnet-4-5-20250929');
  const r2 = resolveModelPricing('claude-sonnet-4-5-20250929');
  assert.ok(r1);
  assert.strictEqual(r1, r2);

  const customRates = { 'custom-fast-test': { input: 2, output: 10 } };
  const c1 = resolveModelPricing('custom-fast-test', customRates);
  const c2 = resolveModelPricing('custom-fast-test', customRates);
  assert.ok(c1);
  assert.strictEqual(c1, c2);
});
