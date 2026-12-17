import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAlertDispatcher, formatWebhookPayload, isWithinQuietHours } from '../packages/daemon/src/alerts.mjs';
import { assembleAllQuotas, fetchAntigravityQuota } from '../packages/daemon/src/quota.mjs';
import { createMeterServer } from '../packages/daemon/src/server.mjs';
import { TurnStore } from '../packages/daemon/src/store.mjs';

test('quota_snapshots deduplicates steady polls and returns burndown series and cycles', () => {
  const store = new TurnStore(':memory:');
  try {
    const t0 = Date.parse('2026-06-01T10:00:00Z');
    const reset1 = t0 + 4 * 3600_000;
    const n1 = store.recordQuotaSnapshots(
      [{ tool: 'codex', accountKey: 'a@x.com', windowId: 'codex-session', windowTitle: '5h', windowKind: '5h', remainingPct: 80, pacePct: 85, windowSeconds: 18000, resetAtMs: reset1 }],
      t0
    );
    assert.equal(n1, 1);

    // Within 15 min and <1% diff -> deduped
    const n2 = store.recordQuotaSnapshots(
      [{ tool: 'codex', accountKey: 'a@x.com', windowId: 'codex-session', windowTitle: '5h', windowKind: '5h', remainingPct: 79.5, pacePct: 83, windowSeconds: 18000, resetAtMs: reset1 }],
      t0 + 5 * 60_000
    );
    assert.equal(n2, 0);

    // >=1% drop -> recorded
    const n3 = store.recordQuotaSnapshots(
      [{ tool: 'codex', accountKey: 'a@x.com', windowId: 'codex-session', windowTitle: '5h', windowKind: '5h', remainingPct: 62, pacePct: 75, windowSeconds: 18000, resetAtMs: reset1 }],
      t0 + 10 * 60_000
    );
    assert.equal(n3, 1);

    const hist = store.getQuotaHistory({ tool: 'codex', hours: 24, nowMs: t0 + 20 * 60_000 });
    assert.equal(hist.series.length, 1);
    assert.equal(hist.series[0].points.length, 2);
    assert.equal(hist.cycles.length, 1);
    assert.equal(hist.cycles[0].minRemainingPct, 62);
    assert.equal(hist.cycles[0].maxRemainingPct, 80);
  } finally {
    store.close();
  }
});

test('getSessionTurns detects 5m cache TTL drops and getAnalytics aggregates active time and 24h buckets', () => {
  const store = new TurnStore(':memory:');
  try {
    const t0 = new Date(2026, 5, 1, 10, 0, 0).getTime();
    store.upsertTurn({
      turnUid: 'claude:s1:1',
      tool: 'claude',
      host: 'claude-code',
      sessionId: 's1',
      turnId: '1',
      model: 'claude-sonnet-4-5',
      workspacePath: '/tmp/proj, "alpha"',
      startedAtMs: t0,
      completedAtMs: t0 + 60_000,
      callCount: 1,
      totalInputTokens: 10_000,
      uncachedInputTokens: 1_000,
      cacheReadTokens: 9_000,
      cacheWriteTokens: 0,
      outputTokens: 500,
      thinkingTokens: 100,
      durationMs: 60_000,
    });
    // 10 minutes later -> cache drops from 90% to 10%
    store.upsertTurn({
      turnUid: 'claude:s1:2',
      tool: 'claude',
      host: 'claude-code',
      sessionId: 's1',
      turnId: '2',
      model: 'claude-sonnet-4-5',
      workspacePath: '/tmp/proj, "alpha"',
      startedAtMs: t0 + 11 * 60_000,
      completedAtMs: t0 + 12 * 60_000,
      callCount: 1,
      totalInputTokens: 10_000,
      uncachedInputTokens: 8_000,
      cacheReadTokens: 1_000,
      cacheWriteTokens: 1_000,
      outputTokens: 600,
      thinkingTokens: 150,
      durationMs: 60_000,
    });

    const tl = store.getSessionTurns({ tool: 'claude', sessionId: 's1' });
    assert.equal(tl.turns.length, 2);
    assert.equal(tl.turns[1].cacheTtlSuspected, true);
    assert.equal(tl.turns[1].cacheDropPct, 80);
    assert.equal(tl.turns[1].thinkingRatioPct, 25);
    assert.equal(tl.summary.ttlDropCount, 1);

    const analytics = store.getAnalytics({ days: 7, nowMs: t0 + 30 * 60_000 });
    assert.equal(analytics.turnCount, 2);
    assert.equal(analytics.activeDays, 1);
    assert.equal(analytics.activeMinutes, 12); // 10:00 -> 10:12 merged since gap is 10m <= 15m
    assert.equal(analytics.cacheDiagnostics.ttlDropCount, 1);
    assert.equal(analytics.hourly[10].turnCount, 2);
  } finally {
    store.close();
  }
});

test('alerts.mjs supports quiet hours, pace runout alerts, and multi-platform webhook formats', async () => {
  assert.equal(isWithinQuietHours(new Date(2026, 0, 1, 23, 30), 23, 8), true);
  assert.equal(isWithinQuietHours(new Date(2026, 0, 1, 3, 0), 23, 8), true);
  assert.equal(isWithinQuietHours(new Date(2026, 0, 1, 14, 0), 23, 8), false);

  const ev = { title: '预警', body: '内容', type: 'quota_pace', dedupeKey: 'k1' };
  assert.equal(formatWebhookPayload('https://open.feishu.cn/open-apis/bot/v2/hook/abc', ev).msg_type, 'text');
  assert.equal(formatWebhookPayload('https://oapi.dingtalk.com/robot/send?access_token=x', ev).msgtype, 'text');
  assert.ok(formatWebhookPayload('https://hooks.slack.com/services/T/B/X', ev).text.includes('*预警*'));
  assert.ok(formatWebhookPayload('https://discord.com/api/webhooks/1/2', ev).content.includes('**预警**'));
  assert.equal(formatWebhookPayload('https://api.day.app/key/', ev).title, '预警');

  const delivered = [];
  const dispatcher = createAlertDispatcher({
    cooldownMs: 30 * 60_000,
    fetchImpl: async (url, init) => {
      delivered.push({ url, body: JSON.parse(init.body), headers: init.headers });
      return { ok: true, status: 200 };
    },
  });

  const now = new Date(2026, 5, 1, 14, 0, 0).getTime();
  // First call seeds baseline
  const seed = dispatcher.evaluate({
    quotas: {
      antigravity: {
        accounts: [
          {
            id: 'a@x.com',
            accountEmail: 'a@x.com',
            quotaWindows: [{ id: 'ag-gemini-5h', title: 'Gemini 5h', remainingPct: 90, pacePct: 80, runoutSec: 20_000, windowSeconds: 18000, resetAtMs: now + 14400_000 }],
          },
        ],
      },
    },
    alertConfig: { paceAlertEnabled: true, quotaWarningPct: 20, quotaCriticalPct: 5 },
    webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/test',
    webhookSecret: 'sec-123',
    nowMs: now,
  });
  assert.equal(seed.length, 0);

  // Drop pace significantly so runoutSec < timeLeftSec -> triggers pace alert + webhook
  const fired = dispatcher.evaluate({
    quotas: {
      antigravity: {
        accounts: [
          {
            id: 'a@x.com',
            accountEmail: 'a@x.com',
            quotaWindows: [{ id: 'ag-gemini-5h', title: 'Gemini 5h', remainingPct: 45, pacePct: 75, runoutSec: 3600, windowSeconds: 18000, resetAtMs: now + 10800_000 }],
          },
        ],
      },
    },
    alertConfig: { paceAlertEnabled: true, quotaWarningPct: 20, quotaCriticalPct: 5 },
    webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/test',
    webhookSecret: 'sec-123',
    nowMs: now + 60_000,
  });
  assert.equal(fired.length, 1);
  assert.equal(fired[0].type, 'quota_pace');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(delivered.length, 1);
  assert.match(delivered[0].headers['X-ATM-Signature'], /^sha256=[a-f0-9]{64}$/);
});

test('fetchAntigravityQuota probes multiple servers, assembleAllQuotas splits accounts, and server caches switched-away accounts', async () => {
  const servers = [];
  const makeMockLs = (email, frac, mtimeMs) =>
    new Promise((resolve) => {
      const srv = http.createServer((req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (req.url.includes('GetUserStatus')) {
          res.end(JSON.stringify({ userStatus: { email, userTier: { name: 'Pro' } } }));
        } else {
          res.end(
            JSON.stringify({
              groups: [
                {
                  buckets: [
                    { bucketId: 'gemini-5h', remainingFraction: frac, resetTime: new Date(Date.now() + 7200_000).toISOString(), window: '5h' },
                  ],
                },
              ],
            })
          );
        }
      });
      srv.listen(0, '127.0.0.1', () => {
        servers.push(srv);
        resolve({ pid: 1000 + servers.length, csrf: 'tok', httpPort: srv.address().port, mtimeMs, source: 'daemon_file' });
      });
    });

  const dir = mkdtempSync(join(tmpdir(), 'atm-multi-acc-'));
  try {
    const s1 = await makeMockLs('work@example.com', 0.82, 2000);
    const s2 = await makeMockLs('personal@example.com', 0.35, 1000);

    const agQuota = await fetchAntigravityQuota(Date.now(), {
      inspectServers: async () => ({ servers: [s1, s2], runningWithoutCsrfToken: false }),
    });
    assert.equal(agQuota.accounts.length, 2);
    assert.equal(agQuota.accountEmail, 'work@example.com');

    const assembled = assembleAllQuotas({ antigravity: agQuota });
    assert.equal(assembled.all.accountEmail, '2 个已登录账号');
    assert.equal(assembled.all.quotaWindows.length, 2);
    assert.equal(assembled.all.quotaWindows[0].title, 'Antigravity (work)');
    assert.equal(assembled.all.quotaWindows[1].title, 'Antigravity (personal)');

    const checkStore = new TurnStore(':memory:');
    try {
      const u = checkStore.getUsageSummary({ quotasByTool: assembled });
      assert.equal(u.cards.antigravity.accounts.length, 2);
    } finally {
      checkStore.close();
    }

    // Test server /v1/accounts, /v1/export, ROI, and /v1/usage caching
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

      // Simulate one cached switched-away Antigravity account
      meter.store.upsertAccountQuota(
        'antigravity',
        'old@example.com',
        {
          id: 'old@example.com',
          accountEmail: 'old@example.com',
          planTitle: 'Free',
          quotaWindows: [{ id: 'ag-gemini-5h', title: 'Gemini 会话', remainingPct: 40, resetAtMs: Date.now() - 1000 }],
        },
        Date.now() - 3600_000
      );

      // Rename label via /v1/accounts
      const accPost = await (
        await fetch(`${base}/v1/accounts`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ tool: 'antigravity', accountKey: 'old@example.com', label: '小号' }),
        })
      ).json();
      assert.equal(accPost.ok, true);
      assert.equal(accPost.cached[0].label, '小号');

      // Insert a turn with commas & quotes in workspace to verify RFC-4180 CSV export + ROI
      meter.store.upsertTurn({
        turnUid: 'codex:s1:r1',
        tool: 'codex',
        host: 'codex',
        sessionId: 's1',
        turnId: 'r1',
        model: 'gpt-5',
        workspacePath: '/tmp/dir, "quoted"',
        completedAtMs: Date.now() - 1000,
        callCount: 1,
        totalInputTokens: 100_000,
        uncachedInputTokens: 100_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 10_000,
      });

      await fetch(`${base}/v1/config`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ planFeesUsd: { codex: 20 }, costBudgetMonthlyUsd: 50 }),
      });

      const usage = await (await fetch(`${base}/v1/usage?days=7`, { headers })).json();
      assert.ok(usage.roi);
      assert.equal(usage.roi.total.planFeeUsd, 20);
      assert.ok(usage.costBudgets.monthly);

      const receipt = await (await fetch(`${base}/v1/receipt?scope=month&format=json`, { headers })).json();
      assert.ok(receipt.roi);
      assert.equal(receipt.roi.prorated, false);
      const receiptAscii = await (await fetch(`${base}/v1/receipt?scope=month&format=ascii`, { headers })).text();
      assert.match(receiptAscii, /订阅回本/);

      const csvText = await (await fetch(`${base}/v1/export?format=csv&granularity=turns`, { headers })).text();
      assert.match(csvText, /"\/tmp\/dir, ""quoted"""/);
    } finally {
      await meter.stop();
    }
  } finally {
    for (const s of servers) s.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
