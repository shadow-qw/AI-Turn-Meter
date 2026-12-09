import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseCodeBuddyIdeSessionDir } from '../packages/daemon/src/adapters/codebuddy.mjs';
import { CodexAdapter } from '../packages/daemon/src/adapters/codex.mjs';
import { createMeterServer } from '../packages/daemon/src/server.mjs';
import { TurnStore } from '../packages/daemon/src/store.mjs';

function assertHasKeys(obj, keys, label) {
  assert.ok(obj && typeof obj === 'object' && !Array.isArray(obj), `${label} must be an object`);
  const missing = keys.filter((key) => !Object.prototype.hasOwnProperty.call(obj, key));
  assert.deepEqual(missing, [], `${label} missing keys: ${missing.join(', ')}`);
}

function assertNumberOrNull(value, label) {
  assert.ok(value === null || (typeof value === 'number' && Number.isFinite(value)), `${label} must be number|null`);
}

function assertStringOrNull(value, label) {
  assert.ok(value === null || typeof value === 'string', `${label} must be string|null`);
}

function assertUsageAccumulator(obj, label) {
  assertHasKeys(
    obj,
    [
      'turnCount',
      'callCount',
      'totalInputTokens',
      'uncachedInputTokens',
      'cacheReadTokens',
      'cacheWriteTokens',
      'outputTokens',
      'thinkingTokens',
      'totalTokens',
      'cacheRatePct',
      'avgTps',
      'estimatedCostUsd',
      'cacheSavingsUsd',
      'pricedTurnCount',
      'unpricedTurnCount',
    ],
    label
  );
  for (const key of ['turnCount', 'callCount', 'totalInputTokens', 'uncachedInputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens', 'thinkingTokens', 'totalTokens', 'pricedTurnCount', 'unpricedTurnCount']) {
    assert.equal(typeof obj[key], 'number', `${label}.${key} must be number`);
  }
  assertNumberOrNull(obj.cacheRatePct, `${label}.cacheRatePct`);
  assertNumberOrNull(obj.avgTps, `${label}.avgTps`);
  assertNumberOrNull(obj.estimatedCostUsd, `${label}.estimatedCostUsd`);
  assertNumberOrNull(obj.cacheSavingsUsd, `${label}.cacheSavingsUsd`);
}

function assertTurnContract(turn, label = 'turn') {
  assertHasKeys(
    turn,
    [
      'turnUid',
      'tool',
      'host',
      'sessionId',
      'turnId',
      'model',
      'workspacePath',
      'workspaceHash',
      'startedAtMs',
      'completedAtMs',
      'callCount',
      'totalInputTokens',
      'uncachedInputTokens',
      'cacheReadTokens',
      'cacheWriteTokens',
      'outputTokens',
      'thinkingTokens',
      'cacheRatePct',
      'durationMs',
      'modelActiveMs',
      'ttftMs',
      'tps',
      'tpsMethod',
      'tpsMethodLabel',
      'replyPreview',
      'explicitCostUsd',
      'serviceTier',
      'usageBuckets',
      'toolLabel',
      'inlineText',
      'estimatedCostUsd',
      'cacheSavingsUsd',
      'sessionTotal',
    ],
    label
  );
  for (const key of ['turnUid', 'tool', 'host', 'sessionId', 'turnId', 'model', 'tpsMethod', 'tpsMethodLabel', 'toolLabel', 'inlineText']) {
    assert.equal(typeof turn[key], 'string', `${label}.${key} must be string`);
  }
  for (const key of ['callCount', 'totalInputTokens', 'uncachedInputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens', 'completedAtMs']) {
    assert.equal(typeof turn[key], 'number', `${label}.${key} must be number`);
  }
  assert.ok(turn.usageBuckets === null || Array.isArray(turn.usageBuckets), `${label}.usageBuckets must be array|null`);
  assertHasKeys(
    turn.sessionTotal,
    ['turnCount', 'callCount', 'totalInputTokens', 'uncachedInputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens'],
    `${label}.sessionTotal`
  );
}

function assertSessionContract(session, label = 'session') {
  assertHasKeys(
    session,
    [
      'sessionId',
      'tool',
      'title',
      'workspacePath',
      'model',
      'modelCount',
      'totalTokens',
      'thinkingTokens',
      'avgTps',
      'estimatedCostUsd',
      'turnCount',
      'lastActiveAtMs',
      'isActive',
    ],
    label
  );
  assert.equal(typeof session.sessionId, 'string', `${label}.sessionId must be string`);
  assert.equal(typeof session.tool, 'string', `${label}.tool must be string`);
  assert.equal(typeof session.title, 'string', `${label}.title must be string`);
  assertStringOrNull(session.workspacePath, `${label}.workspacePath`);
  assert.equal(typeof session.isActive, 'boolean', `${label}.isActive must be boolean`);
}

function assertPricingContract(pricing, label = 'pricing') {
  assertHasKeys(pricing, ['version', 'source', 'builtInModelCount', 'customModelCount'], label);
  assert.equal(typeof pricing.version, 'string', `${label}.version must be string`);
  assert.equal(typeof pricing.source, 'string', `${label}.source must be string`);
  assert.equal(typeof pricing.builtInModelCount, 'number', `${label}.builtInModelCount must be number`);
  assert.equal(typeof pricing.customModelCount, 'number', `${label}.customModelCount must be number`);
}

function assertCardContract(card, label = 'card') {
  assertHasKeys(
    card,
    [
      'accountEmail',
      'planTitle',
      'quotaWindows',
      'resetCreditsText',
      'quotaHint',
      'latestTpsText',
      'latestCacheText',
      'latestTurnSubline',
      'today',
      'currentWindow',
      'days30',
      'daily30',
      'projects',
      'recentWindows',
      'recentSessions',
      'topModel',
      'stale',
    ],
    label
  );
  assert.ok(Array.isArray(card.quotaWindows), `${label}.quotaWindows must be array`);
  assert.ok(Array.isArray(card.daily30), `${label}.daily30 must be array`);
  assert.ok(Array.isArray(card.projects), `${label}.projects must be array`);
  assert.ok(Array.isArray(card.recentWindows), `${label}.recentWindows must be array`);
  assert.ok(Array.isArray(card.recentSessions), `${label}.recentSessions must be array`);
  assertHasKeys(card.today, ['costUsd', 'totalTokens', 'totalInputTokens', 'outputTokens', 'turnCount', 'callCount', 'cacheRatePct', 'avgTps', 'cacheSavingsUsd'], `${label}.today`);
  assertHasKeys(card.currentWindow, ['costUsd', 'totalTokens', 'turnCount'], `${label}.currentWindow`);
  assertHasKeys(card.days30, ['costUsd', 'totalTokens', 'turnCount'], `${label}.days30`);
}

test('core HTTP API responses keep stable contract shape', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'atm-api-contract-'));
  const meter = createMeterServer({ requireAuthToken: false,
    port: 0,
    dbPath: ':memory:',
    stateDir: tmpDir,
    enableWatchers: false,
    enableCdp: false,
    enableQuotaProbe: false,
    enableExternalProviders: false,
  });

  try {
    const { port } = await meter.start();
    const base = `http://127.0.0.1:${port}`;
    const now = Date.now();
    meter.store.upsertTurn({
      turnUid: 'codex:contract-session:turn-1',
      tool: 'codex',
      host: 'codex-cli',
      sessionId: 'contract-session',
      turnId: 'turn-1',
      model: 'gpt-5',
      workspacePath: '/tmp/contract-project',
      startedAtMs: now - 5000,
      completedAtMs: now - 1000,
      callCount: 1,
      totalInputTokens: 1200,
      uncachedInputTokens: 200,
      cacheReadTokens: 1000,
      cacheWriteTokens: 0,
      outputTokens: 120,
      thinkingTokens: 20,
      durationMs: 4000,
      modelActiveMs: 2000,
      ttftMs: 300,
      tps: 60,
      tpsMethod: 'streaming_decode',
      replyPreview: 'contract reply',
    });

    const state = await (await fetch(`${base}/v1/state?limit=5`)).json();
    assertHasKeys(state, ['updatedAtMs', 'latest', 'byTool', 'todaySummary', 'recent', 'config'], 'state');
    assert.ok(Array.isArray(state.recent), 'state.recent must be array');
    assertHasKeys(state.byTool, ['codex', 'claude', 'antigravity', 'cursor', 'codebuddy', 'devin'], 'state.byTool');
    assertTurnContract(state.latest, 'state.latest');
    assertUsageAccumulator(state.todaySummary, 'state.todaySummary');
    assertHasKeys(state.config, ['enabled', 'inlineEnabled', 'tools', 'inlineTools'], 'state.config');

    const turnsBody = await (await fetch(`${base}/v1/turns?limit=5`)).json();
    assertHasKeys(turnsBody, ['turns'], 'turns response');
    assert.ok(Array.isArray(turnsBody.turns), 'turns must be array');
    assert.equal(turnsBody.turns.length, 1);
    assertTurnContract(turnsBody.turns[0], 'turns[0]');

    const sessionsBody = await (await fetch(`${base}/v1/sessions?limit=5`)).json();
    assertHasKeys(sessionsBody, ['sessions'], 'sessions response');
    assert.ok(Array.isArray(sessionsBody.sessions), 'sessions must be array');
    assert.equal(sessionsBody.sessions.length, 1);
    assertSessionContract(sessionsBody.sessions[0], 'sessions[0]');

    const usage = await (await fetch(`${base}/v1/usage?days=7`)).json();
    assertHasKeys(usage, ['days', 'tool', 'sinceMs', 'today', 'totals', 'byTool', 'byModel', 'byProject', 'byWorkspace', 'daily', 'generatedAtMs', 'cards', 'pricing'], 'usage');
    assert.equal(usage.days, 7);
    assertUsageAccumulator(usage.today, 'usage.today');
    assertUsageAccumulator(usage.totals, 'usage.totals');
    assert.ok(Array.isArray(usage.byTool), 'usage.byTool must be array');
    assert.ok(Array.isArray(usage.byModel), 'usage.byModel must be array');
    assert.ok(Array.isArray(usage.byProject), 'usage.byProject must be array');
    assert.ok(Array.isArray(usage.byWorkspace), 'usage.byWorkspace must be array');
    assert.ok(Array.isArray(usage.daily), 'usage.daily must be array');
    assert.equal(usage.daily.length, 7);
    for (const [index, day] of usage.daily.entries()) {
      assertHasKeys(day, ['date'], `usage.daily[${index}]`);
      assert.equal(typeof day.date, 'string', `usage.daily[${index}].date must be string`);
      assertUsageAccumulator(day, `usage.daily[${index}]`);
    }
    assertHasKeys(usage.cards, ['all', 'codex', 'claude', 'cursor', 'antigravity', 'codebuddy', 'devin'], 'usage.cards');
    assertCardContract(usage.cards.all, 'usage.cards.all');
    assertCardContract(usage.cards.codex, 'usage.cards.codex');
    assertPricingContract(usage.pricing, 'usage.pricing');

    const receipt = await (await fetch(`${base}/v1/receipt?format=json`)).json();
    assertHasKeys(receipt, ['receiptNo', 'scope', 'date', 'startDate', 'weekdayLabel', 'rangeLabel', 'groupBy', 'toolFilter', 'generatedAtMs', 'activeTools', 'streakDays', 'vsDailyAvgRatio', 'totals', 'items', 'agentBreakdown', 'highlights', 'availableDates', 'barcodeSeed', 'punchlines', 'pricing'], 'receipt');
    assertUsageAccumulator(receipt.totals, 'receipt.totals');
    assert.ok(Array.isArray(receipt.items), 'receipt.items must be array');
    assert.ok(Array.isArray(receipt.agentBreakdown), 'receipt.agentBreakdown must be array');
    assert.ok(Array.isArray(receipt.availableDates), 'receipt.availableDates must be array');
    assert.ok(Array.isArray(receipt.punchlines), 'receipt.punchlines must be array');
    assertHasKeys(receipt.highlights, ['firstTurnAtMs', 'lastTurnAtMs', 'peakHour', 'hourlyCounts', 'topProject', 'topModel'], 'receipt.highlights');
    assert.ok(Array.isArray(receipt.highlights.hourlyCounts), 'receipt.highlights.hourlyCounts must be array');
    assert.equal(receipt.highlights.hourlyCounts.length, 24);
    assertPricingContract(receipt.pricing, 'receipt.pricing');

    const health = await (await fetch(`${base}/health`)).json();
    assertHasKeys(health, ['ok', 'pid', 'port', 'version', 'root', 'adapters', 'cdp', 'sqlite'], 'health');
    assertHasKeys(health.sqlite, ['operations', 'slowOperationCount', 'maxDurationMs', 'lastOperation'], 'health.sqlite');
    assert.equal(typeof health.sqlite.operations, 'object');
    assertHasKeys(health.adapters, ['codex', 'claude', 'antigravity', 'codebuddy', 'devin'], 'health.adapters');
    for (const [tool, item] of Object.entries(health.adapters)) {
      assertHasKeys(
        item,
        [
          'tool',
          'scanCount',
          'errorCount',
          'running',
          'lastScanAtMs',
          'lastSuccessAtMs',
          'lastDurationMs',
          'lastChangedCount',
          'lastFilesDiscovered',
          'lastFilesConsidered',
          'lastFilesSkipped',
          'lastFilesParsed',
          'lastFilesFailed',
          'lastTurnsParsed',
          'lastErrorFiles',
          'lastError',
        ],
        `health.adapters.${tool}`
      );
    }
  } finally {
    await meter.stop();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('adapter scan health records file-level parse and skip counters', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'atm-scan-stats-'));
  const store = new TurnStore(':memory:');
  try {
    const sessionsDir = join(tmpDir, 'sessions');
    mkdirSync(sessionsDir, { recursive: true });
    const ts1 = '2026-11-17T06:52:44.493Z';
    const ts2 = '2026-11-17T06:52:45.000Z';
    const ts3 = '2026-11-17T06:52:46.000Z';
    const jsonl = [
      JSON.stringify({ timestamp: ts1, type: 'session_meta', payload: { id: 'sess-stats', cwd: '/tmp/proj' } }),
      JSON.stringify({ timestamp: ts1, type: 'turn_context', payload: { turn_id: 'turn-stats', model: 'gpt-5' } }),
      JSON.stringify({ timestamp: ts1, type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-stats' } }),
      JSON.stringify({ timestamp: ts2, type: 'token_usage_record', payload: { turn_id: 'turn-stats', response_id: 'resp-stats', usage: { input_tokens: 100, cached_input_tokens: 50, output_tokens: 10 } } }),
      JSON.stringify({ timestamp: ts3, type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-stats', duration_ms: 1000, last_agent_message: 'done' } }),
    ].join('\n') + '\n';
    writeFileSync(join(sessionsDir, 'rollout-stats.jsonl'), jsonl);

    const adapter = new CodexAdapter({ store, sessionsDir, archivedDir: null });
    const first = await adapter.scan({ maxRecentFiles: 10, nowMs: Date.parse(ts3) + 1000 });
    assert.equal(first.length, 1);
    assert.equal(adapter.lastScanStats.filesDiscovered, 1);
    assert.equal(adapter.lastScanStats.filesConsidered, 1);
    assert.equal(adapter.lastScanStats.filesParsed, 1);
    assert.equal(adapter.lastScanStats.filesFailed, 0);
    assert.equal(adapter.lastScanStats.turnsParsed, 1);
    assert.deepEqual(adapter.lastScanStats.errorFiles, []);
    assert.equal(adapter.lastScanStats.changedCount, 1);

    const second = await adapter.scan({ maxRecentFiles: 10, nowMs: Date.parse(ts3) + 2000 });
    assert.equal(second.length, 0);
    assert.equal(adapter.lastScanStats.filesDiscovered, 1);
    assert.equal(adapter.lastScanStats.filesConsidered, 1);
    assert.equal(adapter.lastScanStats.filesSkipped, 1);
    assert.equal(adapter.lastScanStats.filesParsed, 0);
    assert.equal(adapter.lastScanStats.filesFailed, 0);
    assert.equal(adapter.lastScanStats.turnsParsed, 0);
    assert.equal(adapter.lastScanStats.changedCount, 0);
  } finally {
    store.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('CodeBuddy IDE parser ignores malformed message files without throwing', () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'atm-codebuddy-malformed-'));
  try {
    const sessionDir = join(tmpDir, 'proj-hash', 'session-1');
    mkdirSync(join(sessionDir, 'messages'), { recursive: true });
    writeFileSync(
      join(sessionDir, 'index.json'),
      JSON.stringify({ requests: [{ state: 'complete', messages: ['bad'], usage: {} }] })
    );
    writeFileSync(join(sessionDir, 'messages', 'bad.json'), '{malformed-json');
    assert.doesNotThrow(() => parseCodeBuddyIdeSessionDir(sessionDir, 'proj-hash'));
    assert.deepEqual(parseCodeBuddyIdeSessionDir(sessionDir, 'proj-hash'), []);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
