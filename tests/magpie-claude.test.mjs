import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { ClaudeCodeAdapter } from '../packages/daemon/src/adapters/claude-code.mjs';
import { resolveModelPricing } from '../packages/daemon/src/pricing.mjs';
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
      turnUid: 'claude:other:turn',
      turnId: 'other',
      host: 'claude-code',
      completedAtMs: todayMs,
    });

    const usage = store.getHostUsageBudget({ host: 'claude-magpie', nowMs });
    assert.equal(usage.todayTurns, 1);
    assert.equal(usage.trailing7dTurns, 2);
    assert.equal(usage.todayTokens, 1300);
    assert.equal(usage.trailing7dTokens, 2600);
    assert.equal(usage.trailing7dTps, 30);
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

test('pricing strips @1m and [1m] context suffixes', () => {
  const base = resolveModelPricing('gemini-4-neon');
  const at1m = resolveModelPricing('gemini-4-neon@1m');
  assert.ok(base);
  assert.deepEqual(at1m, base);
});
