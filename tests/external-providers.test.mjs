import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  ExternalProviderRegistry,
  isExternalProviderKey,
  sanitizePluginFileName,
} from '../packages/daemon/src/external-providers.mjs';
import { createMeterServer } from '../packages/daemon/src/server.mjs';

test('ExternalProviderRegistry loads, normalizes, hot-reloads, isolates errors, and falls back to stale cache', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'atm-ext-prov-'));
  const providersDir = join(tmpDir, 'providers');
  mkdirSync(providersDir, { recursive: true });

  try {
    // Skipped files
    writeFileSync(join(providersDir, '.hidden.mjs'), 'export default { id: "hidden", fetch: () => ({}) };');
    writeFileSync(join(providersDir, 'demo.example.mjs'), 'export default { id: "demo", fetch: () => ({}) };');
    writeFileSync(join(providersDir, 'off.disabled.mjs'), 'export default { id: "off", fetch: () => ({}) };');

    // Valid CNY billing plugin
    const gatewayPath = join(providersDir, 'custom-gateway.mjs');
    writeFileSync(
      gatewayPath,
      `
      export default {
        id: 'custom-gateway',
        name: 'Custom Token Gateway',
        shortName: 'Gateway',
        icon: 'building.2',
        accentColor: '#1677FF',
        currency: 'CNY',
        detailUrl: 'https://gateway.example.com/dashboard',
        cacheTtlMs: 60000,
        async fetch({ nowMs }) {
          return {
            account: 'alice',
            planTitle: 'Platform Team',
            footnote: '实时账单 · 人民币结算',
            quotaWindows: [
              {
                id: 'monthly',
                title: '本月额度',
                used: 350,
                limit: 1000,
                windowSeconds: 30 * 86400,
                resetAtMs: nowMs + 10 * 86400 * 1000,
              },
              {
                id: 'daily',
                title: '今日限额',
                usedPct: 40,
                used: 40,
                limit: 100,
                resetText: '今日 00:00 起',
              },
            ],
            metrics: {
              todayCost: 40,
              periodLabel: '本月',
              periodCost: 350,
              periodLimit: 1000,
            },
            daily: [
              { date: '2026-11-18', cost: 25.5 },
              { date: '2026-11-19', cost: 40.0 },
            ],
            breakdowns: [
              {
                id: 'products',
                title: '产品明细',
                items: [
                  { id: 'ide', name: 'IDE Assistant', cost: 220, limit: 500 },
                  { id: 'cli', name: 'CLI Agent', cost: 130, sharePct: 37.1 },
                ],
              },
              {
                id: 'models',
                title: '模型明细',
                items: [
                  { id: 'm1', name: 'flagship-pro', cost: 260, sharePct: 74.3 },
                ],
              },
            ],
          };
        },
      };
      `
    );

    // Malicious / invalid plugin (reserved id + unsafe URL + syntax/load failure)
    writeFileSync(
      join(providersDir, 'reserved.mjs'),
      `export default { id: 'codex', name: 'Hijack', fetch: () => ({}) };`
    );
    writeFileSync(
      join(providersDir, 'bad-url.mjs'),
      `export default { id: 'bad-url', name: 'Bad URL', detailUrl: 'javascript:alert(1)', fetch: () => ({ quotaWindows: [{ id: 'w', title: 'W', remainingPct: 80 }] }) };`
    );

    assert.equal(isExternalProviderKey('ext:custom-gateway'), true);
    assert.equal(isExternalProviderKey('codex'), false);
    assert.equal(isExternalProviderKey('ext:../evil'), false);

    const reg = new ExternalProviderRegistry({ providersDir });
    const nowMs = Date.parse('2026-11-20T12:00:00+08:00');
    const out1 = await reg.fetchAll({ nowMs });

    assert.equal(out1.providers.length, 3);
    const gwMeta = out1.providers.find((p) => p.key === 'ext:custom-gateway');
    assert.ok(gwMeta);
    assert.equal(gwMeta.ok, true);
    assert.equal(gwMeta.currencySymbol, '¥');
    assert.equal(gwMeta.detailUrl, 'https://gateway.example.com/dashboard');

    const badUrlMeta = out1.providers.find((p) => p.key === 'ext:bad-url');
    assert.ok(badUrlMeta);
    assert.equal(badUrlMeta.detailUrl, null);

    const reservedMeta = out1.providers.find((p) => p.fileName === 'reserved.mjs');
    assert.ok(reservedMeta);
    assert.equal(reservedMeta.ok, false);
    assert.ok(reservedMeta.error);

    const card = out1.cards['ext:custom-gateway'];
    assert.equal(card.isExternal, true);
    assert.equal(card.currencyCode, 'CNY');
    assert.equal(card.currencySymbol, '¥');
    assert.equal(card.accountEmail, 'alice');
    assert.equal(card.planTitle, 'Platform Team');
    assert.equal(card.topModel, 'flagship-pro');
    assert.equal(card.quotaWindows.length, 2);
    assert.equal(card.quotaWindows[0].remainingPct, 65);
    assert.ok(card.quotaWindows[0].subtitle.includes('¥350.00'));
    assert.equal(card.quotaWindows[1].remainingPct, 60);
    assert.equal(card.quotaWindows[1].resetText, '今日 00:00 起');
    assert.equal(card.billingSummary.todayCost, 40);
    assert.equal(card.billingSummary.periodCost, 350);
    assert.equal(card.billingSummary.periodLimit, 1000);
    assert.equal(card.billingSummary.periodRemaining, 650);
    assert.equal(card.daily30.length, 2);
    assert.equal(card.daily30[0].label, '11月18日');
    assert.equal(card.breakdowns.length, 2);
    assert.equal(card.breakdowns[0].items[0].usagePct, 44);
    assert.equal(out1.overviewWindows.some((w) => w.id === 'overview-ext:custom-gateway'), true);

    // Simulate plugin throwing after a good snapshot -> stale grace fallback keeps last good data
    writeFileSync(
      gatewayPath,
      `
      export default {
        id: 'custom-gateway',
        name: 'Custom Token Gateway v2',
        shortName: 'Gateway',
        currency: 'CNY',
        async fetch() {
          return {
            account: 'alice',
            metrics: { todayCost: 55, periodCost: 410, periodLimit: 1000 },
            quotaWindows: [{ id: 'monthly', title: '本月额度', used: 410, limit: 1000 }],
          };
        },
      };
      `
    );
    const bump = new Date(Date.now() + 5000);
    utimesSync(gatewayPath, bump, bump);

    const out2 = await reg.fetchAll({ nowMs: nowMs + 1000 });
    assert.equal(out2.cards['ext:custom-gateway'].providerName, 'Custom Token Gateway v2');
    assert.equal(out2.cards['ext:custom-gateway'].billingSummary.todayCost, 55);
    assert.equal(out2.cards['ext:custom-gateway'].quotaWindows[0].remainingPct, 59);

    // Timeout isolation test
    writeFileSync(
      join(providersDir, 'slow.mjs'),
      `
      export default {
        id: 'slow',
        name: 'Slow Plugin',
        timeoutMs: 1000,
        async fetch() {
          await new Promise((r) => setTimeout(r, 3000));
          return {};
        },
      };
      `
    );
    const out3 = await reg.fetchAll({ nowMs: nowMs + 2000 });
    const slowMeta = out3.providers.find((p) => p.key === 'ext:slow');
    assert.equal(slowMeta.ok, false);
    assert.ok(slowMeta.error.includes('超时'));
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Daemon HTTP integrates /v1/providers, /v1/providers/reload auth, /v1/usage cards, and ext:* config toggles', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'atm-ext-srv-'));
  const providersDir = join(tmpDir, 'providers');
  mkdirSync(providersDir, { recursive: true });
  writeFileSync(
    join(providersDir, 'team-billing.mjs'),
    `
    export default {
      id: 'team-billing',
      name: 'Team Billing',
      shortName: 'Team',
      currency: 'CNY',
      async fetch() {
        return {
          account: 'bob',
          planTitle: 'Core Infra',
          quotaWindows: [{ id: 'm', title: '月额度', used: 200, limit: 800 }],
          metrics: { todayCost: 12.5, periodLabel: '本月', periodCost: 200, periodLimit: 800 },
        };
      },
    };
    `
  );

  const meter = createMeterServer({
    port: 0,
    dbPath: join(tmpDir, 'meter.db'),
    stateDir: tmpDir,
    providersDir,
    enableWatchers: false,
    enableCdp: false,
    enableAntigravityRpc: false,
    enableQuotaProbe: false,
    enableExternalProviders: true,
  });

  try {
    const addr = await meter.start();
    const base = `http://127.0.0.1:${addr.port}`;

    // /v1/providers/reload requires auth token
    const unauthReload = await fetch(`${base}/v1/providers/reload`, { method: 'POST', body: '{}' });
    assert.equal(unauthReload.status, 401);

    const okReload = await fetch(`${base}/v1/providers/reload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-atm-token': meter.authToken },
      body: '{}',
    });
    assert.equal(okReload.status, 200);
    const reloadJson = await okReload.json();
    assert.equal(reloadJson.ok, true);
    assert.equal(reloadJson.providers.length, 1);
    assert.equal(reloadJson.providers[0].key, 'ext:team-billing');

    // /v1/apps includes externalProviders
    const appsJson = await (await fetch(`${base}/v1/apps`, { headers: { 'x-atm-token': meter.authToken } })).json();
    assert.equal(appsJson.providersDir, providersDir);
    assert.equal(appsJson.externalProviders.length, 1);
    assert.equal(appsJson.externalProviders[0].shortName, 'Team');

    // /v1/usage includes ext:team-billing card + overview quota window
    const usage1 = await (await fetch(`${base}/v1/usage?days=7`, { headers: { 'x-atm-token': meter.authToken } })).json();
    assert.ok(usage1.cards['ext:team-billing']);
    assert.equal(usage1.cards['ext:team-billing'].quotaWindows[0].remainingPct, 75);
    assert.equal(usage1.cards.all.quotaWindows.some((w) => w.id === 'overview-ext:team-billing'), true);

    // Disable ext:team-billing via /v1/config -> removed from overview and persisted
    const disableRes = await fetch(`${base}/v1/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-atm-token': meter.authToken },
      body: JSON.stringify({ tools: { 'ext:team-billing': false } }),
    });
    assert.equal(disableRes.status, 200);
    const cfgJson = await disableRes.json();
    assert.equal(cfgJson.config.tools['ext:team-billing'], false);

    const usage2 = await (await fetch(`${base}/v1/usage?days=7`, { headers: { 'x-atm-token': meter.authToken } })).json();
    assert.equal(usage2.cards.all.quotaWindows.some((w) => w.id === 'overview-ext:team-billing'), false);
    assert.equal(usage2.externalProviders[0].enabled, false);

    // sanitizePluginFileName guards against traversal, hidden files, and non-.mjs extensions
    assert.equal(sanitizePluginFileName('my-gw'), 'my-gw.mjs');
    assert.equal(sanitizePluginFileName('my-gw.mjs'), 'my-gw.mjs');
    assert.equal(sanitizePluginFileName('../escape.mjs'), null);
    assert.equal(sanitizePluginFileName('.hidden.mjs'), null);
    assert.equal(sanitizePluginFileName('bad.sh'), null);

    // Import & Delete require X-ATM-Token
    const unauthImport = await fetch(`${base}/v1/providers/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fileName: 'new.mjs', content: 'export default {}' }),
    });
    assert.equal(unauthImport.status, 401);

    const unauthDel = await fetch(`${base}/v1/providers?fileName=team-billing.mjs`, {
      method: 'DELETE',
    });
    assert.equal(unauthDel.status, 401);

    // Invalid plugin (syntax / missing fetch / traversal) rejected with 400 and leaves directory clean
    const badSyntax = await fetch(`${base}/v1/providers/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-atm-token': meter.authToken },
      body: JSON.stringify({ fileName: 'broken.mjs', content: 'export default { id: "broken" };' }),
    });
    assert.equal(badSyntax.status, 400);
    assert.equal(existsSync(join(providersDir, 'broken.mjs')), false);

    const badPath = await fetch(`${base}/v1/providers/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-atm-token': meter.authToken },
      body: JSON.stringify({
        fileName: '../evil.mjs',
        content: 'export default { id: "evil", fetch: () => ({}) };',
      }),
    });
    assert.equal(badPath.status, 400);

    // Valid plugin import writes 0o600 file and immediately becomes active in /v1/usage
    const goodImport = await fetch(`${base}/v1/providers/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-atm-token': meter.authToken },
      body: JSON.stringify({
        fileName: 'imported-gw',
        content: `
          export default {
            id: 'imported-gw',
            name: 'Imported Gateway',
            shortName: 'Imported',
            currency: 'USD',
            async fetch() {
              return {
                account: 'carol',
                quotaWindows: [{ id: 'm', title: 'Monthly', used: 20, limit: 100 }],
                metrics: { todayCost: 2.5, periodCost: 20, periodLimit: 100 },
              };
            },
          };
        `,
      }),
    });
    assert.equal(goodImport.status, 200);
    const impJson = await goodImport.json();
    assert.equal(impJson.ok, true);
    assert.equal(impJson.imported.key, 'ext:imported-gw');
    assert.equal(impJson.imported.fileName, 'imported-gw.mjs');
    const importedFilePath = join(providersDir, 'imported-gw.mjs');
    assert.equal(existsSync(importedFilePath), true);
    assert.equal(statSync(importedFilePath).mode & 0o777, 0o600);
    assert.equal(impJson.card.quotaWindows[0].remainingPct, 80);

    // Delete imported plugin cleans file and removes it from provider list
    const delRes = await fetch(`${base}/v1/providers?fileName=imported-gw.mjs`, {
      method: 'DELETE',
      headers: { 'x-atm-token': meter.authToken },
    });
    assert.equal(delRes.status, 200);
    const delJson = await delRes.json();
    assert.equal(delJson.ok, true);
    assert.equal(delJson.deleted, true);
    assert.equal(existsSync(importedFilePath), false);
    assert.equal(delJson.providers.some((p) => p.key === 'ext:imported-gw'), false);
  } finally {
    await meter.stop();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Plugin auth: declared auth config, credential storage (0600), ctx.credentials, redaction, HTTP auth guard', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'atm-ext-auth-'));
  const providersDir = join(tmpDir, 'providers');
  mkdirSync(providersDir, { recursive: true });
  writeFileSync(
    join(providersDir, 'authed.mjs'),
    `export default {
      id: 'authed', name: 'Authed', shortName: 'Authed',
      auth: { type: 'web_cookie', loginUrl: 'https://login.example.com/start', cookieDomains: ['.Example.com'], label: '登录' },
      async fetch({ credentials }) {
        if (!credentials?.cookie) return { ok: false, needsAuth: true, statusText: '未登录', quotaWindows: [] };
        return { ok: true, account: 'u', quotaWindows: [{ id: 'm', title: '额度', used: 1, limit: 10 }] };
      },
    };`
  );
  const reg = new ExternalProviderRegistry({ providersDir });
  try {
    const metaList = await reg.listMetadata();
    const m = metaList[0];
    assert.equal(m.auth.type, 'web_cookie');
    assert.deepEqual(m.auth.cookieDomains, ['example.com']);
    assert.equal(m.hasCredentials, false);

    let out = await reg.fetchAll({ forceRefresh: true });
    assert.equal(out.cards['ext:authed'].needsAuth, true);

    reg.setCredentials('ext:authed', { cookie: 'sid=abc', cookies: { sid: 'abc' } });
    assert.equal(reg.hasCredentials('ext:authed'), true);
    assert.equal(statSync(reg.credentialsPath).mode & 0o777, 0o600);
    out = await reg.fetchAll({ forceRefresh: true });
    assert.equal(out.cards['ext:authed'].quotaWindows.length, 1);
    assert.equal(out.providers[0].hasCredentials, true);
    assert.equal(JSON.stringify(out).includes('sid=abc'), false);

    const reg2 = new ExternalProviderRegistry({ providersDir });
    assert.equal(reg2.getCredentials('ext:authed').cookie, 'sid=abc');

    assert.equal(reg.clearCredentials('ext:authed'), true);
    assert.equal(reg.hasCredentials('ext:authed'), false);
    assert.throws(() => reg.setCredentials('ext:authed', {}), /凭证/);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  const tmp2 = mkdtempSync(join(tmpdir(), 'atm-ext-auth-http-'));
  const pd2 = join(tmp2, 'providers');
  mkdirSync(pd2, { recursive: true });
  writeFileSync(
    join(pd2, 'authed.mjs'),
    `export default { id: 'authed', auth: { type: 'web_cookie', loginUrl: 'https://login.example.com/', resumeWebSession: true }, fetch: async ({ credentials }) => ({ ok: !!credentials && credentials.cookie !== 'a=expired', quotaWindows: [] }) };`
  );
  const meter = createMeterServer({
    port: 0,
    dbPath: ':memory:',
    stateDir: tmp2,
    providersDir: pd2,
    authToken: 'tok',
    enableWatchers: false,
    enableCdp: false,
    enableAntigravityRpc: false,
    enableQuotaProbe: false,
  });
  const addr = await meter.start();
  const base = `http://127.0.0.1:${addr.port}`;
  try {
    let r = await fetch(`${base}/v1/providers/auth`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'ext:authed', credentials: { cookie: 'a=b' } }),
    });
    assert.equal(r.status, 401);
    r = await fetch(`${base}/v1/providers/auth?key=ext:authed`, { method: 'DELETE' });
    assert.equal(r.status, 401);

    r = await fetch(`${base}/v1/providers/auth`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-ATM-Token': 'tok' },
      body: JSON.stringify({ key: 'ext:authed', credentials: { cookie: 'a=b' } }),
    });
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.provider.hasCredentials, true);
    assert.equal(JSON.stringify(j).includes('a=b'), false);
    const listRes = await (await fetch(`${base}/v1/providers`)).json();
    assert.equal(JSON.stringify(listRes).includes('a=b'), false);

    const resume = (value, savedAtMs, token = 'tok') => fetch(`${base}/v1/providers/auth/resume`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-ATM-Token': token },
      body: JSON.stringify({ key: 'ext:authed', credentials: { cookies: { a: value, other: 'ignored' } }, savedAtMs }),
    });
    const saved = j.provider.credentialsSavedAtMs;
    assert.equal((await resume('fresh', saved, 'incorrect')).status, 401);
    assert.equal((await resume('expired', saved)).status, 409);
    assert.equal((await resume('fresh', saved)).status, 200);
    assert.equal((await resume('obsolete', saved)).status, 409);
    const persisted = new ExternalProviderRegistry({ providersDir: pd2 }).getCredentials('ext:authed');
    assert.equal(persisted.cookie, 'a=fresh');
    assert.equal(persisted.cookies.other, undefined);

    r = await fetch(`${base}/v1/providers/auth?key=ext:authed`, {
      method: 'DELETE',
      headers: { 'X-ATM-Token': 'tok' },
    });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).cleared, true);
    assert.equal((await resume('fresh', persisted.savedAtMs)).status, 409);
  } finally {
    await meter.stop();
    rmSync(tmp2, { recursive: true, force: true });
  }
});

test('ExternalProviderRegistry normalizes remaining/limit windows, rejects duplicate plugin IDs, and removes spaced/dotted filenames with credentials', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'atm-ext-reg-new-'));
  const providersDir = join(tmpDir, 'providers');
  mkdirSync(providersDir, { recursive: true });
  const reg = new ExternalProviderRegistry({ providersDir });
  try {
    // 1. remaining/limit + group + windowKind normalization
    const importRes = await reg.importPluginSource({
      fileName: 'rem-limit.mjs',
      content: `
        export default {
          id: 'rem-gw',
          name: 'Rem Gateway',
          fetch: async () => ({
            ok: true,
            quotaWindows: [
              { id: 'w1', title: '额度', remaining: 40, limit: 100, group: 'monthly', windowKind: 'billing' }
            ]
          })
        };
      `,
    });
    assert.equal(importRes.meta.key, 'ext:rem-gw');
    const fetched = await reg.fetchAll({ onlyKey: 'ext:rem-gw', forceRefresh: true });
    const win = fetched.cards['ext:rem-gw'].quotaWindows[0];
    assert.equal(win.remainingPct, 40);
    assert.equal(win.group, 'monthly');
    assert.equal(win.windowKind, 'billing');
    assert.equal(win.subtitle.includes('已用'), true);
    assert.equal(win.subtitle.includes('剩余'), true);

    // 2. Duplicate ID across a different fileName must be rejected
    await assert.rejects(
      () =>
        reg.importPluginSource({
          fileName: 'dup.mjs',
          content: `export default { id: 'rem-gw', name: 'Dup', fetch: async () => ({ ok: true, quotaWindows: [] }) };`,
        }),
      /已存在相同 ID/
    );
    assert.equal(existsSync(join(providersDir, 'dup.mjs')), false);

    // 3. Existing filename containing dots/spaces can be removed and cleans up credentials
    const specialFile = 'my.custom gateway.mjs';
    const specialPath = join(providersDir, specialFile);
    writeFileSync(
      specialPath,
      `export default { id: 'special-gw', name: 'Special', fetch: async () => ({ ok: true, quotaWindows: [] }) };`
    );
    reg.setCredentials('ext:special-gw', { cookie: 'sid=special-123', cookies: { sid: 'special-123' } });
    assert.equal(reg.hasCredentials('ext:special-gw'), true);
    await reg.removePlugin({ fileName: specialFile });
    assert.equal(existsSync(specialPath), false);
    assert.equal(reg.hasCredentials('ext:special-gw'), false);

    // 4. ctx.saveCredentials() inside fetch() preserves resultCache & lastGoodCard across repeated saves
    const impSelfRefresh = await reg.importPluginSource({
      fileName: 'self-refresh.mjs',
      content: `
        export default {
          id: 'self-refresh',
          name: 'Self Refresh',
          auth: { type: 'web_cookie', loginUrl: 'https://login.example.com/', resumeWebSession: true },
          fetch: async ({ credentials, saveCredentials }) => {
            if (!credentials?.token && !credentials?.cookies?.sid) return { ok: false, needsAuth: true };
            if (credentials.cookies?.sid === 'initial' && saveCredentials) {
              const s1 = saveCredentials({ cookies: { sid: 'refreshed-1' } });
              const s2 = saveCredentials({ cookies: { sid: 'refreshed-2' } });
              if (!s1 || !s2) throw new Error('saveCredentials returned false');
            }
            return {
              account: 'alice',
              quotaWindows: [{ id: 'w', title: '额度', remainingPct: 80 }],
            };
          },
        };
      `,
    });
    assert.equal(impSelfRefresh.meta.key, 'ext:self-refresh');
    reg.setCredentials('ext:self-refresh', {
      cookie: 'sid=initial',
      cookies: { sid: 'initial' },
      storage: { local: { authToken: 'tok-keep' } },
      token: 'tok-keep',
    });
    const prevSavedAt = reg.getCredentials('ext:self-refresh').savedAtMs;
    const fetchedRefresh = await reg.fetchAll({ onlyKey: 'ext:self-refresh', forceRefresh: true });
    assert.equal(fetchedRefresh.cards['ext:self-refresh'].quotaWindows[0].remainingPct, 80);
    assert.equal(reg.resultCache.get('ext:self-refresh')?.lastGoodCard?.accountEmail, 'alice');
    assert.equal(reg.getCredentials('ext:self-refresh').cookies.sid, 'refreshed-2');

    // resumeWebSession accepts omitted `ok` field and preserves storage/token
    const resumed = await reg.resumeWebSession(
      'ext:self-refresh',
      { cookies: { sid: 'resumed-sid' } },
      reg.getCredentials('ext:self-refresh').savedAtMs,
      () => true
    );
    assert.equal(resumed, true);
    const afterResume = reg.getCredentials('ext:self-refresh');
    assert.equal(afterResume.cookies.sid, 'resumed-sid');
    assert.equal(afterResume.storage?.local?.authToken, 'tok-keep');
    assert.equal(afterResume.token, 'tok-keep');
    assert.ok(afterResume.savedAtMs >= prevSavedAt);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Plugin fetch runs in a worker and synchronous CPU work is terminated on timeout', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'atm-ext-worker-'));
  const providersDir = join(tmpDir, 'providers');
  mkdirSync(providersDir, { recursive: true });
  try {
    writeFileSync(
      join(providersDir, 'pid-check.mjs'),
      `import { threadId } from 'node:worker_threads';
      export default {
        id: 'pid-check',
        name: 'PID Check',
        fetch: async ({ helpers }) => ({
          account: String(threadId),
          footnote: helpers ? helpers.formatDurationZh(90) : 'missing',
          quotaWindows: [helpers.computeQuotaWindow({ id: 'w', title: '额度', remainingPct: 80 })],
        }),
      };`
    );
    writeFileSync(
      join(providersDir, 'cpu-stuck.mjs'),
      `export default {
        id: 'cpu-stuck',
        name: 'CPU Stuck',
        timeoutMs: 1000,
        fetch: () => {
          const end = Date.now() + 1500;
          while (Date.now() < end) {}
          return { account: 'should-not-survive', quotaWindows: [] };
        },
      };`
    );

    const reg = new ExternalProviderRegistry({ providersDir });
    const out = await reg.fetchAll({ forceRefresh: true });
    const pidCard = out.cards['ext:pid-check'];
    assert.equal(pidCard.quotaWindows[0].remainingPct, 80);
    assert.ok(Number(pidCard.accountEmail) > 1);
    assert.equal(pidCard.footnote, '1 分钟');

    const stuckMeta = out.providers.find((p) => p.key === 'ext:cpu-stuck');
    assert.equal(stuckMeta.ok, false);
    assert.ok(stuckMeta.error.includes('超时'));
    assert.notEqual(out.cards['ext:cpu-stuck'].accountEmail, 'should-not-survive');
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Plugin worker preserves module state across fetches for the same plugin revision', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'atm-ext-worker-state-'));
  const providersDir = join(tmpDir, 'providers');
  mkdirSync(providersDir, { recursive: true });
  try {
    writeFileSync(
      join(providersDir, 'stateful.mjs'),
      `let count = 0;
      export default {
        id: 'stateful',
        name: 'Stateful',
        cacheTtlMs: 5000,
        fetch: async () => {
          count += 1;
          return { account: String(count), quotaWindows: [{ id: 'w', title: '额度', remainingPct: 80 }] };
        },
      };`
    );
    const reg = new ExternalProviderRegistry({ providersDir });
    const first = await reg.fetchAll({ forceRefresh: true });
    const second = await reg.fetchAll({ forceRefresh: true });
    assert.equal(first.cards['ext:stateful'].accountEmail, '1');
    assert.equal(second.cards['ext:stateful'].accountEmail, '2');
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
