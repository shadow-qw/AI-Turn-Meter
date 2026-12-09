import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { CodexAdapter } from '../packages/daemon/src/adapters/codex.mjs';
import { ExternalProviderRegistry } from '../packages/daemon/src/external-providers.mjs';
import { modelsMatchSlug, validateEndpointBaseUrl } from '../packages/daemon/src/fingerprint.mjs';
import { normalizeTurn } from '../packages/daemon/src/format.mjs';
import { parseSystemProxyInfo, resetNetProxyCacheForTests } from '../packages/daemon/src/net.mjs';
import { estimateTurnCost, loadCustomPricing, resolveModelPricing } from '../packages/daemon/src/pricing.mjs';
import {
  computeQuotaWindow,
  fetchClaudeQuota,
  normalizeClaudeCookieInput,
  readClaudeDesktopCookies,
  resetQuotaCacheForTests,
  resolveCursorCookieHeader,
} from '../packages/daemon/src/quota.mjs';
import {
  formatReceiptMoney,
  formatZhDate,
  parseLocalDateRange,
  renderReceiptSvg,
} from '../packages/daemon/src/receipt.mjs';
import { TurnStore } from '../packages/daemon/src/store.mjs';

test('p1: pricing rejects invalid custom rates, avoids vendor-prefix false matches, strips -1m/-200k cleanly, and clamps negative/over-total tokens', () => {
  const root = mkdtempSync(join(tmpdir(), 'atm-p1-pricing-'));
  try {
    const customPath = join(root, 'pricing.json');
    writeFileSync(
      customPath,
      JSON.stringify({
        'bad-neg': { input: -1, output: 5 },
        'bad-nan': { input: 'abc', output: 5 },
        'bad-mult': { input: 2, output: 8, fastMultiplier: -2 },
        'good-model': { input: 2, output: 8, cacheRead: 0.2, cacheWrite: 2.5 },
      })
    );
    const loaded = loadCustomPricing(customPath);
    assert.ok(loaded['good-model']);
    assert.equal(loaded['bad-neg'], undefined);
    assert.equal(loaded['bad-nan'], undefined);
    assert.deepEqual(loaded['bad-mult'], { input: 2, output: 8 });

    assert.equal(resolveModelPricing('gpt-5-vendor/unknown-model-xyz'), null);
    assert.ok(resolveModelPricing('vendor/claude-sonnet-4-6'));
    assert.ok(resolveModelPricing('claude-opus-4-6-1m-high'));
    assert.ok(resolveModelPricing('claude-opus-4-6-high-200k'));

    const cost = estimateTurnCost({
      model: 'gpt-5',
      totalInputTokens: 100,
      uncachedInputTokens: 500,
      cacheReadTokens: 20,
      outputTokens: -10,
    });
    assert.ok(cost !== null);
    assert.ok(Number.isFinite(cost.costUsd) && cost.costUsd >= 0);

    const expectedCapped = estimateTurnCost({
      model: 'gpt-5',
      totalInputTokens: 100,
      uncachedInputTokens: 100,
      cacheReadTokens: 20,
      outputTokens: 0,
    });
    assert.equal(cost.costUsd, expectedCapped.costUsd);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('p1: normalizeTurn treats tps <= 0 as unset and switches tpsMethod to e2e_turn when falling back past short modelActiveMs', () => {
  const turn = normalizeTurn({
    tool: 'codex',
    outputTokens: 100,
    modelActiveMs: 100,
    durationMs: 2000,
    tps: 0,
    tpsMethod: 'streaming_decode',
  });
  assert.equal(turn.tps, 50);
  assert.equal(turn.tpsMethod, 'e2e_turn');
});

test('p1: net parseSystemProxyInfo brackets IPv6 proxy hosts cleanly', () => {
  resetNetProxyCacheForTests();
  try {
    const info = parseSystemProxyInfo('HTTPSEnable : 1\nHTTPSProxy : ::1\nHTTPSPort : 7890\n', {});
    assert.equal(info.hasSystemProxy, true);
    assert.equal(info.fallbackProxyUrl, 'http://[::1]:7890');
  } finally {
    resetNetProxyCacheForTests();
  }
});

test('p1: quota wraps base64/JWT tokens ending with =, parses HTTP-date Retry-After, tolerates 60s skew, and filters minimal cookie schema securely', async () => {
  const root = mkdtempSync(join(tmpdir(), 'atm-p1-quota-'));
  resetQuotaCacheForTests();
  try {
    const paddedToken = Buffer.from('fixture').toString('base64');
    assert.equal(resolveCursorCookieHeader(paddedToken), `WorkosCursorSessionToken=${encodeURIComponent(paddedToken)}`);
    assert.equal(normalizeClaudeCookieInput(paddedToken), `sessionKey=${encodeURIComponent(paddedToken)}`);

    const fixedNowMs = Date.parse('Wed, 21 Oct 2026 07:28:00 GMT');
    let requests = 0;
    const server = createServer((_req, res) => {
      requests++;
      res.writeHead(429, { 'Retry-After': new Date(fixedNowMs + 12_000).toUTCString() });
      res.end();
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const base = `http://127.0.0.1:${server.address().port}`;
      const opts = { homeDir: root, claudeCookie: 'sessionKey=fixture', claudeApiBaseUrl: base, claudeWebBaseUrl: base };
      assert.equal((await fetchClaudeQuota(fixedNowMs, opts))._errorKind, 'rate_limit');
      assert.equal(requests, 1);
      await fetchClaudeQuota(fixedNowMs + 11_999, opts);
      assert.equal(requests, 1);
      await fetchClaudeQuota(fixedNowMs + 12_000, opts);
      assert.equal(requests, 2);
    } finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }

    const win = computeQuotaWindow({
      usedPct: 20,
      windowSeconds: 18_000,
      resetAtMs: fixedNowMs + 18_000_000 + 30_000,
      nowMs: fixedNowMs,
    });
    assert.equal(win.remainingPct, 80);
    assert.equal(win.pacePct, 100);

    const dbPath = join(root, 'Cookies');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB, expires_utc INTEGER);
    `);
    db.prepare(`INSERT INTO meta (key, value) VALUES ('version', '24')`).run();
    const futureChromeUtc = (fixedNowMs + 86_400_000 + 11644473600000) * 1000;
    const evilHash = createHash('sha256').update('.evil-claude.ai').digest();
    db.prepare(`INSERT INTO cookies VALUES (?, ?, ?, ?, ?)`).run(
      '.evil-claude.ai',
      'sessionKey',
      'evil-token',
      evilHash,
      futureChromeUtc
    );
    db.prepare(`INSERT INTO cookies VALUES (?, ?, ?, ?, ?)`).run(
      'claude.ai',
      'sessionKey',
      'good-token',
      Buffer.alloc(0),
      futureChromeUtc
    );
    db.close();

    const parsedCookies = readClaudeDesktopCookies(dbPath, [], fixedNowMs);
    assert.equal(parsedCookies.cookieHeader, 'sessionKey=good-token');
  } finally {
    resetQuotaCacheForTests();
    rmSync(root, { recursive: true, force: true });
  }
});

test('p1: fingerprint validates endpoint base URLs and normalizes model slug variants safely', () => {
  assert.equal(modelsMatchSlug('claude-opus-4-6', 'claude-opus-4.6'), true);
  assert.equal(modelsMatchSlug('anthropic/claude-opus-4-6-20260101', 'claude-opus-4.6'), true);
  assert.equal(modelsMatchSlug('claude-opus-4-6', 'claude-haiku-4.5'), false);
  assert.equal(modelsMatchSlug('gpt-5.4-mini', 'gpt-5.4'), false);
  assert.equal(validateEndpointBaseUrl('https://api.openai.com/v1').ok, true);
  assert.equal(validateEndpointBaseUrl('http://127.0.0.1:8080/v1').ok, true);
  assert.equal(validateEndpointBaseUrl('ftp://example.com/v1').ok, false);
});

test('p1: receipt rejects impossible calendar dates, strips XML control chars, snaps negative micro-USD, and labels week/month headers', () => {
  assert.equal(formatZhDate('2026-02-31'), '2026-02-31');
  assert.equal(formatZhDate('2026-02-28'), '2026年2月28日');

  const fallbackMs = new Date(2026, 2, 15, 12, 0, 0).getTime();
  const range = parseLocalDateRange('2026-02-31', 'day', fallbackMs);
  assert.equal(range.date, '2026-03-15');

  assert.equal(formatReceiptMoney(-0.00001, { currency: 'usd' }), '$0.00');

  const baseReceipt = {
    scope: 'day',
    date: '2026-03-15',
    startDate: '2026-03-15',
    endDate: '2026-03-15',
    groupBy: 'model',
    toolFilter: 'all',
    hideProjects: true,
    totals: { turns: 1, totalInputTokens: 100, outputTokens: 50, totalTokens: 150, estimatedCostUsd: 0.01, cacheSavingsUsd: 0 },
    items: [{ label: 'bad\u0007model', tool: 'codex', turns: 1, totalTokens: 150, estimatedCostUsd: 0.01 }],
    projects: [],
    punchlineIndex: 0,
  };
  const daySvg = renderReceiptSvg(baseReceipt);
  assert.ok(daySvg.includes('每日 AI 账单'));
  assert.equal(daySvg.includes('\u0007'), false);
  assert.ok(daySvg.includes('BAD MODEL'));

  const weekSvg = renderReceiptSvg({ ...baseReceipt, scope: 'week', startDate: '2026-03-09', endDate: '2026-03-15' });
  assert.ok(weekSvg.includes('7 日 AI 账单'));

  const monthSvg = renderReceiptSvg({ ...baseReceipt, scope: 'month', startDate: '2026-03-01', endDate: '2026-03-31' });
  assert.ok(monthSvg.includes('30 日 AI 账单'));
});

test('p1: external-providers treats periodLimit <= 0 as null', async () => {
  const root = mkdtempSync(join(tmpdir(), 'atm-p1-ext-'));
  try {
    const providersDir = join(root, 'providers');
    mkdirSync(providersDir, { recursive: true });
    writeFileSync(
      join(providersDir, 'zero-limit.mjs'),
      `export default {
        id: 'zero-limit',
        name: 'Zero Limit',
        async fetch() {
          return { periodCost: 12, periodLimit: 0 };
        }
      };`
    );
    const registry = new ExternalProviderRegistry({
      providersDir,
      credentialsPath: join(root, 'creds.json'),
    });
    const res = await registry.fetchAll({ nowMs: Date.now() });
    assert.equal(res.providers.length, 1);
    const summary = res.cards['ext:zero-limit'].billingSummary;
    assert.equal(summary.periodCost, 12);
    assert.equal(summary.periodLimit, null);
    assert.equal(summary.periodRemaining, null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('p1: CodexAdapter scans archived_sessions even when sessionsDir has >= 90 files', async () => {
  const root = mkdtempSync(join(tmpdir(), 'atm-p1-codex-'));
  const sessionsDir = join(root, 'sessions', '2026', '01', '01');
  const archivedDir = join(root, 'archived_sessions');
  mkdirSync(sessionsDir, { recursive: true });
  mkdirSync(archivedDir, { recursive: true });

  const store = new TurnStore(':memory:');
  try {
    const oldTime = new Date('2026-01-01T00:00:00Z');
    for (let i = 0; i < 95; i++) {
      const fp = join(sessionsDir, `rollout-2026-01-01T00-00-${String(i).padStart(2, '0')}-00000000-0000-7000-8000-${String(i).padStart(12, '0')}.jsonl`);
      writeFileSync(fp, '{"timestamp":"2026-01-01T00:00:00Z","type":"session_meta","payload":{"id":"empty"}}\n');
      utimesSync(fp, oldTime, oldTime);
    }

    const archSessionId = '77777777-7777-7777-8777-777777777777';
    const archFp = join(archivedDir, `rollout-2026-01-02T08-00-00-${archSessionId}.jsonl`);
    writeFileSync(
      archFp,
      [
        JSON.stringify({ timestamp: '2026-01-02T08:00:00Z', type: 'session_meta', payload: { id: archSessionId } }),
        JSON.stringify({ timestamp: '2026-01-02T08:00:01Z', type: 'turn_context', payload: { turn_id: 'arch-1', model: 'gpt-5', cwd: '/tmp/arch' } }),
        JSON.stringify({
          timestamp: '2026-01-02T08:00:03Z',
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: { input_tokens: 400, cached_input_tokens: 0, output_tokens: 40 },
              last_token_usage: { input_tokens: 400, cached_input_tokens: 0, output_tokens: 40 },
            },
          },
        }),
        JSON.stringify({ timestamp: '2026-01-02T08:00:05Z', type: 'event_msg', payload: { type: 'task_complete', turn_id: 'arch-1', last_agent_message: 'ok' } }),
      ].join('\n') + '\n'
    );
    const newerTime = new Date('2026-01-02T09:00:00Z');
    utimesSync(archFp, newerTime, newerTime);

    const adapter = new CodexAdapter({
      store,
      sessionsDir: join(root, 'sessions'),
      archivedDir,
    });
    await adapter.scan({ maxRecentFiles: 30, nowMs: newerTime.getTime() + 300_000 });

    const count = store.db.prepare(`SELECT count(*) AS n FROM turns WHERE session_id = ?`).get(archSessionId).n;
    assert.equal(count, 1);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
