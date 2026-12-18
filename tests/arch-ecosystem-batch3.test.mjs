import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BUILT_IN_TOOLS,
  CARD_TOOL_KEYS,
  CDP_TOOL_KEYS,
  CLI_ONLY_TOOL_KEYS,
  QUOTA_TOOL_KEYS,
  RESERVED_TOOL_IDS,
  TOOL_KEYS,
  TOOL_KEY_SET,
  TOOL_LABELS,
  buildDefaultToolFlags,
  isBuiltInTool,
  normalizeBuiltInTool,
} from '../packages/daemon/src/tools.mjs';
import { TOOL_LABELS as FORMAT_TOOL_LABELS } from '../packages/daemon/src/format.mjs';
import { TurnStore, INGEST_PARSER_REV } from '../packages/daemon/src/store.mjs';
import { readStatuslineFastOffline } from '../packages/daemon/src/statusline.mjs';
import { createMeterServer } from '../packages/daemon/src/server.mjs';
import { createDefaultMcpClient, handleMcpMessage } from '../packages/daemon/src/mcp-server.mjs';
import { computeCostBudgets } from '../packages/daemon/src/server/metrics.mjs';

test('tools.mjs exports consistent built-in ToolRegistry across format.mjs and helpers', () => {
  assert.equal(BUILT_IN_TOOLS.length, 9);
  assert.equal(TOOL_KEYS.length, 9);
  assert.equal(CARD_TOOL_KEYS.length, 9);
  assert.deepEqual(new Set(CARD_TOOL_KEYS), TOOL_KEY_SET);
  assert.deepEqual(TOOL_LABELS, FORMAT_TOOL_LABELS);
  assert.equal(RESERVED_TOOL_IDS.has('all'), true);
  for (const k of TOOL_KEYS) {
    assert.equal(RESERVED_TOOL_IDS.has(k), true);
    assert.equal(isBuiltInTool(k), true);
    assert.equal(normalizeBuiltInTool(k.toUpperCase()), k);
  }
  assert.equal(isBuiltInTool('ext:custom'), false);
  assert.equal(normalizeBuiltInTool('nonexistent'), null);
  assert.deepEqual(CDP_TOOL_KEYS, ['antigravity']);
  assert.deepEqual(CLI_ONLY_TOOL_KEYS, ['opencode', 'gemini-cli']);
  assert.equal(QUOTA_TOOL_KEYS.includes('codex'), true);
  assert.equal(QUOTA_TOOL_KEYS.includes('cline'), false);
  const flags = buildDefaultToolFlags(false);
  assert.equal(Object.keys(flags).length, 9);
  assert.equal(flags.codex, false);
});

test('readStatuslineFastOffline reads daily_rollup and latest turn without instantiating TurnStore', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'atm-batch3-sl-'));
  const dbPath = join(dir, 'meter.db');
  const nowMs = Date.now();
  try {
    const store = new TurnStore(dbPath, { customPricingPath: null });
    store.upsertTurn({
      turnUid: 'codex:s1:t1',
      tool: 'codex',
      host: 'codex-cli',
      sessionId: 's1',
      turnId: 't1',
      model: 'gpt-5',
      completedAtMs: nowMs - 2000,
      totalInputTokens: 1000,
      uncachedInputTokens: 200,
      cacheReadTokens: 800,
      cacheWriteTokens: 0,
      outputTokens: 200,
      tps: 50,
      tpsMethod: 'streaming_decode',
    });
    store.close();
    assert.ok(INGEST_PARSER_REV >= 5);

    const offline = await readStatuslineFastOffline(dbPath, { nowMs });
    assert.ok(offline);
    assert.equal(offline.usage.totals.turnCount, 1);
    assert.equal(offline.usage.totals.totalInputTokens, 1000);
    assert.equal(offline.usage.totals.outputTokens, 200);
    assert.equal(offline.usage.totals.totalTokens, 1200);
    assert.equal(offline.usage.totals.cacheRatePct, 80);
    assert.ok(offline.usage.totals.estimatedCostUsd > 0);
    assert.equal(offline.latestTurn?.model, 'gpt-5');
    assert.equal(offline.latestTurn?.tps, 50);

    assert.equal(await readStatuslineFastOffline(join(dir, 'missing.db'), { nowMs }), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('GET /v1/statusline, toolBudgets config, and live MCP client read-only tools', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'atm-batch3-srv-'));
  const srv = createMeterServer({
    port: 0,
    dbPath: join(dir, 'meter.db'),
    stateDir: dir,
    enableWatchers: false,
    enableQuotaProbe: false,
    enableStatusProbe: false,
    enableExternalProviders: false,
    useKeychain: false,
  });

  try {
    const started = await srv.start();
    const port = started.port;
    const base = `http://127.0.0.1:${port}`;
    const nowMs = Date.now();

    srv.store.upsertTurn({
      turnUid: 'claude:ses-b3:t1',
      tool: 'claude',
      host: 'claude-code',
      sessionId: 'ses-b3',
      turnId: 't1',
      model: 'claude-sonnet-4-6',
      workspacePath: '/tmp/wick-demo',
      completedAtMs: nowMs - 5000,
      totalInputTokens: 2000,
      uncachedInputTokens: 500,
      cacheReadTokens: 1500,
      cacheWriteTokens: 0,
      outputTokens: 300,
      tps: 64,
      tpsMethod: 'streaming_decode',
    });

    const authHeaders = { 'x-atm-token': srv.authToken };
    // Save toolBudgets via authenticated POST /v1/config
    const cfgRes = await fetch(`${base}/v1/config`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...authHeaders,
      },
      body: JSON.stringify({
        toolBudgets: {
          claude: { dailyUsd: 5.0, monthlyUsd: 80.0 },
        },
      }),
    });
    assert.equal(cfgRes.status, 200);

    const getCfgRes = await fetch(`${base}/v1/config`, { headers: authHeaders });
    assert.equal(getCfgRes.status, 200);
    const getCfg = await getCfgRes.json();
    assert.deepEqual(getCfg.toolBudgets, { claude: { dailyUsd: 5, monthlyUsd: 80 } });

    // Fast read-only GET /v1/statusline returns today totals, latestTurn, and costBudgets.byTool
    const slRes = await fetch(`${base}/v1/statusline?days=1`, { headers: authHeaders });
    assert.equal(slRes.status, 200);
    const slData = await slRes.json();
    assert.equal(slData.usage.totals.turnCount, 1);
    assert.equal(slData.latestTurn?.tool, 'claude');
    assert.equal(slData.latestTurn?.model, 'claude-sonnet-4-6');
    assert.equal(slData.usage.costBudgets?.byTool?.claude?.daily?.limitUsd, 5);
    assert.equal(slData.usage.costBudgets?.byTool?.claude?.monthly?.limitUsd, 80);

    // Direct metrics helper test
    const directBudgets = computeCostBudgets({
      store: srv.store,
      config: { toolBudgets: { claude: { weeklyUsd: 25 } } },
      nowMs,
    });
    assert.equal(directBudgets?.byTool?.claude?.weekly?.limitUsd, 25);

    // Live default MCP client backed by daemon HTTP endpoints
    const mcpClient = createDefaultMcpClient({ port, token: srv.authToken });
    const slMcp = await handleMcpMessage(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_statusline', arguments: {} } },
      { client: mcpClient }
    );
    const slText = JSON.parse(slMcp.result.content[0].text).text;
    assert.match(slText, /1 turns/);

    const sesMcp = await handleMcpMessage(
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_recent_sessions', arguments: { limit: 5 } } },
      { client: mcpClient }
    );
    const sesData = JSON.parse(sesMcp.result.content[0].text);
    assert.equal(sesData.sessions.length, 1);
    assert.equal(sesData.sessions[0].sessionId, 'ses-b3');

    const tlMcp = await handleMcpMessage(
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'get_session_timeline', arguments: { tool: 'claude', sessionId: 'ses-b3' } },
      },
      { client: mcpClient }
    );
    assert.equal(JSON.parse(tlMcp.result.content[0].text).summary.turnCount, 1);

    const anMcp = await handleMcpMessage(
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'get_analytics', arguments: { days: 7 } } },
      { client: mcpClient }
    );
    assert.equal(JSON.parse(anMcp.result.content[0].text).turnCount, 1);

    const prMcp = await handleMcpMessage(
      { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'get_pricing_overview', arguments: {} } },
      { client: mcpClient }
    );
    assert.ok(JSON.parse(prMcp.result.content[0].text).builtInModelCount > 0);
  } finally {
    await srv.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
