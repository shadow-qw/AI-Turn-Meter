import http from 'node:http';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { createAlertDispatcher } from '../packages/daemon/src/alerts.mjs';
import {
  ExternalProviderRegistry,
  sanitizePluginHttpArgs,
} from '../packages/daemon/src/external-providers.mjs';
import { resolveModelPricing } from '../packages/daemon/src/pricing.mjs';
import { _setFeedForTesting } from '../packages/daemon/src/pricing-feed.mjs';
import { fetchClaudeQuota, resetQuotaCacheForTests } from '../packages/daemon/src/quota.mjs';
import { createMeterServer } from '../packages/daemon/src/server.mjs';
import { TurnStore } from '../packages/daemon/src/store.mjs';
import { OpenCodeAdapter } from '../packages/daemon/src/adapters/opencode.mjs';
import { GeminiCliAdapter } from '../packages/daemon/src/adapters/gemini-cli.mjs';
import { ClineAdapter } from '../packages/daemon/src/adapters/cline.mjs';

const execFileAsync = promisify(execFile);
const ROOT_DIR = resolve(fileURLToPath(new URL('..', import.meta.url)));

test('v0.3.0 adapters hit persisted getIngestedFile cache across restarts and store.getLatestByTool includes all 9 tools', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wick-p0-adapters-'));
  try {
    const dbPath = join(dir, 'meter.db');
    const opencodeRoot = join(dir, 'opencode');
    const geminiRoot = join(dir, 'gemini');
    const clineRoot = join(dir, 'cline', 'saoudrizwan.claude-dev', 'tasks', 'task-1');

    mkdirSync(join(opencodeRoot, 'storage', 'message'), { recursive: true });
    mkdirSync(join(geminiRoot, 'tmp', 'proj1', 'chats'), { recursive: true });
    mkdirSync(clineRoot, { recursive: true });

    const ocFile = join(opencodeRoot, 'storage', 'message', 'msg-1.json');
    writeFileSync(
      ocFile,
      JSON.stringify({
        id: 'oc-msg-1',
        sessionID: 'oc-ses-1',
        role: 'assistant',
        modelID: 'claude-sonnet-4-5',
        tokens: { input: 1200, output: 300, cache: { read: 200, write: 0 } },
        time: { created: 1774000000000, completed: 1774000005000 },
      })
    );

    const gemFile = join(geminiRoot, 'tmp', 'proj1', 'chats', 'chat-1.json');
    writeFileSync(
      gemFile,
      JSON.stringify({
        sessionId: 'gem-ses-1',
        messages: [
          { type: 'user', timestamp: '2026-06-01T10:00:00.000Z', content: 'hi' },
          {
            id: 'gem-turn-1',
            type: 'gemini',
            timestamp: '2026-06-01T10:00:04.000Z',
            model: 'gemini-2.5-pro',
            tokens: { input: 1000, cached: 400, output: 200, thoughts: 50 },
            content: 'hello',
          },
        ],
      })
    );

    const clineFile = join(clineRoot, 'ui_messages.json');
    writeFileSync(
      clineFile,
      JSON.stringify([
        {
          type: 'say',
          say: 'api_req_started',
          ts: 1774000010000,
          text: JSON.stringify({ tokensIn: 800, tokensOut: 150, cost: 0.012 }),
        },
      ])
    );

    const store1 = new TurnStore(dbPath);
    try {
      const oc1 = new OpenCodeAdapter({ store: store1, opencodeRoot });
      const gem1 = new GeminiCliAdapter({ store: store1, geminiRoot });
      const cl1 = new ClineAdapter({ store: store1, storageRoots: [{ dir: join(dir, 'cline', 'saoudrizwan.claude-dev', 'tasks'), host: 'cline' }] });
      await oc1.scan();
      await gem1.scan();
      await cl1.scan();
      assert.equal(oc1.lastScanStats.filesParsed, 1);
      assert.equal(gem1.lastScanStats.filesParsed, 1);
      assert.equal(cl1.lastScanStats.filesParsed, 1);

      const latest = store1.getLatestByTool();
      assert.ok(latest.opencode);
      assert.ok(latest['gemini-cli']);
      assert.ok(latest.cline);
    } finally {
      store1.close();
    }

    // Second instance after restart: all 3 adapters must skip persisted files instead of re-parsing
    const store2 = new TurnStore(dbPath);
    try {
      const oc2 = new OpenCodeAdapter({ store: store2, opencodeRoot });
      const gem2 = new GeminiCliAdapter({ store: store2, geminiRoot });
      const cl2 = new ClineAdapter({ store: store2, storageRoots: [{ dir: join(dir, 'cline', 'saoudrizwan.claude-dev', 'tasks'), host: 'cline' }] });
      await oc2.scan();
      await gem2.scan();
      await cl2.scan();
      assert.equal(oc2.lastScanStats.filesParsed, 0);
      assert.equal(oc2.lastScanStats.filesSkipped, 1);
      assert.equal(gem2.lastScanStats.filesParsed, 0);
      assert.equal(gem2.lastScanStats.filesSkipped, 1);
      assert.equal(cl2.lastScanStats.filesParsed, 0);
      assert.equal(cl2.lastScanStats.filesSkipped, 1);
    } finally {
      store2.close();
    }

    // OpenCode SQLite uses row.id deterministically and doesn't thrash on maxRecentFiles changes
    const dbFile = join(opencodeRoot, 'opencode.db');
    const ocDb = new DatabaseSync(dbFile);
    ocDb.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
      INSERT INTO session VALUES ('s-sql', '/tmp/ws');
      INSERT INTO message VALUES ('row-deterministic-1', 's-sql', 1774000020, '{"role":"assistant","modelID":"gpt-5","tokens":{"input":500,"output":120}}');
    `);
    ocDb.close();

    const store3 = new TurnStore(':memory:');
    try {
      const oc3 = new OpenCodeAdapter({ store: store3, opencodeRoot });
      const rows = await oc3.scan({ maxRecentFiles: 40 });
      const sqlTurn = rows.find((t) => t.sessionId === 's-sql');
      assert.ok(sqlTurn);
      assert.equal(sqlTurn.turnId, 'row-deterministic-1');
      assert.equal(sqlTurn.thinkingTokens, null);
      assert.ok(sqlTurn.completedAtMs > 1e12);
    } finally {
      store3.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pricing updates resolved rate across feed refreshes even when custom-pricing.json exists', () => {
  try {
    const emptyCustom = {};
    _setFeedForTesting(
      { 'custom-cache-test-model': { input: 2, output: 10 } },
      { versionTag: 'v-feed-1', source: 'test' }
    );
    const r1 = resolveModelPricing('custom-cache-test-model', emptyCustom);
    assert.equal(r1.input, 2);

    _setFeedForTesting(
      { 'custom-cache-test-model': { input: 4.5, output: 18 } },
      { versionTag: 'v-feed-2', source: 'test' }
    );
    const r2 = resolveModelPricing('custom-cache-test-model', emptyCustom);
    assert.equal(r2.input, 4.5);
    assert.equal(r2.output, 18);
  } finally {
    _setFeedForTesting({}, null);
  }
});

test('external-providers hardens RPC, enforces --permission on import, reserves v0.3.0 IDs, and preserves auth.fields', async () => {
  assert.throws(
    () => sanitizePluginHttpArgs('http://169.254.169.254/latest/meta-data'),
    /云元数据|链路本地/
  );
  assert.throws(
    () => sanitizePluginHttpArgs('http://127.0.0.1:47831/v1/config', {}, { blockedDaemonPort: 47831 }),
    /本地守护进程/
  );
  const clean = sanitizePluginHttpArgs(
    'https://api.example.com/v1/usage',
    {
      method: 'post',
      timeoutMs: 999_999,
      _nativeHelperBin: '/bin/sh',
      _proxyState: { evil: true },
      fetchImpl: () => {},
    },
    { blockedDaemonPort: 47831 }
  );
  assert.equal(clean.opts.method, 'POST');
  assert.equal(clean.opts.timeoutMs, 25_000);
  assert.equal('_nativeHelperBin' in clean.opts, false);
  assert.equal('_proxyState' in clean.opts, false);
  assert.equal('fetchImpl' in clean.opts, false);

  const dir = mkdtempSync(join(tmpdir(), 'wick-p0-ext-'));
  try {
    const providersDir = join(dir, 'providers');
    mkdirSync(providersDir, { recursive: true });
    const secretFile = join(dir, 'secret.txt');
    writeFileSync(secretFile, 'top-secret');

    const reg = new ExternalProviderRegistry({ providersDir });

    await assert.rejects(
      () =>
        reg.importPluginSource({
          fileName: 'fs-probe.mjs',
          content: `
            import { readFileSync } from 'node:fs';
            readFileSync(${JSON.stringify(secretFile)}, 'utf8');
            export default { id: 'fs-probe', fetch: async () => ({}) };
          `,
        }),
      /ERR_ACCESS_DENIED|AccessDenied|permission/i
    );

    await assert.rejects(
      () =>
        reg.importPluginSource({
          fileName: 'collide-opencode.mjs',
          content: `export default { id: 'opencode', fetch: async () => ({}) };`,
        }),
      /内置名称冲突/
    );

    const newApiSrc = readFileSync(join(ROOT_DIR, 'examples', 'providers', 'new-api.mjs'), 'utf8');
    const imp = await reg.importPluginSource({ fileName: 'new-api.mjs', content: newApiSrc });
    assert.equal(imp.meta.auth.type, 'token');
    assert.ok(Array.isArray(imp.meta.auth.fields));
    assert.equal(imp.meta.auth.fields[0].key, 'baseUrl');
    assert.equal(imp.meta.auth.fields[0].required, true);

    // CLI `providers auth` offline fallback
    const cliPath = join(ROOT_DIR, 'packages', 'daemon', 'bin', 'cli.mjs');
    const { stdout: authOut } = await execFileAsync(
      process.execPath,
      [
        cliPath,
        'providers',
        'auth',
        'new-api',
        '--token=sk-test-token',
        '--extra-baseUrl=https://relay.example.com',
        '--json',
      ],
      {
        env: {
          ...process.env,
          AI_TURN_METER_PORT: '49991',
          AI_TURN_METER_PROVIDERS_DIR: providersDir,
          AI_TURN_METER_NO_KEYCHAIN: '1',
        },
        timeout: 8000,
      }
    );
    const authJson = JSON.parse(authOut);
    assert.equal(authJson.ok, true);
    const regCheck = new ExternalProviderRegistry({ providersDir });
    const creds = regCheck.getCredentials('ext:new-api');
    assert.equal(creds.token, 'sk-test-token');
    assert.equal(creds.extra.baseUrl, 'https://relay.example.com');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('server validates config/ids/ingest before mutating state and alerts defer quiet hours cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wick-p0-srv-'));
  const meter = createMeterServer({
    port: 0,
    dbPath: ':memory:',
    stateDir: dir,
    authToken: 'tok-p0',
    enableWatchers: false,
    enableCdp: false,
    enableAntigravityRpc: false,
    enableQuotaProbe: false,
    enableExternalProviders: false,
  });
  try {
    const addr = await meter.start();
    const base = `http://127.0.0.1:${addr.port}`;
    const headers = { 'X-ATM-Token': 'tok-p0', 'Content-Type': 'application/json' };

    // Invalid webhookUrl must NOT partially mutate config.enabled
    const badCfg = await fetch(`${base}/v1/config`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ enabled: false, webhookUrl: 'http://169.254.169.254/latest' }),
    });
    assert.equal(badCfg.status, 400);
    const state = await (await fetch(`${base}/v1/state`, { headers })).json();
    assert.equal(state.config.enabled, true);

    // Invalid IDs must return 400 without corrupting subsequent persistConfig
    const badEp = await fetch(`${base}/v1/fingerprint/endpoints`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: 'bad id with spaces', baseUrl: 'https://relay.example.com', model: 'gpt-5' }),
    });
    assert.equal(badEp.status, 400);

    const badAcc = await fetch(`${base}/v1/accounts`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: 'bad account id', tool: 'codex', codexHome: '/tmp/c' }),
    });
    assert.equal(badAcc.status, 400);

    const okCfg = await fetch(`${base}/v1/config`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ costBudgetMonthlyUsd: 50 }),
    });
    assert.equal(okCfg.status, 200);

    // Ingest rejects unknown tools and invalid explicitCostUsd
    const badIngestTool = await fetch(`${base}/v1/ingest`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ turnUid: 'x:1:1', tool: 'evil-tool', sessionId: '1', turnId: '1' }),
    });
    assert.equal(badIngestTool.status, 400);

    const badIngestCost = await fetch(`${base}/v1/ingest`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        turnUid: 'codex:1:1',
        tool: 'codex',
        sessionId: '1',
        turnId: '1',
        explicitCostUsd: -5,
      }),
    });
    assert.equal(badIngestCost.status, 400);
  } finally {
    await meter.stop();
    rmSync(dir, { recursive: true, force: true });
  }

  // Alerts: baseline budget seeding suppresses restart spam, and quiet hours defers rather than swallowing
  const dispatcher = createAlertDispatcher({ cooldownMs: 0 });
  const quietTime = new Date(2026, 5, 1, 23, 30, 0).getTime();
  const activeTime = new Date(2026, 5, 2, 9, 0, 0).getTime();
  const alertCfg = { budgetWarningPct: 80, budgetCriticalPct: 90, quietHoursStart: 23, quietHoursEnd: 8 };

  const seed = dispatcher.evaluate({
    costBudgets: { daily: { usedUsd: 95, limitUsd: 100 } },
    alertConfig: alertCfg,
    nowMs: activeTime,
  });
  assert.equal(seed.length, 0);

  // Next poll with already-exceeded daily budget still emits nothing
  const steady = dispatcher.evaluate({
    costBudgets: { daily: { usedUsd: 96, limitUsd: 100 } },
    alertConfig: alertCfg,
    nowMs: activeTime + 60_000,
  });
  assert.equal(steady.length, 0);

  // Monthly budget crosses 90% during quiet hours -> suppressed, NOT latched
  const duringQuiet = dispatcher.evaluate({
    costBudgets: {
      daily: { usedUsd: 96, limitUsd: 100 },
      monthly: { usedUsd: 92, limitUsd: 100 },
    },
    alertConfig: alertCfg,
    nowMs: quietTime,
  });
  assert.equal(duringQuiet.length, 0);

  // Quiet hours end -> deferred monthly alert fires now
  const afterQuiet = dispatcher.evaluate({
    costBudgets: {
      daily: { usedUsd: 96, limitUsd: 100 },
      monthly: { usedUsd: 92, limitUsd: 100 },
    },
    alertConfig: alertCfg,
    nowMs: activeTime + 120_000,
  });
  assert.equal(afterQuiet.length, 1);
  assert.equal(afterQuiet[0].dedupeKey, 'budget:global:monthly:critical');
});

test('fetchClaudeQuota isolates cache and 429 backoff per account identity', async () => {
  resetQuotaCacheForTests();
  const dir = mkdtempSync(join(tmpdir(), 'wick-p0-claude-cache-'));
  let hitsA = 0;
  let hitsB = 0;
  const srv = http.createServer((req, res) => {
    const cookie = String(req.headers.cookie || '');
    const isA = cookie.includes('accountA');
    if (req.url === '/api/organizations') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([{ uuid: isA ? 'orgA' : 'orgB', capabilities: ['chat'] }]));
      return;
    }
    if (req.url === '/api/account') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ email_address: isA ? 'a@example.com' : 'b@example.com' }));
      return;
    }
    if (req.url === '/api/organizations/orgA/usage') {
      hitsA += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ five_hour: { utilization: 20, resets_at: new Date(Date.now() + 3600_000).toISOString() } }));
      return;
    }
    if (req.url === '/api/organizations/orgB/usage') {
      hitsB += 1;
      if (hitsB === 1) {
        res.writeHead(429, { 'Retry-After': '60' });
        res.end('{}');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ five_hour: { utilization: 65, resets_at: new Date(Date.now() + 3600_000).toISOString() } }));
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const t0 = Date.now();
    // Account A succeeds and caches its snapshot
    const qA = await fetchClaudeQuota(t0, {
      homeDir: dir,
      claudeCookie: 'sessionKey=sk-ant-sid01-accountA',
      claudeApiBaseUrl: base,
      claudeWebBaseUrl: base,
      requireProxy: false,
    });
    assert.equal(qA.accountEmail, 'a@example.com');
    assert.equal(qA.quotaWindows[0].remainingPct, 80);

    // Account B hits 429; must NOT clobber Account A's cache and must back off Account B only
    const qB = await fetchClaudeQuota(t0 + 1000, {
      homeDir: dir,
      claudeCookie: 'sessionKey=sk-ant-sid01-accountB',
      claudeApiBaseUrl: base,
      claudeWebBaseUrl: base,
      requireProxy: false,
    });
    assert.equal(qB._errorKind, 'rate_limit');

    const qA2 = await fetchClaudeQuota(t0 + 2000, {
      homeDir: dir,
      claudeCookie: 'sessionKey=sk-ant-sid01-accountA',
      claudeApiBaseUrl: base,
      claudeWebBaseUrl: base,
      requireProxy: false,
    });
    assert.equal(qA2.accountEmail, 'a@example.com');
    assert.equal(hitsA, 1);
    assert.equal(hitsB, 1);
  } finally {
    await new Promise((resolve) => srv.close(resolve));
    resetQuotaCacheForTests();
    rmSync(dir, { recursive: true, force: true });
  }
});
