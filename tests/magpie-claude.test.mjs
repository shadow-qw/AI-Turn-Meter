import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { ClaudeCodeAdapter, parseClaudeCodeSessionContent } from '../packages/daemon/src/adapters/claude-code.mjs';
import { estimateTurnCost, resolveModelPricing } from '../packages/daemon/src/pricing.mjs';
import { TurnStore } from '../packages/daemon/src/store.mjs';

function magpieLine(type, timestamp, message, extra = {}) {
  return JSON.stringify({
    type,
    sessionId: 'magpie-session',
    cwd: '/Users/dev/magpie',
    timestamp,
    version: 'magpie',
    ...extra,
    message,
  });
}

function magpieApiRequestLine(id, timestamp, model = 'mythos-magpie-test') {
  return JSON.stringify({
    type: 'api-request',
    sessionId: 'magpie-session',
    id,
    timestamp,
    params: { model },
  });
}

function magpieCostStateLine(modelUsage) {
  return JSON.stringify({
    type: 'cost-state',
    sessionId: 'magpie-session',
    totalCostUSD: 0,
    modelUsage,
  });
}

test('ClaudeCodeAdapter ingests Magpie transcripts as claude/claude-magpie with TPS', () => {
  const root = mkdtempSync(join(tmpdir(), 'atm-magpie-'));
  const store = new TurnStore(':memory:');
  try {
    const magpieProjects = join(root, 'magpie', 'projects', '-Users-dev-magpie');
    mkdirSync(magpieProjects, { recursive: true });
    const fp = join(magpieProjects, 'magpie-session.jsonl');
    writeFileSync(
      fp,
      [
        magpieLine('user', '2026-12-10T08:00:00.000Z', { role: 'user', content: 'hi' }),
        magpieLine(
          'assistant',
          '2026-12-10T08:00:30.000Z',
          {
            id: 'msg-magpie-1',
            model: 'hy4-flash',
            role: 'assistant',
            content: [{ type: 'text', text: 'hello from magpie' }],
            usage: { input_tokens: 120, cache_read_input_tokens: 880, output_tokens: 300 },
          },
          { thinkingDurationMs: 1200 }
        ),
      ].join('\n') + '\n'
    );

    const adapter = new ClaudeCodeAdapter({
      store,
      claudeRoot: join(root, 'claude'),
      additionalRoots: [{ projectsDir: join(root, 'magpie', 'projects'), host: 'claude-magpie', tool: 'claude' }],
    });
    const listed = adapter.listSessionFiles();
    assert.equal(listed.length, 1);
    assert.equal(listed[0].host, 'claude-magpie');

    const changed = adapter.scan({ maxRecentFiles: Infinity });
    assert.equal(changed.length, 1);
    assert.equal(changed[0].tool, 'claude');
    assert.equal(changed[0].host, 'claude-magpie');
    assert.equal(changed[0].model, 'hy4-flash');
    assert.equal(changed[0].outputTokens, 300);
    assert.equal(changed[0].tpsMethod, 'e2e_turn');
    assert.ok(changed[0].tps > 0 && changed[0].tps < 30);

    const row = store.db
      .prepare("SELECT host, tps, tps_method FROM turns WHERE turn_uid = ?")
      .get(changed[0].turnUid);
    assert.equal(row.host, 'claude-magpie');
    assert.equal(row.tps, changed[0].tps);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('getHostUsageBudget scopes today/trailing-7-day tokens, cost and TPS to Magpie host', () => {
  const store = new TurnStore(':memory:');
  try {
    const nowMs = Date.parse('2026-12-10T10:30:00.000Z');
    const todayMs = Date.parse('2026-12-10T09:00:00.000Z');
    const olderMs = Date.parse('2026-12-08T09:00:00.000Z');
    const base = {
      tool: 'claude',
      host: 'claude-magpie',
      sessionId: 's',
      model: 'hy4-flash',
      callCount: 1,
      totalInputTokens: 1000,
      uncachedInputTokens: 100,
      cacheReadTokens: 900,
      cacheWriteTokens: 0,
      outputTokens: 300,
      tps: 30,
      tpsMethod: 'e2e_turn',
      explicitCostUsd: 0.25,
    };
    store.upsertTurn({ ...base, turnUid: 'claude:s:today', turnId: 'today', completedAtMs: todayMs });
    store.upsertTurn({ ...base, turnUid: 'claude:s:older', turnId: 'older', completedAtMs: olderMs });
    store.upsertTurn({
      ...base,
      turnUid: 'claude:s:no-tps',
      turnId: 'no-tps',
      totalInputTokens: 1000,
      outputTokens: 1000,
      tps: null,
      tpsMethod: 'unavailable',
      completedAtMs: olderMs,
    });
    store.upsertTurn({
      ...base,
      turnUid: 'claude:s:backfilled',
      turnId: 'backfilled',
      totalInputTokens: 100,
      uncachedInputTokens: 100,
      cacheReadTokens: 0,
      outputTokens: 1000,
      timedOutputTokens: 100,
      tps: 10,
      tpsMethod: 'active_model',
      completedAtMs: olderMs,
    });
    store.upsertTurn({
      ...base,
      turnUid: 'claude:other:turn',
      turnId: 'other',
      host: 'claude-code',
      completedAtMs: todayMs,
    });

    const usage = store.getHostUsageBudget({ host: 'claude-magpie', nowMs });
    assert.equal(usage.todayTurns, 1);
    assert.equal(usage.trailing7dTurns, 4);
    assert.equal(usage.todayTokens, 1300);
    assert.equal(usage.trailing7dTokens, 5700);
    assert.equal(usage.trailing7dTps, 23.3);
    assert.equal(
      store.db.prepare('SELECT timed_output_tokens FROM turns WHERE turn_uid = ?').get('claude:s:backfilled')
        .timed_output_tokens,
      100
    );
    assert.ok(usage.todayCostUsd >= 0);
  } finally {
    store.close();
  }
});

test('ClaudeCodeAdapter deduplicates forked Magpie sessions whose sessionId was rewritten without requestId', () => {
  const root = mkdtempSync(join(tmpdir(), 'atm-magpie-fork-'));
  const store = new TurnStore(':memory:');
  try {
    const proj = join(root, 'magpie', 'projects', '-Users-dev-magpie');
    mkdirSync(proj, { recursive: true });
    const origId = '11111111-1111-4111-8111-111111111111';
    const forkId = '22222222-2222-4222-8222-222222222222';
    const origFp = join(proj, `${origId}.jsonl`);
    const forkFp = join(proj, `${forkId}.jsonl`);

    const sharedAssistant = (sid) =>
      magpieLine(
        'assistant',
        '2026-12-10T08:00:30.000Z',
        {
          id: 'msg_magpie_shared',
          model: 'swe-2-1',
          role: 'assistant',
          content: [{ type: 'text', text: 'shared answer' }],
          usage: { input_tokens: 1000, cache_read_input_tokens: 9000, output_tokens: 500 },
        },
        { sessionId: sid, uuid: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' }
      );

    writeFileSync(
      origFp,
      [
        magpieLine('user', '2026-12-10T08:00:00.000Z', { role: 'user', content: 'q1' }, { sessionId: origId }),
        sharedAssistant(origId),
      ].join('\n') + '\n'
    );
    utimesSync(origFp, new Date('2026-12-10T08:00:30Z'), new Date('2026-12-10T08:00:30Z'));

    writeFileSync(
      forkFp,
      [
        magpieLine('user', '2026-12-10T08:00:00.000Z', { role: 'user', content: 'q1' }, { sessionId: forkId }),
        sharedAssistant(forkId),
        magpieLine('user', '2026-12-10T08:05:00.000Z', { role: 'user', content: 'q2' }, { sessionId: forkId }),
        magpieLine(
          'assistant',
          '2026-12-10T08:05:15.000Z',
          {
            id: 'msg_magpie_fork_only',
            model: 'swe-2-1',
            role: 'assistant',
            content: [{ type: 'text', text: 'fork answer' }],
            usage: { input_tokens: 200, cache_read_input_tokens: 1800, output_tokens: 120 },
          },
          { sessionId: forkId, uuid: 'ffffffff-1111-4222-8333-444444444444' }
        ),
      ].join('\n') + '\n'
    );
    utimesSync(forkFp, new Date('2026-12-10T08:05:15Z'), new Date('2026-12-10T08:05:15Z'));

    const adapter = new ClaudeCodeAdapter({
      store,
      claudeRoot: join(root, 'claude'),
      additionalRoots: [{ projectsDir: join(root, 'magpie', 'projects'), host: 'claude-magpie', tool: 'claude' }],
    });
    adapter.scan({ maxRecentFiles: Infinity });

    const rows = store.db
      .prepare("SELECT session_id, output_tokens FROM turns WHERE host = 'claude-magpie' ORDER BY completed_at_ms")
      .all()
      .map((r) => ({ session_id: r.session_id, output_tokens: r.output_tokens }));
    assert.deepEqual(rows, [
      { session_id: origId, output_tokens: 500 },
      { session_id: forkId, output_tokens: 120 },
    ]);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Magpie requestRef fragments merge and cost-state backfills session token deltas without diluting measured TPS', () => {
  const root = mkdtempSync(join(tmpdir(), 'atm-magpie-cost-state-'));
  const store = new TurnStore(':memory:');
  try {
    const magpieProjects = join(root, 'magpie', 'projects', '-Users-dev-magpie');
    mkdirSync(magpieProjects, { recursive: true });
    const fp = join(magpieProjects, 'magpie-session.jsonl');
    const alias = 'mythos-magpie-test[1m]';
    const zeroUsage = {
      input_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
      output_tokens: 0,
      output_tokens_details: { thinking_tokens: 0 },
    };
    const visibleUsage = {
      input_tokens: 100,
      cache_read_input_tokens: 900,
      cache_creation_input_tokens: 0,
      output_tokens: 200,
      output_tokens_details: { thinking_tokens: 0 },
    };
    const assistant = (id, ts, usage, extra) =>
      magpieLine(
        'assistant',
        ts,
        {
          id,
          model: 'muse-ember-1.1@1m',
          role: 'assistant',
          stop_reason: 'tool_use',
          content: [{ type: 'tool_use', id: `tool-${id}`, name: 'Read', input: {} }],
          usage,
        },
        {
          requestedModel: alias,
          ...extra,
        }
      );
    writeFileSync(
      fp,
      [
        magpieLine('user', '2026-12-10T08:00:00.000Z', { role: 'user', content: 'hi' }),
        magpieApiRequestLine('req-1', '2026-12-10T08:00:01.000Z'),
        assistant('msg-1', '2026-12-10T08:00:10.000Z', zeroUsage, { requestRef: 'req-1', apiBlockIndex: 0 }),
        assistant('msg-1', '2026-12-10T08:00:10.010Z', zeroUsage, { requestRef: 'req-1', apiBlockIndex: 1 }),
        magpieLine('user', '2026-12-10T08:00:20.000Z', {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'tool-msg-1', content: 'ok' }],
        }),
        magpieApiRequestLine('req-2', '2026-12-10T08:00:21.000Z'),
        assistant('msg-2', '2026-12-10T08:00:30.900Z', visibleUsage, { requestRef: 'req-2', apiBlockIndex: 0 }),
        assistant('msg-2', '2026-12-10T08:00:31.000Z', visibleUsage, { requestRef: 'req-2', apiBlockIndex: 1 }),
        magpieCostStateLine({
          [alias]: {
            inputTokens: 300,
            outputTokens: 260,
            thinkingTokens: 20,
            cacheReadInputTokens: 1900,
            cacheCreationInputTokens: 0,
            cacheCreationEphemeral5mInputTokens: 0,
            cacheCreationEphemeral1hInputTokens: 0,
          },
          'claude-sonnet-5[1m]': {
            inputTokens: 1000,
            outputTokens: 10,
            thinkingTokens: 0,
            cacheReadInputTokens: 4000,
            cacheCreationInputTokens: 0,
            cacheCreationEphemeral5mInputTokens: 0,
            cacheCreationEphemeral1hInputTokens: 0,
          },
        }),
      ].join('\n') + '\n'
    );

    const adapter = new ClaudeCodeAdapter({
      store,
      claudeRoot: join(root, 'claude'),
      additionalRoots: [{ projectsDir: join(root, 'magpie', 'projects'), host: 'claude-magpie', tool: 'claude' }],
    });
    const changed = adapter.scan({ maxRecentFiles: Infinity });
    assert.equal(changed.length, 1);
    const turn = changed[0];
    assert.equal(turn.callCount, 2);
    assert.equal(turn.uncachedInputTokens, 1300);
    assert.equal(turn.cacheReadTokens, 5900);
    assert.equal(turn.totalInputTokens, 7200);
    assert.equal(turn.outputTokens, 270);
    assert.equal(turn.thinkingTokens, 20);
    assert.equal(turn.tpsMethod, 'active_model');
    assert.equal(turn.modelActiveMs, 10_000);
    assert.equal(turn.tps, 20);

    const museBucket = turn.usageBuckets.find((b) => b.m === 'muse-ember-1.1@1m');
    assert.ok(museBucket);
    assert.equal(museBucket.in, 2200);
    assert.equal(museBucket.out, 260);
    assert.equal(museBucket.ms, 10_000);
    assert.equal(museBucket.so, 200);
    const hiddenBucket = turn.usageBuckets.find((b) => b.m === 'claude-sonnet-5');
    assert.ok(hiddenBucket);
    assert.equal(hiddenBucket.in, 5000);
    assert.equal(hiddenBucket.out, 10);

    const cost = estimateTurnCost(turn);
    assert.equal(cost.priced, true);
    assert.ok(cost.costUsd > 0);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('cost-state appended during incremental tailing triggers a full reparse and materializes zero-usage turns', () => {
  const root = mkdtempSync(join(tmpdir(), 'atm-magpie-cost-incremental-'));
  const store = new TurnStore(':memory:');
  try {
    const magpieProjects = join(root, 'magpie', 'projects', '-Users-dev-magpie');
    mkdirSync(magpieProjects, { recursive: true });
    const fp = join(magpieProjects, 'magpie-session.jsonl');
    const alias = 'mythos-magpie-test[1m]';
    const zeroUsage = { input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 };
    const initial = [
      magpieLine('user', '2026-12-10T08:00:00.000Z', { role: 'user', content: 'hi' }),
      magpieApiRequestLine('req-1', '2026-12-10T08:00:01.000Z'),
      magpieLine(
        'assistant',
        '2026-12-10T08:00:10.000Z',
        {
          id: 'msg-zero',
          model: 'muse-ember-1.1@1m',
          role: 'assistant',
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'done' }],
          usage: zeroUsage,
        },
        { requestRef: 'req-1', requestedModel: alias, apiBlockIndex: 0 }
      ),
    ].join('\n') + '\n';
    writeFileSync(fp, initial);

    const adapter = new ClaudeCodeAdapter({
      store,
      claudeRoot: join(root, 'claude'),
      additionalRoots: [{ projectsDir: join(root, 'magpie', 'projects'), host: 'claude-magpie', tool: 'claude' }],
    });
    assert.equal(adapter.scan({ maxRecentFiles: Infinity }).length, 0);

    appendFileSync(
      fp,
      magpieCostStateLine({
        [alias]: {
          inputTokens: 500,
          outputTokens: 40,
          thinkingTokens: 0,
          cacheReadInputTokens: 1500,
          cacheCreationInputTokens: 0,
          cacheCreationEphemeral5mInputTokens: 0,
          cacheCreationEphemeral1hInputTokens: 0,
        },
      }) + '\n'
    );
    const changed = adapter.scan({ maxRecentFiles: Infinity });
    assert.equal(changed.length, 1);
    assert.equal(changed[0].uncachedInputTokens, 500);
    assert.equal(changed[0].cacheReadTokens, 1500);
    assert.equal(changed[0].outputTokens, 40);
    assert.equal(changed[0].tps, null);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('cost-state can materialize a zero-usage turn that closed before the snapshot', () => {
  const root = mkdtempSync(join(tmpdir(), 'atm-magpie-cost-closed-zero-'));
  const store = new TurnStore(':memory:');
  try {
    const magpieProjects = join(root, 'magpie', 'projects', '-Users-dev-magpie');
    mkdirSync(magpieProjects, { recursive: true });
    const fp = join(magpieProjects, 'magpie-session.jsonl');
    const alias = 'mythos-magpie-test[1m]';
    const zeroUsage = { input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 };
    const zeroAssistant = (req, msg, ts, text) =>
      magpieLine(
        'assistant',
        ts,
        {
          id: msg,
          model: 'muse-ember-1.1@1m',
          role: 'assistant',
          stop_reason: 'end_turn',
          content: [{ type: 'text', text }],
          usage: zeroUsage,
        },
        { requestRef: req, requestedModel: alias, apiBlockIndex: 0 }
      );
    writeFileSync(
      fp,
      [
        magpieLine('user', '2026-12-10T08:00:00.000Z', { role: 'user', content: 'first' }),
        magpieApiRequestLine('req-1', '2026-12-10T08:00:01.000Z'),
        zeroAssistant('req-1', 'msg-1', '2026-12-10T08:00:10.000Z', 'first done'),
        magpieLine('user', '2026-12-10T08:05:00.000Z', { role: 'user', content: 'second' }),
        magpieApiRequestLine('req-2', '2026-12-10T08:05:01.000Z'),
        zeroAssistant('req-2', 'msg-2', '2026-12-10T08:05:10.000Z', 'second done'),
        magpieCostStateLine({
          [alias]: {
            inputTokens: 500,
            outputTokens: 40,
            thinkingTokens: 0,
            cacheReadInputTokens: 1500,
            cacheCreationInputTokens: 0,
            cacheCreationEphemeral5mInputTokens: 0,
            cacheCreationEphemeral1hInputTokens: 0,
          },
        }),
      ].join('\n') + '\n'
    );

    const adapter = new ClaudeCodeAdapter({
      store,
      claudeRoot: join(root, 'claude'),
      additionalRoots: [{ projectsDir: join(root, 'magpie', 'projects'), host: 'claude-magpie', tool: 'claude' }],
    });
    const changed = adapter.scan({ maxRecentFiles: Infinity });
    assert.equal(changed.length, 2);
    assert.deepEqual(
      changed.map((t) => t.turnId).sort(),
      ['turn-1', 'turn-2']
    );
    assert.equal(
      store.db.prepare('SELECT COUNT(*) AS n FROM turns WHERE host = ?').get('claude-magpie').n,
      2
    );
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('requestless apiBlockIndex fragments merge once while a changed input signature starts a new call', () => {
  const assistant = (ts, abi, usage, text) =>
    magpieLine(
      'assistant',
      ts,
      {
        id: 'msg-reused',
        model: 'muse-ember-1.1@1m',
        role: 'assistant',
        stop_reason: 'tool_use',
        content: [{ type: 'text', text }],
        usage,
      },
      { apiBlockIndex: abi }
    );
  const transcript = [
    magpieLine('user', '2026-12-10T08:00:00.000Z', { role: 'user', content: 'hi' }),
    assistant('2026-12-10T08:00:10.000Z', 0, { input_tokens: 100, output_tokens: 50 }, 'fragment a'),
    assistant('2026-12-10T08:00:11.000Z', 1, { input_tokens: 100, output_tokens: 50 }, 'fragment b'),
    magpieLine('user', '2026-12-10T08:00:20.000Z', {
      role: 'user',
      content: [{ type: 'tool_result', content: 'ok' }],
    }),
    assistant('2026-12-10T08:00:30.000Z', 0, { input_tokens: 200, output_tokens: 60 }, 'new request'),
  ].join('\n');
  const [turn] = parseClaudeCodeSessionContent(transcript, { host: 'claude-magpie' });
  assert.equal(turn.callCount, 2);
  assert.equal(turn.uncachedInputTokens, 300);
  assert.equal(turn.outputTokens, 110);
});

test('cost-state never subtracts usage when visible transcript tokens exceed the snapshot', () => {
  const alias = 'mythos-magpie-test[1m]';
  const transcript = [
    magpieLine('user', '2026-12-10T08:00:00.000Z', { role: 'user', content: 'hi' }),
    magpieApiRequestLine('req-1', '2026-12-10T08:00:01.000Z'),
    magpieLine(
      'assistant',
      '2026-12-10T08:00:10.000Z',
      {
        id: 'msg-visible',
        model: 'muse-ember-1.1@1m',
        role: 'assistant',
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'done' }],
        usage: { input_tokens: 100, cache_read_input_tokens: 900, output_tokens: 10 },
      },
      { requestRef: 'req-1', requestedModel: alias, apiBlockIndex: 0 }
    ),
    magpieCostStateLine({
      [alias]: {
        inputTokens: 50,
        outputTokens: 4,
        thinkingTokens: 0,
        cacheReadInputTokens: 100,
        cacheCreationInputTokens: 0,
        cacheCreationEphemeral5mInputTokens: 0,
        cacheCreationEphemeral1hInputTokens: 0,
      },
    }),
  ].join('\n');
  const [turn] = parseClaudeCodeSessionContent(transcript, { host: 'claude-magpie' });
  assert.equal(turn.uncachedInputTokens, 100);
  assert.equal(turn.cacheReadTokens, 900);
  assert.equal(turn.outputTokens, 10);
});

test('cost-state backfill follows call ownership across forked Magpie sessions', () => {
  const root = mkdtempSync(join(tmpdir(), 'atm-magpie-cost-fork-'));
  const store = new TurnStore(':memory:');
  try {
    const proj = join(root, 'magpie', 'projects', '-Users-dev-magpie');
    mkdirSync(proj, { recursive: true });
    const origId = '33333333-3333-4333-8333-333333333333';
    const forkId = '44444444-4444-4444-8444-444444444444';
    const origFp = join(proj, `${origId}.jsonl`);
    const forkFp = join(proj, `${forkId}.jsonl`);
    const alias = 'mythos-magpie-test[1m]';
    const zeroUsage = { input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 };
    const sharedLines = [
      magpieLine('user', '2026-12-10T08:00:00.000Z', { role: 'user', content: 'shared q' }),
      magpieApiRequestLine('req-shared', '2026-12-10T08:00:01.000Z'),
      magpieLine(
        'assistant',
        '2026-12-10T08:00:10.000Z',
        {
          id: 'msg-shared',
          model: 'muse-ember-1.1@1m',
          role: 'assistant',
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'shared answer' }],
          usage: zeroUsage,
        },
        { requestRef: 'req-shared', requestedModel: alias, apiBlockIndex: 0, uuid: 'shared-uuid' }
      ),
    ];
    const costState = (inputTokens, cacheReadInputTokens, outputTokens) =>
      magpieCostStateLine({
        [alias]: {
          inputTokens,
          cacheReadInputTokens,
          outputTokens,
          thinkingTokens: 0,
          cacheCreationInputTokens: 0,
          cacheCreationEphemeral5mInputTokens: 0,
          cacheCreationEphemeral1hInputTokens: 0,
        },
      });

    writeFileSync(origFp, [...sharedLines, costState(100, 100, 10)].join('\n') + '\n');
    utimesSync(origFp, new Date('2026-12-10T08:01:00Z'), new Date('2026-12-10T08:01:00Z'));

    const ownVisibleUsage = { input_tokens: 50, cache_read_input_tokens: 50, output_tokens: 5 };
    writeFileSync(
      forkFp,
      [
        ...sharedLines,
        magpieLine('user', '2026-12-10T08:05:00.000Z', { role: 'user', content: 'fork q' }),
        magpieApiRequestLine('req-own', '2026-12-10T08:05:01.000Z'),
        magpieLine(
          'assistant',
          '2026-12-10T08:05:10.000Z',
          {
            id: 'msg-own',
            model: 'muse-ember-1.1@1m',
            role: 'assistant',
            stop_reason: 'end_turn',
            content: [{ type: 'text', text: 'fork answer' }],
            usage: ownVisibleUsage,
          },
          { requestRef: 'req-own', requestedModel: alias, apiBlockIndex: 0, uuid: 'own-uuid' }
        ),
        costState(150, 150, 15),
      ].join('\n') + '\n'
    );
    utimesSync(forkFp, new Date('2026-12-10T08:06:00Z'), new Date('2026-12-10T08:06:00Z'));

    const adapter = new ClaudeCodeAdapter({
      store,
      claudeRoot: join(root, 'claude'),
      additionalRoots: [{ projectsDir: join(root, 'magpie', 'projects'), host: 'claude-magpie', tool: 'claude' }],
    });
    adapter.scan({ maxRecentFiles: Infinity });

    const rows = store.db
      .prepare(
        `SELECT session_id, total_input_tokens, cache_read_tokens, output_tokens
         FROM turns WHERE host = 'claude-magpie' ORDER BY completed_at_ms`
      )
      .all();
    assert.deepEqual(
      rows.map((r) => ({
        session_id: r.session_id,
        total_input_tokens: r.total_input_tokens,
        cache_read_tokens: r.cache_read_tokens,
        output_tokens: r.output_tokens,
      })),
      [
        { session_id: origId, total_input_tokens: 200, cache_read_tokens: 100, output_tokens: 10 },
        { session_id: forkId, total_input_tokens: 100, cache_read_tokens: 50, output_tokens: 5 },
      ]
    );
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('pricing strips @1m and [1m] context suffixes and prices minimax/muse', () => {
  const base = resolveModelPricing('gemini-4-neon');
  const at1m = resolveModelPricing('gemini-4-neon@1m');
  assert.ok(base);
  assert.deepEqual(at1m, base);
  assert.deepEqual(resolveModelPricing('minimax-m4'), {
    input: 0.8,
    cacheRead: 0.05,
    cacheWrite: 0.8,
    output: 3.1,
  });
  assert.deepEqual(resolveModelPricing('muse-ember-1.1@1m'), {
    input: 0.07,
    cacheRead: 0.002,
    cacheWrite: 0,
    output: 0.35,
  });
});
