import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DevinAdapter, parseDevinSessionRows, parseDevinSessionsDatabase } from '../packages/daemon/src/adapters/devin.mjs';
import { TurnStore } from '../packages/daemon/src/store.mjs';
import { fetchDevinQuota } from '../packages/daemon/src/quota.mjs';

function assistant(nodeId, parent, req, metrics, content = '', createdSec = 1000) {
  return [
    nodeId,
    parent,
    createdSec,
    JSON.stringify({
      role: 'assistant',
      content,
      metadata: {
        request_id: req,
        generation_model: 'swe-2-1-xhigh',
        started_generation_at: '2026-04-02T10:00:00.000Z',
        created_at: '2026-04-02T10:00:10.000Z',
        finish_reason: 'tool_calls',
        metrics,
      },
    }),
  ];
}

function makeFixture(root) {
  const dbPath = join(root, 'sessions.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE sessions(
      id TEXT PRIMARY KEY, working_directory TEXT, model TEXT, main_chain_id INTEGER,
      created_at INTEGER, last_activity_at INTEGER, title TEXT
    );
    CREATE TABLE message_nodes(
      row_id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT, node_id INTEGER, parent_node_id INTEGER, created_at INTEGER,
      chat_message TEXT, metadata TEXT,
      UNIQUE(session_id,node_id)
    );
  `);
  db.prepare('INSERT INTO sessions VALUES(?,?,?,?,?,?,?)').run(
    's1', '/tmp/work', 'swe-2-1-xhigh', 7, 990, 1000, 'fixture session'
  );
  const ins = db.prepare('INSERT INTO message_nodes(session_id,node_id,parent_node_id,created_at,chat_message,metadata) VALUES(?,?,?,?,?,NULL)');
  // Inactive reload branch. It must not be counted.
  ins.run('s1', 1, null, 990, JSON.stringify({ role: 'system', content: 'boot', metadata: {} }));
  ins.run('s1', 2, 1, 991, JSON.stringify({ role: 'user', content: 'copy', metadata: { is_user_input: true } }));
  // Active chain: system -> user -> assistant -> assistant(duplicate request) -> user -> assistant.
  ins.run('s1', 3, null, 992, JSON.stringify({ role: 'system', content: 'boot', metadata: {} }));
  ins.run('s1', 4, 3, 993, JSON.stringify({ role: 'user', content: 'first prompt', metadata: { is_user_input: true } }));
  const a5 = assistant(5, 4, 'r1', { input_tokens: 100, cache_read_tokens: 900, cache_creation_tokens: 50, output_tokens: 200, total_time_ms: 4000, ttft_ms: 500 }, 'first answer', 994);
  ins.run('s1', ...a5);
  const a6 = assistant(6, 5, 'r1', { input_tokens: 100, cache_read_tokens: 900, cache_creation_tokens: 50, output_tokens: 200, total_time_ms: 4000, ttft_ms: 500 }, 'first answer duplicate', 994);
  ins.run('s1', ...a6);
  ins.run('s1', 7, 6, 995, JSON.stringify({ role: 'user', content: 'second prompt', metadata: { is_user_input: true } }));
  const a8 = assistant(8, 7, 'r2', { input_tokens: 40, cache_read_tokens: 60, cache_creation_tokens: 0, output_tokens: 100, total_time_ms: 2000, ttft_ms: 1990 }, 'second answer', 996);
  ins.run('s1', ...a8);
  // Make node 8 head for completeness of chain shape; parser reads rows by session.
  db.prepare('UPDATE sessions SET main_chain_id = 8 WHERE id = ?').run('s1');
  db.close();
  return dbPath;
}

test('Devin parser follows main chain, dedupes repeated request ids, and computes token/TPS totals', () => {
  const root = mkdtempSync(join(tmpdir(), 'atm-devin-fixture-'));
  try {
    const dbPath = makeFixture(root);
    const db = new DatabaseSync(dbPath, { readOnly: true });
    const turns = parseDevinSessionsDatabase(db, { maxRecentSessions: 10 });
    db.close();
    assert.equal(turns.length, 2);
    assert.equal(turns[0].tool, 'devin');
    assert.equal(turns[0].callCount, 1);
    assert.equal(turns[0].totalInputTokens, 1050);
    assert.equal(turns[0].uncachedInputTokens, 100);
    assert.equal(turns[0].cacheReadTokens, 900);
    assert.equal(turns[0].cacheWriteTokens, 50);
    assert.equal(turns[0].outputTokens, 200);
    assert.equal(turns[0].modelActiveMs, 3500);
    assert.equal(turns[0].tps, 57.1);
    assert.equal(turns[0].tpsMethod, 'streaming_decode');
    assert.equal(turns[1].totalInputTokens, 100);
    assert.equal(turns[1].outputTokens, 100);
    assert.equal(turns[1].tps, 50);
    assert.equal(turns[1].tpsMethod, 'active_model');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('DevinAdapter ingests fixture database into TurnStore', async () => {
  const root = mkdtempSync(join(tmpdir(), 'atm-devin-adapter-'));
  try {
    makeFixture(root);
    mkdirSync(join(root, 'state'), { recursive: true });
    const store = new TurnStore(join(root, 'state', 'meter.db'));
    const adapter = new DevinAdapter({ store, devinRoot: root, isEnabled: () => true });
    const probeDb = new DatabaseSync(join(root, 'sessions.db'), { readOnly: true });
    const probeTurns = parseDevinSessionsDatabase(probeDb, { maxRecentSessions: 10 });
    probeDb.close();
    const changed = await adapter.scan({ maxRecentSessions: 10 });
    adapter.stop();
    assert.equal(probeTurns.length, 2);
    assert.equal(changed.length, 2, adapter.lastScanError || undefined);
    const usage = store.getUsageSummary({ days: 0, nowMs: Date.parse('2026-04-02T10:01:00Z'), enabledTools: { devin: true } });
    assert.equal(usage.cards.devin.today.turnCount, 2);
    assert.equal(usage.cards.devin.today.outputTokens, 300);
    assert.equal(usage.cards.devin.today.totalInputTokens, 1150);
    store.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Devin quota parses local language-server response', async (t) => {
  const server = http.createServer((req, res) => {
    assert.equal(req.url, '/exa.language_server_pb.LanguageServerService/GetUserStatus');
    assert.equal(req.headers['x-codeium-csrf-token'], 'csrf');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      userStatus: {
        email: 'devin@example.com',
        planStatus: {
          dailyQuotaRemainingPercent: 70,
          dailyQuotaResetAtUnix: '1775000000',
          weeklyQuotaRemainingPercent: 40,
          weeklyQuotaResetAtUnix: '1775600000',
          planInfo: { planName: 'Pro', isDevin: true },
        },
      },
    }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const port = server.address().port;
  const q = await fetchDevinQuota(1774990000000, {
    inspectServers: async () => [{ pid: 1, version: '3.16.16', csrf: 'csrf', ports: [port] }],
    readAuthState: () => ({ apiKey: 'secret', apiServerUrl: null, cachedPlans: [] }),
  });
  assert.equal(q.accountEmail, 'devin@example.com');
  assert.equal(q.planTitle, 'Pro');
  assert.equal(q.quotaWindows.length, 2);
  assert.equal(q.quotaWindows[0].id, 'devin-daily');
  assert.equal(q.quotaWindows[0].remainingPct, 70);
  assert.equal(q.quotaWindows[1].id, 'devin-weekly');
  assert.equal(q.quotaWindows[1].remainingPct, 40);
});

test('Devin quota falls back to cached desktop plan when language server is absent', async () => {
  const q = await fetchDevinQuota(1774990000000, {
    inspectServers: async () => [],
    readAuthState: () => ({
      apiKey: null,
      apiServerUrl: null,
      cachedPlans: [{
        planName: 'Pro',
        accountIdentityText: 'cached@example.com',
        quota: {
          dailyRemainingPercent: 80,
          weeklyRemainingPercent: 55,
          dailyResetAtUnix: 1775000000,
          weeklyResetAtUnix: 1775600000,
        },
      }],
    }),
  });
  assert.equal(q.planTitle, 'Pro');
  assert.equal(q.quotaWindows.length, 2);
  assert.match(q.quotaHint, /缓存/);
});

test('Devin parser captures post-compaction orphan inference nodes as a synthetic turn', () => {
  const root = mkdtempSync(join(tmpdir(), 'atm-devin-orphan-'));
  try {
    const dbPath = join(root, 'sessions.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE sessions(
        id TEXT PRIMARY KEY, working_directory TEXT, model TEXT, main_chain_id INTEGER,
        created_at INTEGER, last_activity_at INTEGER, title TEXT
      );
      CREATE TABLE message_nodes(
        row_id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT, node_id INTEGER, parent_node_id INTEGER, created_at INTEGER,
        chat_message TEXT, metadata TEXT,
        UNIQUE(session_id,node_id)
      );
    `);
    db.prepare('INSERT INTO sessions VALUES(?,?,?,?,?,?,?)').run(
      's1', '/tmp/work', 'swe-2-1-xhigh', 6, 990, 1000, 'orphan session'
    );
    const ins = db.prepare('INSERT INTO message_nodes(session_id,node_id,parent_node_id,created_at,chat_message,metadata) VALUES(?,?,?,?,?,NULL)');
    // Compaction root: a fresh chain head with no user-input node. The original user input
    // fell off the chain, but the in-progress turn's inference nodes continue after it.
    ins.run('s1', 3, null, 992, JSON.stringify({ role: 'system', content: 'compacted summary', metadata: {} }));
    ins.run('s1', 4, 3, 993, JSON.stringify({ role: 'system', content: 'more context', metadata: {} }));
    const a5 = assistant(5, 4, 'ro1', { input_tokens: 500, cache_read_tokens: 1000, cache_creation_tokens: 0, output_tokens: 300, total_time_ms: 5000, ttft_ms: 400 }, 'final answer after compaction', 994);
    ins.run('s1', ...a5);
    const a6 = assistant(6, 5, 'ro2', { input_tokens: 600, cache_read_tokens: 1100, cache_creation_tokens: 0, output_tokens: 400, total_time_ms: 6000, ttft_ms: 500 }, 'final answer after compaction', 995);
    ins.run('s1', ...a6);
    db.close();

    const readDb = new DatabaseSync(dbPath, { readOnly: true });
    const turns = parseDevinSessionsDatabase(readDb, { maxRecentSessions: 10 });
    readDb.close();
    assert.equal(turns.length, 1);
    assert.match(turns[0].turnUid, /^devin:s1:x/);
    assert.equal(turns[0].outputTokens, 700);
    assert.equal(turns[0].totalInputTokens, 3200);
    assert.equal(turns[0].replyPreview, 'final answer after compaction');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Devin parser merges re-written user inputs with the same message_id into one turn', () => {
  const root = mkdtempSync(join(tmpdir(), 'atm-devin-rewrite-'));
  try {
    const dbPath = join(root, 'sessions.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE sessions(
        id TEXT PRIMARY KEY, working_directory TEXT, model TEXT, main_chain_id INTEGER,
        created_at INTEGER, last_activity_at INTEGER, title TEXT
      );
      CREATE TABLE message_nodes(
        row_id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT, node_id INTEGER, parent_node_id INTEGER, created_at INTEGER,
        chat_message TEXT, metadata TEXT,
        UNIQUE(session_id,node_id)
      );
    `);
    db.prepare('INSERT INTO sessions VALUES(?,?,?,?,?,?,?)').run(
      's1', '/tmp/work', 'swe-2-1-xhigh', 8, 990, 1000, 'rewrite session'
    );
    const ins = db.prepare('INSERT INTO message_nodes(session_id,node_id,parent_node_id,created_at,chat_message,metadata) VALUES(?,?,?,?,?,NULL)');
    ins.run('s1', 3, null, 992, JSON.stringify({ role: 'system', content: 'boot', metadata: {} }));
    // Same logical user input written twice (re-anchor), with inference work after each write.
    ins.run('s1', 4, 3, 993, JSON.stringify({ role: 'user', content: 'same prompt', message_id: 'm-1', metadata: { is_user_input: true } }));
    const a5 = assistant(5, 4, 'rw1', { input_tokens: 100, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 100, total_time_ms: 2000, ttft_ms: 300 }, 'part one', 994);
    ins.run('s1', ...a5);
    ins.run('s1', 6, 5, 995, JSON.stringify({ role: 'user', content: 'same prompt', message_id: 'm-1', metadata: { is_user_input: true } }));
    const a7 = assistant(7, 6, 'rw2', { input_tokens: 200, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 200, total_time_ms: 3000, ttft_ms: 400 }, 'part two final', 996);
    ins.run('s1', ...a7);
    // A genuinely new user input (different message_id) must still start a new turn.
    ins.run('s1', 8, 7, 997, JSON.stringify({ role: 'user', content: 'next prompt', message_id: 'm-2', metadata: { is_user_input: true } }));
    const a9 = assistant(9, 8, 'rw3', { input_tokens: 50, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 50, total_time_ms: 1000, ttft_ms: 200 }, 'next answer', 998);
    ins.run('s1', ...a9);
    db.prepare('UPDATE sessions SET main_chain_id = 9 WHERE id = ?').run('s1');
    db.close();

    const readDb = new DatabaseSync(dbPath, { readOnly: true });
    const turns = parseDevinSessionsDatabase(readDb, { maxRecentSessions: 10 });
    readDb.close();
    assert.equal(turns.length, 2);
    assert.match(turns[0].turnUid, /^devin:s1:u4$/);
    assert.equal(turns[0].outputTokens, 300);
    assert.equal(turns[0].replyPreview, 'part two final');
    assert.match(turns[1].turnUid, /^devin:s1:u8$/);
    assert.equal(turns[1].outputTokens, 50);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Devin parser reassembles a turn that straddles a mid-turn compaction', () => {
  const root = mkdtempSync(join(tmpdir(), 'atm-devin-straddle-'));
  try {
    const dbPath = join(root, 'sessions.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE sessions(
        id TEXT PRIMARY KEY, working_directory TEXT, model TEXT, main_chain_id INTEGER,
        created_at INTEGER, last_activity_at INTEGER, title TEXT
      );
      CREATE TABLE message_nodes(
        row_id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT, node_id INTEGER, parent_node_id INTEGER, created_at INTEGER,
        chat_message TEXT, metadata TEXT,
        UNIQUE(session_id,node_id)
      );
    `);
    db.prepare('INSERT INTO sessions VALUES(?,?,?,?,?,?,?)').run(
      's1', '/tmp/work', 'swe-2-1-xhigh', 12, 990, 1000, 'straddle session'
    );
    const ins = db.prepare('INSERT INTO message_nodes(session_id,node_id,parent_node_id,created_at,chat_message,metadata) VALUES(?,?,?,?,?,NULL)');
    // Pre-compaction era: user input plus in-progress inference work, all linked.
    ins.run('s1', 3, null, 992, JSON.stringify({ role: 'system', content: 'boot', metadata: {} }));
    ins.run('s1', 4, 3, 993, JSON.stringify({ role: 'user', content: 'long task', message_id: 'm-1', metadata: { is_user_input: true } }));
    const a5 = assistant(5, 4, 'sc1', { input_tokens: 1000, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 100, total_time_ms: 2000, ttft_ms: 300 }, 'part one', 994);
    ins.run('s1', ...a5);
    const a6 = assistant(6, 5, 'sc2', { input_tokens: 2000, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 200, total_time_ms: 3000, ttft_ms: 400 }, 'part two', 995);
    ins.run('s1', ...a6);
    // Compaction: the chain is re-rooted at node 10. Nodes 3-6 stay in the table but fall
    // off the visible chain. The turn's work continues as inference nodes 11-12 whose
    // parent links stop at the compaction root, so they can never reach input node 4.
    ins.run('s1', 10, null, 996, JSON.stringify({ role: 'system', content: 'compacted summary', metadata: {} }));
    const a11 = assistant(11, 10, 'sc3', { input_tokens: 4000, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 400, total_time_ms: 4000, ttft_ms: 500 }, 'part three', 997);
    ins.run('s1', ...a11);
    const a12 = assistant(12, 11, 'sc4', { input_tokens: 8000, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 800, total_time_ms: 5000, ttft_ms: 600 }, 'final part', 998);
    ins.run('s1', ...a12);
    db.prepare('UPDATE sessions SET main_chain_id = 12 WHERE id = ?').run('s1');
    db.close();

    const readDb = new DatabaseSync(dbPath, { readOnly: true });
    const turns = parseDevinSessionsDatabase(readDb, { maxRecentSessions: 10 });
    readDb.close();
    // Exactly one turn: pre- and post-compaction inference belong to the same logical
    // turn, anchored at the off-chain input node. No synthetic shard remains.
    assert.equal(turns.length, 1);
    assert.match(turns[0].turnUid, /^devin:s1:u4$/);
    assert.equal(turns[0].outputTokens, 1500);
    assert.equal(turns[0].totalInputTokens, 15000);
    assert.equal(turns[0].callCount, 4);
    assert.equal(turns[0].replyPreview, 'final part');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});


test('Devin parser globally dedupes snapshot copies and keeps compacted off-chain usage once', () => {
  const root = mkdtempSync(join(tmpdir(), 'atm-devin-snapshot-dedupe-'));
  try {
    const dbPath = join(root, 'sessions.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE sessions(
        id TEXT PRIMARY KEY, working_directory TEXT, model TEXT, main_chain_id INTEGER,
        created_at INTEGER, last_activity_at INTEGER, title TEXT
      );
      CREATE TABLE message_nodes(
        row_id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT, node_id INTEGER, parent_node_id INTEGER, created_at INTEGER,
        chat_message TEXT, metadata TEXT,
        UNIQUE(session_id,node_id)
      );
    `);
    db.prepare('INSERT INTO sessions VALUES(?,?,?,?,?,?,?)').run(
      's1', '/tmp/work', 'swe-2-1-xhigh', 12, 990, 1000, 'snapshot session'
    );
    const ins = db.prepare('INSERT INTO message_nodes(session_id,node_id,parent_node_id,created_at,chat_message,metadata) VALUES(?,?,?,?,?,NULL)');
    const user = (nodeId, parent, text, messageId, createdSec) => ins.run(
      's1', nodeId, parent, createdSec,
      JSON.stringify({ role: 'user', content: text, message_id: messageId, metadata: { is_user_input: true } })
    );
    const usage = (input, output) => ({
      input_tokens: input,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
      output_tokens: output,
      total_time_ms: 1000,
      ttft_ms: 100,
    });
    ins.run('s1', 3, null, 992, JSON.stringify({ role: 'system', content: 'boot', metadata: {} }));
    user(4, 3, 'first prompt', 'm-1', 993);
    ins.run('s1', ...assistant(5, 4, 'snap-r1', usage(100, 100), 'first original', 994));
    // Re-anchor of the same logical input: the copied r1 response must not be counted again.
    user(6, 5, 'first prompt', 'm-1', 995);
    ins.run('s1', ...assistant(7, 6, 'snap-r1', usage(100, 100), 'first copied', 996));
    ins.run('s1', ...assistant(8, 7, 'snap-r2', usage(200, 200), 'first continued', 997));
    // A later input carries another snapshot of the earlier history. Those copies must not move
    // r1/r2 into the second turn; only genuinely new r3 belongs there.
    user(9, 8, 'second prompt', 'm-2', 998);
    ins.run('s1', ...assistant(10, 9, 'snap-r1', usage(100, 100), 'first recopied', 999));
    ins.run('s1', ...assistant(11, 10, 'snap-r2', usage(200, 200), 'continued recopied', 1000));
    ins.run('s1', ...assistant(12, 11, 'snap-r3', usage(50, 50), 'second answer', 1001));
    db.close();

    const readDb = new DatabaseSync(dbPath, { readOnly: true });
    const turns = parseDevinSessionsDatabase(readDb, { maxRecentSessions: 10 });
    readDb.close();
    assert.equal(turns.length, 2);
    assert.equal(turns[0].turnUid, 'devin:s1:u4');
    assert.equal(turns[0].callCount, 2);
    assert.equal(turns[0].totalInputTokens, 300);
    assert.equal(turns[0].outputTokens, 300);
    assert.equal(turns[1].turnUid, 'devin:s1:u9');
    assert.equal(turns[1].callCount, 1);
    assert.equal(turns[1].totalInputTokens, 50);
    assert.equal(turns[1].outputTokens, 50);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('DevinAdapter full scan prunes obsolete parser-era Devin turns', async () => {
  const root = mkdtempSync(join(tmpdir(), 'atm-devin-prune-'));
  try {
    makeFixture(root);
    mkdirSync(join(root, 'state'), { recursive: true });
    const store = new TurnStore(join(root, 'state', 'meter.db'));
    const adapter = new DevinAdapter({ store, devinRoot: root, isEnabled: () => true });
    const probeDb = new DatabaseSync(join(root, 'sessions.db'), { readOnly: true });
    const probeTurns = parseDevinSessionsDatabase(probeDb, { maxRecentSessions: Infinity });
    probeDb.close();
    store.upsertTurn({ ...probeTurns[0], turnUid: 'devin:s1:u999' });
    assert.equal(store.db.prepare("SELECT COUNT(*) n FROM turns WHERE tool='devin'").get().n, 1);
    await adapter.scan({ maxRecentSessions: Infinity });
    adapter.stop();
    assert.equal(store.db.prepare("SELECT COUNT(*) n FROM turns WHERE turn_uid='devin:s1:u999'").get().n, 0);
    assert.equal(store.db.prepare("SELECT COUNT(*) n FROM turns WHERE tool='devin'").get().n, probeTurns.length);
    store.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('parseDevinSessionRows parses raw chat_message rows without pre-populated _msg', () => {
  const session = { id: 'raw-s1', working_directory: '/tmp/work', model: 'swe-2-1-max', main_chain_id: 2 };
  const rows = [
    {
      node_id: 1,
      parent_node_id: null,
      created_at: 1000,
      chat_message: JSON.stringify({ role: 'user', content: 'hi', metadata: { is_user_input: true } }),
    },
    {
      node_id: 2,
      parent_node_id: 1,
      created_at: 1005,
      chat_message: JSON.stringify({
        role: 'assistant',
        content: 'hello devin',
        metadata: {
          request_id: 'raw-r1',
          generation_model: 'swe-2-1-max',
          started_generation_at: '2026-12-11T00:00:00.000Z',
          created_at: '2026-12-11T00:00:02.000Z',
          metrics: { input_tokens: 100, cache_read_tokens: 900, cache_creation_tokens: 0, output_tokens: 200, total_time_ms: 2000, ttft_ms: 200 },
        },
      }),
    },
  ];
  const turns = parseDevinSessionRows(session, rows);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].replyPreview, 'hello devin');
  assert.equal(turns[0].outputTokens, 200);
});
