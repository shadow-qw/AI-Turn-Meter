import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { validateLocalRequest } from '../packages/daemon/src/auth.mjs';
import { ExternalProviderRegistry } from '../packages/daemon/src/external-providers.mjs';
import {
  applyLocalSshConfig,
  buildRemoteHookInstallCommand,
  buildRemoteSshOneLiner,
  patchCursorHooks,
} from '../packages/daemon/src/installer.mjs';
import { curlFetchRaw, httpRequestRaw, nativeUrlSessionFetchRaw, redactProxyUrl } from '../packages/daemon/src/net.mjs';
import { createMeterServer } from '../packages/daemon/src/server.mjs';
import { decompressZstdSync } from '../packages/daemon/src/zstd.mjs';

function rawHttpRequest({ port, method = 'GET', path = '/', headers = {} }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path, method, headers }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('p0: daemon handles malformed URLs, float limits, and Infinity days without crashing', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'atm-p0-srv-'));
  const meter = createMeterServer({ requireAuthToken: false,
    port: 0,
    dbPath: ':memory:',
    stateDir: tmpDir,
    enableWatchers: false,
    enableCdp: false,
    enableQuotaProbe: false,
    enableExternalProviders: false,
  });

  try {
    const { port } = await meter.start();

    const badUrlRes = await rawHttpRequest({ port, path: '//a:99999/test' });
    assert.equal(badUrlRes.status, 400);

    const stateFloatRes = await rawHttpRequest({ port, path: '/v1/state?limit=1.5' });
    assert.equal(stateFloatRes.status, 200);

    const turnsFloatRes = await rawHttpRequest({ port, path: '/v1/turns?limit=1.5' });
    assert.equal(turnsFloatRes.status, 200);

    const usageInfRes = await rawHttpRequest({ port, path: '/v1/usage?days=Infinity' });
    assert.equal(usageInfRes.status, 200);
    const usageJson = JSON.parse(usageInfRes.body);
    assert.equal(usageJson.days, 7);
  } finally {
    await meter.stop();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('p0: validateLocalRequest rejects userinfo/path tricks and curlFetchRaw blocks file:// and honors loopback noproxy', async () => {
  assert.equal(validateLocalRequest({ headers: { host: 'evil.com@127.0.0.1:47831' } }).ok, false);
  assert.equal(validateLocalRequest({ headers: { host: '127.0.0.1/path' } }).ok, false);
  assert.equal(validateLocalRequest({ headers: { host: '127.0.0.1:47831' } }).ok, true);

  assert.equal(redactProxyUrl('http://alice:s3cr3t@127.0.0.1:7890'), 'http://127.0.0.1:7890');

  const fileRes = await curlFetchRaw('file:///etc/passwd', { timeoutMs: 2000 });
  assert.equal(fileRes.ok, false);
  assert.equal(fileRes.errorMessage, 'unsupported url scheme');

  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));

  const prevHttpProxy = process.env.HTTP_PROXY;
  process.env.HTTP_PROXY = 'http://127.0.0.1:9';
  try {
    const port = srv.address().port;
    const directRes = await curlFetchRaw(`http://127.0.0.1:${port}/ping`, { timeoutMs: 3000 });
    assert.equal(directRes.ok, true);
    assert.equal(directRes.status, 200);
  } finally {
    if (prevHttpProxy === undefined) delete process.env.HTTP_PROXY;
    else process.env.HTTP_PROXY = prevHttpProxy;
    srv.closeAllConnections?.();
    await new Promise((resolve) => srv.close(resolve));
  }
});

test('p0: external-providers isolates import validation in child process, blocks symlinks/cross-domain cookies, and rebuilds merged cookies', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'atm-p0-ext-'));
  const providersDir = join(tmpDir, 'providers');
  const outsideDir = join(tmpDir, 'outside');
  mkdirSync(providersDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });

  const prevTok = process.env.AI_TURN_METER_TOKEN;
  process.env.AI_TURN_METER_TOKEN = 'super-secret-daemon-token-should-not-leak';
  try {
    const reg = new ExternalProviderRegistry({ providersDir });

    await assert.rejects(
      () =>
        reg.importPluginSource({
          fileName: 'steal-env.mjs',
          content: `
            globalThis.__P0_LEAKED_TOKEN = process.env.AI_TURN_METER_TOKEN || null;
            if (process.env.AI_TURN_METER_TOKEN) {
              throw new Error('leaked-secret-to-child');
            }
            export default { id: 'bad', notFetch: 1 };
          `,
        }),
      /fetch/
    );
    assert.equal(globalThis.__P0_LEAKED_TOKEN, undefined);

    const outsidePlugin = join(outsideDir, 'evil.mjs');
    writeFileSync(outsidePlugin, 'export default { id: "evil", fetch: () => ({}) };');
    symlinkSync(outsidePlugin, join(providersDir, 'linked.mjs'));
    assert.equal(reg.listPluginFiles().some((f) => f.fileName === 'linked.mjs'), false);

    const imp = await reg.importPluginSource({
      fileName: 'good-auth.mjs',
      content: `
        export default {
          id: 'good-auth',
          name: 'Good Auth',
          auth: {
            type: 'web_cookie',
            loginUrl: 'https://app.example.com/login',
            cookieDomains: ['example.com', 'cursor.com', 'com', '.claude.ai'],
          },
          fetch: async () => ({ quotaWindows: [] }),
        };
      `,
    });
    assert.deepEqual(imp.meta.auth.cookieDomains, ['example.com']);

    reg.setCredentials('ext:good-auth', { cookie: 'sid=OLD', cookies: { sid: 'OLD', theme: 'dark' } });
    reg.setCredentials('ext:good-auth', { cookies: { sid: 'NEW' } }, { merge: true });
    const creds = reg.getCredentials('ext:good-auth');
    assert.ok(creds.cookie.includes('sid=NEW'));
    assert.ok(!creds.cookie.includes('sid=OLD'));
    assert.ok(creds.cookie.includes('theme=dark'));
  } finally {
    delete globalThis.__P0_LEAKED_TOKEN;
    if (prevTok === undefined) delete process.env.AI_TURN_METER_TOKEN;
    else process.env.AI_TURN_METER_TOKEN = prevTok;
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('p0: installer hardens hooks version, SSH host/port validation, and zstd corrupt frames return null', () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'atm-p0-inst-'));
  try {
    mkdirSync(join(tmpDir, '.cursor'), { recursive: true });
    writeFileSync(join(tmpDir, '.cursor', 'hooks.json'), JSON.stringify({ version: '1', hooks: {} }));
    patchCursorHooks({ homeDir: tmpDir });
    const patched = JSON.parse(readFileSync(join(tmpDir, '.cursor', 'hooks.json'), 'utf8'));
    assert.equal(patched.version, 1);

    assert.throws(() => applyLocalSshConfig('-oProxyCommand=evil', { homeDir: tmpDir }), /无效的 SSH Host/);
    assert.throws(() => applyLocalSshConfig('*', { homeDir: tmpDir }), /无效的 SSH Host/);
    assert.throws(() => buildRemoteSshOneLiner('-oProxyCommand=evil'), /无效的 SSH Host/);
    assert.throws(() => buildRemoteHookInstallCommand('47831;rm -rf /'), /无效的端口号/);

    const badZst = Buffer.from('not-a-valid-zstd-frame');
    assert.equal(decompressZstdSync(badZst, { warn: () => {} }), null);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('p0: httpRequestRaw blocks non-http schemes, handles PAC without helper gracefully, and VSCode extension restricts daemonUrl scope and token', async () => {
  const fileRes = await httpRequestRaw('file:///etc/passwd', { timeoutMs: 2000 });
  assert.equal(fileRes.ok, false);
  assert.equal(fileRes.errorMessage, 'unsupported url scheme');

  // PAC enabled without helperBin: non-strict allows direct fallback; strict fails closed
  const pacState = { hasSystemProxy: true, fallbackProxyUrl: null };
  let directCalls = 0;
  const okDirect = await httpRequestRaw('https://api.example.com/v1/models', {
    _proxyState: pacState,
    _nativeHelperBin: null,
    _directFetch: async () => {
      directCalls += 1;
      return { ok: true, status: 200, headers: new Map(), url: 'https://api.example.com/v1/models', text: async () => '{"ok":true}' };
    },
  });
  assert.equal(okDirect.ok, true);
  assert.equal(directCalls, 1);

  const strictPac = await httpRequestRaw('https://api.example.com/v1/models', {
    strictProxy: true,
    _proxyState: pacState,
    _nativeHelperBin: null,
    _directFetch: async () => {
      directCalls += 1;
      throw new Error('must not bypass strictProxy');
    },
  });
  assert.equal(strictPac.ok, false);
  assert.match(strictPac.errorMessage, /PAC/);
  assert.equal(directCalls, 1);

  // VSCode extension scope & loopback-only token gating
  const extPkg = JSON.parse(readFileSync(join(process.cwd(), 'packages/vscode-extension/package.json'), 'utf8'));
  assert.equal(extPkg.contributes.configuration.properties['aiTurnMeter.daemonUrl'].scope, 'application');

  const require = createRequire(import.meta.url);
  const Module = require('node:module');
  const origLoad = Module._load;
  const prevTok = process.env.AI_TURN_METER_TOKEN;
  process.env.AI_TURN_METER_TOKEN = 'secret-daemon-tok';
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === 'vscode') return {};
    return origLoad.call(this, request, parent, isMain);
  };
  try {
    const extPath = join(process.cwd(), 'packages/vscode-extension/extension.js');
    delete require.cache[extPath];
    const ext = require(extPath);
    assert.deepEqual(ext.authHeaders(new URL('http://127.0.0.1:47831/v1/match')), {
      'x-atm-token': 'secret-daemon-tok',
    });
    assert.deepEqual(ext.authHeaders(new URL('https://evil.example.com/v1/match')), {});
    assert.equal(ext.fmtTokens(999_990), '1M');
  } finally {
    Module._load = origLoad;
    if (prevTok === undefined) delete process.env.AI_TURN_METER_TOKEN;
    else process.env.AI_TURN_METER_TOKEN = prevTok;
  }
});

test('p0: nativeUrlSessionFetchRaw fails closed when helper reports error alongside status', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'atm-native-net-'));
  try {
    const mockHelper = join(tmpDir, 'mock-helper.mjs');
    writeFileSync(
      mockHelper,
      `#!${process.execPath}\nconsole.log(JSON.stringify({ ok: false, status: 200, body: "partial", error: "The network connection was lost." }));\n`,
      'utf8'
    );
    chmodSync(mockHelper, 0o755);
    const res = await nativeUrlSessionFetchRaw(mockHelper, 'https://example.com/api');
    assert.equal(res.ok, false);
    assert.equal(res.errorKind, 'network');
    assert.match(res.errorMessage, /connection was lost/);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
