import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClineAdapter } from '../packages/daemon/src/adapters/cline.mjs';
import { CodexAdapter } from '../packages/daemon/src/adapters/codex.mjs';
import { GeminiCliAdapter } from '../packages/daemon/src/adapters/gemini-cli.mjs';
import {
  MISSING_ROOT_POLL_MS,
  WATCHED_POLL_MS,
  resolveAdapterPollMs,
} from '../packages/daemon/src/adapters/poll-policy.mjs';
import { CdpInlineInjector } from '../packages/daemon/src/cdp-injector.mjs';
import { createKeychainStore } from '../packages/daemon/src/keychain.mjs';
import { createMeterServer } from '../packages/daemon/src/server.mjs';
import { TurnStore } from '../packages/daemon/src/store.mjs';

function makeTurn(overrides = {}) {
  const tool = overrides.tool || 'claude';
  const sessionId = overrides.sessionId || 's1';
  const turnId = overrides.turnId || 't1';
  return {
    turnUid: `${tool}:${sessionId}:${turnId}`,
    tool,
    host: 'cli',
    sessionId,
    turnId,
    model: 'claude-sonnet-4-5',
    workspacePath: '/tmp/ws-batch2',
    completedAtMs: Date.UTC(2026, 10, 20, 12, 0, 0),
    callCount: 1,
    totalInputTokens: 1000,
    uncachedInputTokens: 400,
    cacheReadTokens: 600,
    cacheWriteTokens: 0,
    outputTokens: 200,
    thinkingTokens: 20,
    tps: 50,
    tpsMethod: 'streaming_decode',
    ...overrides,
  };
}

test('SQLite Batch 2 indexes eliminate TEMP B-TREE / full table scans on quota, unpriced, and search queries', () => {
  const store = new TurnStore(':memory:');
  try {
    const quotaPlan = store.db
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT account_key, window_id, window_title, window_kind, remaining_pct, pace_pct,
                window_seconds, reset_at_ms, captured_at_ms
         FROM quota_snapshots
         WHERE tool = ? AND captured_at_ms >= ?
         ORDER BY captured_at_ms ASC
         LIMIT 100`
      )
      .all('codex', 0)
      .map((r) => String(r.detail || ''))
      .join(' | ');
    assert.match(quotaPlan, /idx_quota_snap_tool_captured/);
    assert.doesNotMatch(quotaPlan, /TEMP B-TREE/i);

    const unpricedPlan = store.db
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT tool, model, COUNT(*) AS turnCount
         FROM turns
         WHERE cached_cost_priced = 0 AND model IS NOT NULL AND TRIM(model) != ''
         GROUP BY tool, model`
      )
      .all()
      .map((r) => String(r.detail || ''))
      .join(' | ');
    assert.match(unpricedPlan, /idx_turns_unpriced/);

    const searchPlan = store.db
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT * FROM turns ORDER BY completed_at_ms DESC, turn_uid DESC LIMIT 50`
      )
      .all()
      .map((r) => String(r.detail || ''))
      .join(' | ');
    assert.match(searchPlan, /idx_turns_completed_uid/);
    assert.doesNotMatch(searchPlan, /TEMP B-TREE/i);
  } finally {
    store.close();
  }
});

test('Rollup WHEN guard skips no-op reply_preview updates, tracks real token/model changes, and skips redundant startup rebuild', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wick-batch2-rollup-'));
  const dbPath = join(dir, 'meter.db');
  const nowMs = Date.UTC(2026, 10, 20, 12, 0, 0);

  try {
    const store1 = new TurnStore(dbPath);
    try {
      store1.ensureRollupsReady();
      store1.upsertTurn(makeTurn({ turnId: 'r1', completedAtMs: nowMs, outputTokens: 200 }));
      assert.equal(store1.getUsageSummary({ days: 0, nowMs }).totals.outputTokens, 200);

      // Update only reply_preview (non-rollup column): rollup stays identical & trigger WHEN skips update.
      store1.db.prepare(`UPDATE turns SET reply_preview = 'edited preview' WHERE turn_uid = ?`).run('claude:s1:r1');
      assert.equal(store1.getUsageSummary({ days: 0, nowMs }).totals.outputTokens, 200);

      // Update output_tokens and model: WHEN fires and daily_rollup updates accurately.
      store1.upsertTurn(makeTurn({ turnId: 'r1', model: 'claude-opus-4-5', completedAtMs: nowMs, outputTokens: 450 }));
      const sum = store1.getUsageSummary({ days: 0, nowMs });
      assert.equal(sum.totals.outputTokens, 450);
      assert.equal(sum.byModel.some((m) => m.model === 'claude-opus-4-5'), true);
    } finally {
      store1.close();
    }

    // Reopen cleanly: ROLLUP_SCHEMA_REV = '2' + matching counts => ensureRollupsReady does 0 rebuild work.
    const store2 = new TurnStore(dbPath);
    try {
      store2.ensureRollupsReady();
      const stats2 = store2.getSqlitePerformanceStats();
      assert.equal(stats2.operations.ensureRollupsReady.workRuns, 0);
    } finally {
      store2.close();
    }

    // Corrupt rollup count => reopen detects drift and repairs daily_rollup automatically.
    const storeCorrupt = new TurnStore(dbPath);
    try {
      storeCorrupt.db.exec('DELETE FROM daily_rollup;');
      storeCorrupt.ensureRollupsReady();
      const stats3 = storeCorrupt.getSqlitePerformanceStats();
      assert.ok(stats3.operations.ensureRollupsReady.workRuns >= 1);
      assert.equal(storeCorrupt.getUsageSummary({ days: 0, nowMs }).totals.outputTokens, 450);
    } finally {
      storeCorrupt.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('GET /v1/usage without refresh=1 avoids SQLite quota write amplification and ?quotas=0 skips quota probes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wick-batch2-usage-'));
  try {
    const meter = createMeterServer({
      port: 0,
      dbPath: join(dir, 'meter.db'),
      stateDir: dir,
      enableWatchers: false,
      enableCdp: false,
      enableExternalProviders: false,
      enableQuotaProbe: false,
    });
    const addr = await meter.start();
    try {
      const base = `http://127.0.0.1:${addr.port}`;
      const headers = { 'X-ATM-Token': meter.authToken };
      const nowMs = Date.now();
      meter.store.upsertTurn(makeTurn({ turnId: 'u1', completedAtMs: nowMs }));

      // Reading default /v1/usage must leave quota_snapshots and account_quotas untouched.
      const res1 = await fetch(`${base}/v1/usage?days=7`, { headers });
      assert.equal(res1.status, 200);
      const body1 = await res1.json();
      assert.equal(body1.totals.turnCount, 1);

      // Reading heatmap slice with quotas=0 succeeds quickly with daily points.
      const resHeat = await fetch(`${base}/v1/usage?days=130&quotas=0`, { headers });
      assert.equal(resHeat.status, 200);
      const heatBody = await resHeat.json();
      assert.ok(Array.isArray(heatBody.daily));
      assert.equal(heatBody.totals.turnCount, 1);

      const snapCount = meter.store.db.prepare('SELECT COUNT(*) AS n FROM quota_snapshots').get().n;
      const acctCount = meter.store.db.prepare('SELECT COUNT(*) AS n FROM account_quotas').get().n;
      assert.equal(snapCount, 0);
      assert.equal(acctCount, 0);
    } finally {
      await meter.stop();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createKeychainStore supports async operations and write-through valueCache skips duplicate writes', async () => {
  const entries = new Map();
  let calls = 0;
  const mockRunner = (args, input = '') => {
    calls += 1;
    if (args[0] === 'find-generic-password') {
      const acct = args[args.indexOf('-a') + 1];
      if (acct === '__probe__') return { status: 44, stdout: '', stderr: '' };
      if (!entries.has(acct)) return { status: 44, stdout: '', stderr: '' };
      return { status: 0, stdout: entries.get(acct), stderr: '' };
    }
    if (args[0] === '-i') {
      const m = String(input).match(/^add-generic-password -U -s \S+ -a (\S+) -w (\S+)/);
      if (m) {
        entries.set(m[1], m[2]);
        return { status: 0, stdout: '', stderr: '' };
      }
      return { status: 1, stdout: '', stderr: 'bad cmd' };
    }
    if (args[0] === 'delete-generic-password') {
      const acct = args[args.indexOf('-a') + 1];
      const existed = entries.delete(acct);
      return { status: existed ? 0 : 44, stdout: '', stderr: '' };
    }
    return { status: 1, stdout: '', stderr: '' };
  };

  const kc = createKeychainStore({
    enabled: true,
    asyncRunner: async (args, input) => mockRunner(args, input),
    runner: mockRunner,
  });

  assert.equal(await kc.isAvailableAsync(), true);
  assert.equal(await kc.setAsync('config:cursorCookie', 'tok-12345'), true);
  assert.equal(await kc.getAsync('config:cursorCookie'), 'tok-12345');

  const callsBeforeDup = calls;
  assert.equal(await kc.setAsync('config:cursorCookie', 'tok-12345'), true);
  assert.equal(calls, callsBeforeDup);

  assert.equal(await kc.deleteAsync('config:cursorCookie'), true);
  assert.equal(await kc.getAsync('config:cursorCookie'), null);
});

test('CdpInlineInjector applies adaptive idle backoff when 0 targets exist and resets on schedulePush / force', async () => {
  let now = 1000;
  let findCalls = 0;
  const injector = new CdpInlineInjector({
    specs: [{ tool: 'codex', port: 47921 }],
    pollIntervalMs: 3000,
    emptyPollBackoffMaxMs: 12_000,
    nowFn: () => now,
  });
  injector.findTargetsForSpec = async () => {
    findCalls += 1;
    return [];
  };

  await injector.pushTool(injector.specs[0]);
  assert.equal(findCalls, 1);

  // Immediately calling tick() at +1s should skip because 3s backoff is active.
  now += 1000;
  injector.tick();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(findCalls, 1);

  // Advancing past 3s triggers next poll (exponential backoff: next wait 6s).
  now += 2500;
  injector.tick();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(findCalls, 2);

  // Force push clears backoff immediately.
  await injector.pushTool(injector.specs[0], { force: true });
  assert.equal(findCalls, 3);
});

test('resolveAdapterPollMs distinguishes watched, fallback, and missing root directories', () => {
  assert.equal(resolveAdapterPollMs({ watcherCount: 1, existingRootCount: 1, fallbackMs: 2000 }), WATCHED_POLL_MS);
  assert.equal(resolveAdapterPollMs({ watcherCount: 0, existingRootCount: 1, fallbackMs: 2000 }), 2000);
  assert.equal(resolveAdapterPollMs({ watcherCount: 0, existingRootCount: 1, fallbackMs: 4000 }), 4000);
  assert.equal(resolveAdapterPollMs({ watcherCount: 0, existingRootCount: 0, fallbackMs: 2000 }), MISSING_ROOT_POLL_MS);
});

test('missing-root adapters poll at 30s, auto-attach watcher when root appears, and clean up on stop', () => {
  const base = mkdtempSync(join(tmpdir(), 'atm-missing-roots-'));
  const store = new TurnStore(':memory:');
  const geminiRoot = join(base, 'gemini');
  const clineRoot = join(base, 'cline-storage');
  const codexRoot = join(base, 'codex-sessions');

  const gemini = new GeminiCliAdapter({ store, geminiRoot });
  const cline = new ClineAdapter({ store, storageRoots: [{ dir: clineRoot, host: 'cline' }] });
  const codex = new CodexAdapter({ store, sessionsDir: codexRoot, archivedDir: null });

  try {
    gemini.start();
    cline.start();
    codex.start();

    assert.equal(gemini.watchers.length, 0);
    assert.equal(gemini._pollMs, 30_000);
    assert.equal(cline.watchers.length, 0);
    assert.equal(cline._pollMs, 30_000);
    assert.equal(codex.watchers.length, 0);
    assert.equal(codex._pollMs, 30_000);

    mkdirSync(join(geminiRoot, 'tmp'), { recursive: true });
    mkdirSync(clineRoot, { recursive: true });
    mkdirSync(codexRoot, { recursive: true });
    assert.ok(existsSync(clineRoot));

    gemini._syncWatchersAndTimer();
    cline._syncWatchersAndTimer();
    codex._syncWatchersAndTimer();

    assert.equal(gemini.watchers.length, 1);
    assert.equal(gemini._pollMs, 10_000);
    assert.equal(cline.watchers.length, 1);
    assert.equal(cline._pollMs, 10_000);
    assert.equal(codex.watchers.length, 1);
    assert.equal(codex._pollMs, 10_000);
  } finally {
    gemini.stop();
    cline.stop();
    codex.stop();
    assert.equal(gemini.watchers.length, 0);
    assert.equal(gemini._pollMs, null);
    assert.equal(gemini._watchedDirs.size, 0);
    assert.equal(cline.watchers.length, 0);
    assert.equal(cline._pollMs, null);
    assert.equal(codex.watchers.length, 0);
    assert.equal(codex._pollMs, null);
    store.close();
    rmSync(base, { recursive: true, force: true });
  }
});
