import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TurnStore } from '../packages/daemon/src/store.mjs';
import { createMeterServer } from '../packages/daemon/src/server.mjs';

function seedTurns(store) {
  const base = Date.now() - 10_000;
  for (let i = 0; i < 30; i += 1) {
    store.upsertTurn({
      turnUid: `codex:s${i % 3}:t${i}`,
      tool: i % 2 === 0 ? 'codex' : 'claude',
      sessionId: `s${i % 3}`,
      turnId: `t${i}`,
      model: i % 2 === 0 ? 'gpt-6.1-sol' : 'claude-opus-4-6',
      workspacePath: i % 2 === 0 ? '/tmp/alpha-proj' : '/tmp/beta-proj',
      completedAtMs: base + i * 1000,
      totalInputTokens: 1000 + i,
      outputTokens: 100 + i,
      replyPreview: i === 7 ? 'fixed the flaky search test' : 'ok',
    });
  }
  return base;
}

test('TurnStore.searchTurns filters by q/tool/model/workspace/date and paginates with cursor', () => {
  const store = new TurnStore(':memory:');
  const base = seedTurns(store);

  const page1 = store.searchTurns({ limit: 10 });
  assert.equal(page1.turns.length, 10);
  assert.ok(page1.nextCursor);
  const page2 = store.searchTurns({ limit: 10, cursor: page1.nextCursor });
  assert.equal(page2.turns.length, 10);
  const ids1 = new Set(page1.turns.map((t) => t.turnUid));
  assert.equal(page2.turns.some((t) => ids1.has(t.turnUid)), false);
  const page3 = store.searchTurns({ limit: 10, cursor: page2.nextCursor });
  assert.equal(page3.turns.length, 10);
  assert.equal(page3.nextCursor, null);

  const byTool = store.searchTurns({ tool: 'claude', limit: 200 });
  assert.ok(byTool.turns.length > 0);
  assert.equal(byTool.turns.every((t) => t.tool === 'claude'), true);

  const byQ = store.searchTurns({ q: 'flaky search', limit: 200 });
  assert.equal(byQ.turns.length, 1);
  assert.equal(byQ.turns[0].turnId, 't7');

  const byWs = store.searchTurns({ workspace: 'alpha', limit: 200 });
  assert.equal(byWs.turns.every((t) => t.workspacePath?.includes('alpha')), true);

  const byModel = store.searchTurns({ model: 'opus', limit: 200 });
  assert.equal(byModel.turns.every((t) => t.model.includes('opus')), true);

  const ranged = store.searchTurns({ fromMs: base + 5000, toMs: base + 9000, limit: 200 });
  assert.equal(ranged.turns.every((t) => t.completedAtMs >= base + 5000 && t.completedAtMs <= base + 9000), true);
  store.close();
});

test('GET /v1/turns/search serves filtered paginated results over HTTP', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'atm-search-'));
  const meter = createMeterServer({
    requireAuthToken: false,
    port: 0,
    dbPath: join(tmpDir, 'meter.db'),
    stateDir: tmpDir,
    enableWatchers: false,
    enableCdp: false,
    enableAntigravityRpc: false,
    enableQuotaProbe: false,
    enableExternalProviders: false,
  });
  try {
    seedTurns(meter.store);
    const { port } = await meter.start();
    const base = `http://127.0.0.1:${port}`;
    const res = await fetch(`${base}/v1/turns/search?q=${encodeURIComponent('flaky')}&limit=5`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.turns.length, 1);
    assert.equal(body.turns[0].turnId, 't7');

    const paged = await (await fetch(`${base}/v1/turns/search?limit=10`)).json();
    assert.equal(paged.turns.length, 10);
    assert.ok(paged.nextCursor);
    const page2 = await (await fetch(`${base}/v1/turns/search?limit=10&cursor=${encodeURIComponent(paged.nextCursor)}`)).json();
    assert.equal(page2.turns.length, 10);
  } finally {
    await meter.stop();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
