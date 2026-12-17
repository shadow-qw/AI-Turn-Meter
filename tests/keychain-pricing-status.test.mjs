import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
import { createKeychainStore, decodeKeychainSecret, isDefaultKeychainEnabled, KEYCHAIN_REF } from '../packages/daemon/src/keychain.mjs';
import { ExternalProviderRegistry } from '../packages/daemon/src/external-providers.mjs';
import { createMeterServer } from '../packages/daemon/src/server.mjs';
import { extractLitellmPricingTable, extractPricingTable, refreshPricingFeedNow, _setFeedForTesting } from '../packages/daemon/src/pricing-feed.mjs';
import { writeCustomPricingTemplateIfMissing } from '../packages/daemon/src/pricing.mjs';
import { createStatuspageMonitor, parseGcpIncidents, parseStatuspageSummary } from '../packages/daemon/src/statuspage.mjs';
import { TurnStore } from '../packages/daemon/src/store.mjs';

function makeMockKeychainRunner({ truncateLineAt = null, failOnWrite = null } = {}) {
  const store = new Map();
  const calls = [];
  const runner = (args, input) => {
    calls.push({ args, input });
    if (args[0] === '-i') {
      const rawLine = typeof truncateLineAt === 'number' ? String(input || '').slice(0, truncateLineAt) : String(input || '');
      const m = rawLine.match(/^add-generic-password -U -s (\S+) -a (\S+) -w (\S+)\s*$/);
      if (!m) return { status: 1, stdout: '', stderr: 'bad batch cmd' };
      if (typeof failOnWrite === 'function' && failOnWrite({ service: m[1], account: m[2], value: m[3], rawLine })) {
        return { status: 1, stdout: '', stderr: 'injected write failure' };
      }
      store.set(`${m[1]}::${m[2]}`, m[3]);
      return { status: 0, stdout: '', stderr: '' };
    }
    if (args[0] === 'find-generic-password') {
      const sIdx = args.indexOf('-s');
      const aIdx = args.indexOf('-a');
      const key = `${args[sIdx + 1]}::${args[aIdx + 1]}`;
      if (!store.has(key)) return { status: 44, stdout: '', stderr: 'not found' };
      return { status: 0, stdout: `${store.get(key)}\n`, stderr: '' };
    }
    if (args[0] === 'delete-generic-password') {
      const sIdx = args.indexOf('-s');
      const aIdx = args.indexOf('-a');
      const key = `${args[sIdx + 1]}::${args[aIdx + 1]}`;
      if (!store.has(key)) return { status: 44, stdout: '', stderr: 'not found' };
      store.delete(key);
      return { status: 0, stdout: '', stderr: '' };
    }
    return { status: 1, stdout: '', stderr: 'unknown op' };
  };
  return { store, calls, runner };
}

test('keychain store encodes secrets via stdin without exposing them in argv and disables in tests', () => {
  assert.equal(isDefaultKeychainEnabled('/Users/demo/.local/share/ai-turn-meter'), false);
  assert.equal(isDefaultKeychainEnabled(tmpdir()), false);

  const mock = makeMockKeychainRunner();
  const kc = createKeychainStore({ enabled: true, runner: mock.runner });
  assert.equal(kc.isAvailable(), true);

  const secret = 'session=abc; extra="中文\n换行"';
  assert.equal(kc.set('config:cursorCookie', secret), true);
  assert.equal(kc.get('config:cursorCookie'), secret);

  const batchCall = mock.calls.find((c) => c.args[0] === '-i');
  assert.ok(batchCall);
  assert.ok(!batchCall.args.join(' ').includes(secret));
  assert.match(batchCall.input, /-w atm-b64:[A-Za-z0-9+/=]+/);

  assert.throws(() => kc.set('bad key with space', 'x'), /Invalid keychain account/);
  assert.equal(kc.delete('config:cursorCookie'), true);
  assert.equal(kc.get('config:cursorCookie'), null);
});

test('server & external provider registry migrate plaintext secrets to keychain and toggle back cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'atm-kc-migrate-'));
  const providersDir = join(dir, 'providers');
  const dbPath = join(dir, 'meter.db');
  const cfgPath = join(dir, 'config.json');
  const credPath = join(dir, 'provider-credentials.json');
  const mock = makeMockKeychainRunner();
  const kc = createKeychainStore({ enabled: true, runner: mock.runner });

  writeFileSync(
    cfgPath,
    JSON.stringify({
      enabled: true,
      cursorCookie: 'cur-secret-cookie',
      claudeCookie: 'claude-secret-cookie',
      fingerprintEndpoints: [
        { id: 'ep-1', name: 'Test', protocol: 'openai', baseUrl: 'https://api.example.com', model: 'gpt-5', apiKey: 'sk-test-1234' },
      ],
    }),
    { mode: 0o600 }
  );
  writeFileSync(
    credPath,
    JSON.stringify({ 'ext:gw': { token: 'ext-tok-999', savedAtMs: 12345 } }),
    { mode: 0o600 }
  );

  const meter = createMeterServer({
    port: 0,
    dbPath,
    stateDir: dir,
    providersDir,
    enableWatchers: false,
    enableCdp: false,
    enableExternalProviders: true,
    keychain: kc,
  });

  try {
    const addr = await meter.start();
    const base = `http://127.0.0.1:${addr.port}`;
    const headers = { 'X-ATM-Token': meter.authToken, 'Content-Type': 'application/json' };

    const cfgDisk = JSON.parse(readFileSync(cfgPath, 'utf8'));
    assert.equal(cfgDisk.cursorCookie, KEYCHAIN_REF);
    assert.equal(cfgDisk.claudeCookie, KEYCHAIN_REF);
    assert.equal(cfgDisk.fingerprintEndpoints[0].apiKey, KEYCHAIN_REF);
    assert.equal(kc.get('config:cursorCookie'), 'cur-secret-cookie');
    assert.equal(kc.get('fingerprint:ep-1:apiKey'), 'sk-test-1234');

    const credDisk = JSON.parse(readFileSync(credPath, 'utf8'));
    assert.equal(credDisk['ext:gw']._keychain, true);
    assert.equal(credDisk['ext:gw'].token, undefined);
    assert.equal(JSON.parse(kc.get('provider:ext:gw:credentials')).token, 'ext-tok-999');

    const pub = await (await fetch(`${base}/v1/config`, { headers })).json();
    assert.equal(pub.secretStorage, 'keychain');
    assert.equal(pub.hasCursorCookie, true);
    assert.equal(pub.hasClaudeCookie, true);

    // Toggle off Keychain -> secrets restored to 0600 file and removed from Keychain
    const toggleRes = await (
      await fetch(`${base}/v1/config`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ useKeychain: false }),
      })
    ).json();
    assert.equal(toggleRes.config.secretStorage, 'file');
    const cfgDiskAfter = JSON.parse(readFileSync(cfgPath, 'utf8'));
    assert.equal(cfgDiskAfter.cursorCookie, 'cur-secret-cookie');
    assert.equal(kc.get('config:cursorCookie'), null);
    assert.equal(kc.get('provider:ext:gw:credentials'), null);

    // Delete endpoint cleans up cleanly
    const delRes = await (
      await fetch(`${base}/v1/fingerprint/endpoints?id=ep-1`, { method: 'DELETE', headers })
    ).json();
    assert.equal(delRes.deleted, true);
  } finally {
    await meter.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pricing feed merges models.dev + litellm, exposes /v1/pricing and unpriced models', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'atm-pricing-route-'));
  const prevMeta = null;
  try {
    const modelsDevMock = {
      alibaba: { models: { 'qwen3-coder': { cost: { input: 1.0, output: 4.0, cache_read: 0.1 } } } },
      minimax: { models: { 'minimax-m2': { cost: { input: 0.5, output: 2.0 } } } },
    };
    const litellmMock = {
      sample_spec: { input_cost_per_token: 0.001, output_cost_per_token: 0.002 },
      'qwen3-coder': { mode: 'chat', input_cost_per_token: 99e-6, output_cost_per_token: 99e-6 },
      'custom/vendor-new-model': { mode: 'chat', input_cost_per_token: 2e-6, output_cost_per_token: 8e-6, cache_read_input_token_cost: 0.2e-6 },
    };
    const md = extractPricingTable(modelsDevMock);
    assert.equal(md['qwen3-coder'].input, 1.0);
    assert.equal(md['minimax-m2'].output, 2.0);
    const ll = extractLitellmPricingTable(litellmMock);
    assert.equal(ll['vendor-new-model'].input, 2);
    assert.equal(ll['vendor-new-model'].cacheRead, 0.2);

    const meta = await refreshPricingFeedNow({
      stateDir: dir,
      force: true,
      fetchImpl: async (url) => ({
        ok: true,
        status: 200,
        json: async () => (String(url).includes('litellm') ? litellmMock : modelsDevMock),
      }),
    });
    assert.deepEqual(meta.sources, ['models.dev', 'litellm']);

    const meter = createMeterServer({
      port: 0,
      dbPath: join(dir, 'meter.db'),
      stateDir: dir,
      enableWatchers: false,
      enableCdp: false,
      enableExternalProviders: false,
    });
    try {
      const addr = await meter.start();
      const base = `http://127.0.0.1:${addr.port}`;
      const headers = { 'X-ATM-Token': meter.authToken, 'Content-Type': 'application/json' };
      meter.store.upsertTurn({
        turnUid: 'codex:s1:t-unpriced',
        tool: 'codex',
        host: 'codex',
        sessionId: 's1',
        turnId: 't-unpriced',
        model: 'brand-new-unpriced-xyz',
        completedAtMs: Date.now() - 1000,
        callCount: 1,
        totalInputTokens: 1000,
        uncachedInputTokens: 1000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 200,
      });

      const pricingBefore = await (await fetch(`${base}/v1/pricing`, { headers })).json();
      assert.equal(pricingBefore.unpricedModels.length, 1);
      assert.equal(pricingBefore.unpricedModels[0].model, 'brand-new-unpriced-xyz');
      assert.equal(pricingBefore.feed.source, 'models.dev + litellm');

      const initRes = await (
        await fetch(`${base}/v1/pricing/init-custom`, { method: 'POST', headers, body: '{}' })
      ).json();
      assert.equal(initRes.ok, true);
      assert.equal(initRes.created, true);

      const pricingAfterInit = await (await fetch(`${base}/v1/pricing`, { headers })).json();
      assert.equal(pricingAfterInit.customPricingExists, true);
      assert.equal(pricingAfterInit.customModelCount, 0);

      // Verify custom-pricing template helper is idempotent
      assert.equal(writeCustomPricingTemplateIfMissing(initRes.path).created, false);
    } finally {
      await meter.stop();
    }
  } finally {
    _setFeedForTesting(prevMeta);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('statuspage parsers & monitor extract active outages cleanly', async () => {
  const sp = parseStatuspageSummary(
    {
      status: { indicator: 'major', description: 'Partial System Outage' },
      incidents: [
        { id: 'i1', name: 'Elevated API Errors', impact: 'major', status: 'investigating', shortlink: 'https://st/1', updated_at: '2026-01-01T00:00:00Z' },
        { id: 'i2', name: 'Old Incident', impact: 'minor', status: 'resolved' },
      ],
    },
    'https://status.openai.com',
    1000
  );
  assert.equal(sp.indicator, 'major');
  assert.equal(sp.incidents.length, 1);
  assert.equal(sp.incidents[0].id, 'i1');

  const gcp = parseGcpIncidents(
    [
      { id: 'g1', service_name: 'Vertex AI Gemini API', external_desc: 'Latency spike', severity: 'high', uri: '/incidents/g1' },
      { id: 'g2', service_name: 'Cloud Spanner', external_desc: 'Unrelated', severity: 'high' },
      { id: 'g3', service_name: 'Gemini Code Assist', external_desc: 'Resolved', end: '2026-01-01T01:00:00Z' },
    ],
    'https://status.cloud.google.com',
    /\b(gemini|vertex\s*ai)\b/i,
    2000
  );
  assert.equal(gcp.indicator, 'major');
  assert.equal(gcp.incidents.length, 1);
  assert.equal(gcp.incidents[0].shortlink, 'https://status.cloud.google.com/incidents/g1');

  const mon = createStatuspageMonitor({
    fetcher: async (url) => {
      if (String(url).includes('status.cloud.google.com')) {
        return { status: 200, data: [{ id: 'g1', service_name: 'Gemini API', external_desc: 'Degraded', severity: 'low' }] };
      }
      if (String(url).includes('status.openai.com')) {
        return { status: 200, data: { status: { indicator: 'none', description: 'All Systems Operational' }, incidents: [] } };
      }
      return { status: 503, data: null };
    },
  });
  const res = await mon.refresh({ force: true, nowMs: 5000 });
  assert.equal(res.codex.indicator, 'none');
  assert.equal(res.antigravity.indicator, 'minor');
  assert.equal(res['gemini-cli'].indicator, 'minor');
});

test('cli.mjs search offline --from/--to filtering and providers auth header work', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'atm-cli-m1-'));
  const dbPath = join(dir, 'meter.db');
  const providersDir = join(dir, 'providers');
  try {
    const store = new TurnStore(dbPath);
    const t1 = Date.parse('2026-05-01T10:00:00Z');
    const t2 = Date.parse('2026-05-10T10:00:00Z');
    store.upsertTurn({
      turnUid: 'codex:s1:old',
      tool: 'codex',
      host: 'codex',
      sessionId: 's1',
      turnId: 'old',
      model: 'gpt-5',
      completedAtMs: t1,
      callCount: 1,
      totalInputTokens: 100,
      uncachedInputTokens: 100,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 50,
    });
    store.upsertTurn({
      turnUid: 'codex:s1:new',
      tool: 'codex',
      host: 'codex',
      sessionId: 's1',
      turnId: 'new',
      model: 'gpt-5',
      completedAtMs: t2,
      callCount: 1,
      totalInputTokens: 200,
      uncachedInputTokens: 200,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 60,
    });
    store.close();

    const out = execFileSync(
      process.execPath,
      [
        '--experimental-sqlite',
        'packages/daemon/bin/cli.mjs',
        'search',
        '--from=2026-05-05T00:00:00Z',
        '--to=2026-05-12T00:00:00Z',
        '--json',
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, AI_TURN_METER_DB: dbPath, AI_TURN_METER_PORT: '59991' },
      }
    );
    const parsed = JSON.parse(out);
    assert.equal(parsed.turns.length, 1);
    assert.equal(parsed.turns[0].turnId, 'new');

    const meter = createMeterServer({
      port: 0,
      dbPath,
      stateDir: dir,
      providersDir,
      enableWatchers: false,
      enableCdp: false,
      enableExternalProviders: true,
    });
    try {
      const addr = await meter.start();
      const { stdout: provOut } = await execFileAsync(
        process.execPath,
        ['--experimental-sqlite', 'packages/daemon/bin/cli.mjs', 'providers', '--json'],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            AI_TURN_METER_PORT: String(addr.port),
            AI_TURN_METER_TOKEN: meter.authToken,
          },
        }
      );
      const provJson = JSON.parse(provOut);
      assert.equal(provJson.providersDir, providersDir);
      assert.ok(Array.isArray(provJson.providers));
    } finally {
      await meter.stop();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('keychain store chunks incompressible and gzips compressible long secrets under 4095-byte security -i limit', () => {
  // Truncated base64 input must fail strict decoding instead of returning garbage
  assert.equal(decodeKeychainSecret('atm-b64:YWJjZGU'), null);
  assert.equal(decodeKeychainSecret('atm-gzb64:YWJj'), null);

  const mock = makeMockKeychainRunner({ truncateLineAt: 4095 });
  const kc = createKeychainStore({ enabled: true, runner: mock.runner });

  // 1) Large incompressible secret (~6200 chars)
  const incompressible = randomBytes(4650).toString('base64');
  assert.ok(incompressible.length >= 6200);
  assert.equal(kc.set('config:cursorCookie', incompressible), true);
  assert.equal(kc.get('config:cursorCookie'), incompressible);

  const batchCalls = mock.calls.filter((c) => c.args[0] === '-i');
  assert.ok(batchCalls.length >= 2);
  for (const call of batchCalls) {
    assert.ok(Buffer.byteLength(call.input, 'utf8') <= 3200);
    assert.ok(!call.args.join(' ').includes(incompressible.slice(0, 32)));
  }

  // Idempotent set makes zero additional -i writes
  const countBeforeIdempotent = mock.calls.filter((c) => c.args[0] === '-i').length;
  assert.equal(kc.set('config:cursorCookie', incompressible), true);
  assert.equal(mock.calls.filter((c) => c.args[0] === '-i').length, countBeforeIdempotent);

  // 2) Large compressible JSON secret (~5500 chars) uses atm-gzb64: or atm-v2:...:gz
  const compressible = JSON.stringify({
    cookie: 'session=' + 'abcd1234'.repeat(680),
    origin: 'https://example.com',
  });
  assert.ok(compressible.length >= 5400);
  assert.equal(kc.set('provider:ext:gw:credentials', compressible), true);
  assert.equal(kc.get('provider:ext:gw:credentials'), compressible);
  const rawExtMain = mock.store.get('com.local.ai-turn-meter::provider:ext:gw:credentials');
  assert.ok(rawExtMain.startsWith('atm-gzb64:') || rawExtMain.endsWith(':gz'));

  // 3) Updating a chunked secret removes old generation chunks; shrinking removes all chunks; delete removes all keys
  const oldKeys = [...mock.store.keys()].filter((k) => k.includes('config:cursorCookie:c:'));
  assert.ok(oldKeys.length >= 2);
  const nextIncompressible = randomBytes(4700).toString('base64');
  assert.equal(kc.set('config:cursorCookie', nextIncompressible), true);
  assert.equal(kc.get('config:cursorCookie'), nextIncompressible);
  for (const oldK of oldKeys) {
    assert.equal(mock.store.has(oldK), false);
  }

  assert.equal(kc.set('config:cursorCookie', 'short-val'), true);
  assert.equal(kc.get('config:cursorCookie'), 'short-val');
  assert.equal(
    [...mock.store.keys()].filter((k) => k.includes('config:cursorCookie:c:')).length,
    0
  );

  // Re-chunk and then delete -> zero remaining keys
  assert.equal(kc.set('config:cursorCookie', incompressible), true);
  assert.equal(kc.delete('config:cursorCookie'), true);
  assert.equal(kc.get('config:cursorCookie'), null);
  assert.equal(
    [...mock.store.keys()].filter((k) => k.includes('config:cursorCookie')).length,
    0
  );
});

test('keychain store rolls back cleanly on mid-write and truncated-write failures', () => {
  let rejectChunk1 = false;
  let forceTruncateAccount = null;
  const mock = makeMockKeychainRunner({
    truncateLineAt: 4095,
    failOnWrite: ({ account }) => rejectChunk1 && account.endsWith(':1'),
  });
  const baseRunner = mock.runner;
  const wrappedRunner = (args, input) => {
    const res = baseRunner(args, input);
    if (args[0] === '-i' && forceTruncateAccount && String(input).includes(` -a ${forceTruncateAccount} `)) {
      const k = `com.local.ai-turn-meter::${forceTruncateAccount}`;
      if (mock.store.has(k)) {
        mock.store.set(k, mock.store.get(k).slice(0, 12));
        forceTruncateAccount = null;
      }
    }
    return res;
  };
  const kc = createKeychainStore({ enabled: true, runner: wrappedRunner });

  const initial = randomBytes(4650).toString('base64');
  assert.equal(kc.set('config:cursorCookie', initial), true);

  // Fail chunk 1 write during update -> old chunked secret preserved & zero orphan chunks
  const replacement = randomBytes(4650).toString('base64');
  rejectChunk1 = true;
  assert.equal(kc.set('config:cursorCookie', replacement), false);
  rejectChunk1 = false;
  assert.equal(kc.get('config:cursorCookie'), initial);
  const manifest = mock.store.get('com.local.ai-turn-meter::config:cursorCookie');
  const activeGen = manifest.split(':')[1];
  const orphanChunks = [...mock.store.keys()].filter(
    (k) => k.includes('config:cursorCookie:c:') && !k.includes(`:c:${activeGen}:`)
  );
  assert.deepEqual(orphanChunks, []);

  // Single-entry write returns truncated data -> rolls back to valid previous secret
  assert.equal(kc.set('config:cursorCookie', 'valid-short'), true);
  forceTruncateAccount = 'config:cursorCookie';
  assert.equal(kc.set('config:cursorCookie', 'new-short'), false);
  assert.equal(kc.get('config:cursorCookie'), 'valid-short');

  // Fresh account truncated write -> no truncated entry remains
  forceTruncateAccount = 'config:claudeCookie';
  assert.equal(kc.set('config:claudeCookie', 'fresh-short'), false);
  forceTruncateAccount = null;
  assert.equal(mock.store.has('com.local.ai-turn-meter::config:claudeCookie'), false);
});

test('server reports accurate secretStorage (keychain/partial/file) and preserves unreadable _keychain entries', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'atm-kc-status-'));
  const providersDir = join(dir, 'providers');
  const dbPath = join(dir, 'meter.db');
  const cfgPath = join(dir, 'config.json');
  const credPath = join(dir, 'provider-credentials.json');

  try {
    const longCookie = randomBytes(4500).toString('base64');
    const longExtToken = randomBytes(4100).toString('base64');
    writeFileSync(
      cfgPath,
      JSON.stringify({ enabled: true, cursorCookie: longCookie }),
      { mode: 0o600 }
    );
    writeFileSync(
      credPath,
      JSON.stringify({ 'ext:gw': { cookie: longExtToken, savedAtMs: 12345 } }),
      { mode: 0o600 }
    );

    // Case 1: full migration succeeds under 4095 truncation -> keychain
    const mockFull = makeMockKeychainRunner({ truncateLineAt: 4095 });
    const kcFull = createKeychainStore({ enabled: true, runner: mockFull.runner });
    const meterFull = createMeterServer({
      port: 0,
      dbPath,
      stateDir: dir,
      providersDir,
      enableWatchers: false,
      enableCdp: false,
      enableExternalProviders: true,
      keychain: kcFull,
    });
    const addrFull = await meterFull.start();
    try {
      const pub = await (
        await fetch(`http://127.0.0.1:${addrFull.port}/v1/config`, {
          headers: { 'X-ATM-Token': meterFull.authToken },
        })
      ).json();
      assert.equal(pub.secretStorage, 'keychain');
      assert.equal(JSON.parse(readFileSync(cfgPath, 'utf8')).cursorCookie, KEYCHAIN_REF);
      assert.equal(JSON.parse(readFileSync(credPath, 'utf8'))['ext:gw']._keychain, true);
      assert.equal(kcFull.get('config:cursorCookie'), longCookie);
      assert.equal(JSON.parse(kcFull.get('provider:ext:gw:credentials')).cookie, longExtToken);

      // Transient empty keychain read must NOT strip _keychain marker on reload
      const regEmptyRead = new ExternalProviderRegistry({
        providersDir,
        credentialsPath: credPath,
        useKeychain: true,
        keychain: {
          isAvailable: () => true,
          get: () => null,
          set: () => false,
          delete: () => true,
        },
      });
      regEmptyRead.persistCredentials();
      assert.equal(JSON.parse(readFileSync(credPath, 'utf8'))['ext:gw']._keychain, true);
    } finally {
      await meterFull.stop();
    }

    // Case 2: partial failure (cursor succeeds, external fails) -> partial
    writeFileSync(
      cfgPath,
      JSON.stringify({ enabled: true, cursorCookie: 'cur-ok' }),
      { mode: 0o600 }
    );
    writeFileSync(
      credPath,
      JSON.stringify({ 'ext:gw': { token: 'ext-fail', savedAtMs: 12345 } }),
      { mode: 0o600 }
    );
    const mockPartial = makeMockKeychainRunner({
      failOnWrite: ({ account }) => account.includes('provider:ext:gw'),
    });
    const kcPartial = createKeychainStore({ enabled: true, runner: mockPartial.runner });
    const meterPartial = createMeterServer({
      port: 0,
      dbPath,
      stateDir: dir,
      providersDir,
      enableWatchers: false,
      enableCdp: false,
      enableExternalProviders: true,
      keychain: kcPartial,
    });
    const addrPartial = await meterPartial.start();
    try {
      const pub = await (
        await fetch(`http://127.0.0.1:${addrPartial.port}/v1/config`, {
          headers: { 'X-ATM-Token': meterPartial.authToken },
        })
      ).json();
      assert.equal(pub.secretStorage, 'partial');
    } finally {
      await meterPartial.stop();
    }

    // Case 3: all configured secrets fail to write with useKeychain: true -> file, and reload avoids redundant rewrite
    writeFileSync(cfgPath, JSON.stringify({ enabled: true }), { mode: 0o600 });
    writeFileSync(
      credPath,
      JSON.stringify({ 'ext:gw': { token: 'ext-fail-only', savedAtMs: 12345 } }),
      { mode: 0o600 }
    );
    const mtimeBefore = statSync(credPath).mtimeMs;
    const mockFailAll = makeMockKeychainRunner({ failOnWrite: () => true });
    const kcFailAll = createKeychainStore({ enabled: true, runner: mockFailAll.runner });
    const meterFailAll = createMeterServer({
      port: 0,
      dbPath,
      stateDir: dir,
      providersDir,
      enableWatchers: false,
      enableCdp: false,
      enableExternalProviders: true,
      keychain: kcFailAll,
    });
    const addrFailAll = await meterFailAll.start();
    try {
      const pub = await (
        await fetch(`http://127.0.0.1:${addrFailAll.port}/v1/config`, {
          headers: { 'X-ATM-Token': meterFailAll.authToken },
        })
      ).json();
      assert.equal(pub.secretStorage, 'file');
      assert.equal(statSync(credPath).mtimeMs, mtimeBefore);
    } finally {
      await meterFailAll.stop();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
