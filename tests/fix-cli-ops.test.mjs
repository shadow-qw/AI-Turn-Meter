import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import Module from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { findReadyCdpPort, isCdpHttpReady } from '../packages/daemon/src/apps.mjs';
import { createDockLauncher } from '../packages/daemon/src/dock-launcher.mjs';
import {
  APP_LAUNCH_AGENT_LABEL,
  buildLaunchAgentPlist,
  CURSOR_EVENTS,
  installAll,
  installCliLink,
  installVsix,
  LAUNCH_AGENT_LABEL,
  needsExperimentalSqliteFlag,
  patchCursorHooks,
  readInstalledVsixVersion,
  resolveInstalledAppExe,
  runDoctor,
  uninstallCliLink,
  VSIX_EXT_ID,
} from '../packages/daemon/src/installer.mjs';
import {
  buildCleanLaunchEnv,
  formatDoctorReport,
  formatFingerprintOutput,
  openPendingApps,
  openSingleApp,
  parseAppAutostartAction,
  parseDaemonPortFlag,
  readFlagValue,
} from '../packages/daemon/bin/cli.mjs';
import {
  assertMinimumSystemVersionCompatible,
  assertVersionParity as assertDmgVersionParity,
  parseMachOMinOs,
  resolveMinimumSystemVersion,
  shouldCopyBundlePath,
  sortSemverDesc,
} from '../scripts/build-dmg.mjs';
import { decompressZstdSync } from '../packages/daemon/src/zstd.mjs';
import {
  assertReleaseNodeVersion,
  assertVersionParity as assertReleaseVersionParity,
  createDeterministicTarGz,
  verifyFormulaSha256,
} from '../scripts/build-release.mjs';

const REPO_ROOT = process.cwd();
const CLI_BIN = join(REPO_ROOT, 'packages', 'daemon', 'bin', 'cli.mjs');
const DAEMON_BIN = join(REPO_ROOT, 'packages', 'daemon', 'bin', 'daemon.mjs');
const CURSOR_HOOK_BIN = join(REPO_ROOT, 'packages', 'daemon', 'bin', 'cursor-hook.mjs');

function listenServer(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve(server.address().port);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(resolve));
}

function runSubprocessAsync(cmd, args, { env = process.env, stdinText = null, timeoutMs = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += d;
    });
    child.stderr.on('data', (d) => {
      stderr += d;
    });
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {}
      reject(new Error(`Subprocess timed out after ${timeoutMs}ms: ${cmd} ${args.join(' ')}`));
    }, timeoutMs);
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
    if (stdinText !== null) {
      child.stdin.end(stdinText);
    } else {
      child.stdin.end();
    }
  });
}

test('installVsix survives failing and timed-out IDE CLIs and installAll still links CLI', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'atm-vsix-resilience-'));
  const fakeRoot = join(tmpDir, 'root');
  const fakeHome = join(tmpDir, 'home');
  const slowCli = join(tmpDir, 'slow-cursor-cli.sh');
  const failCli = join(tmpDir, 'fail-codebuddy-cli.sh');

  try {
    mkdirSync(join(fakeRoot, 'dist'), { recursive: true });
    mkdirSync(join(fakeRoot, 'packages', 'daemon', 'bin'), { recursive: true });
    mkdirSync(fakeHome, { recursive: true });
    writeFileSync(join(fakeRoot, 'dist', 'ai-turn-meter.vsix'), 'fake-vsix-zip');
    writeFileSync(join(fakeRoot, 'packages', 'daemon', 'bin', 'cli.mjs'), '#!/usr/bin/env node\n');

    writeFileSync(slowCli, '#!/bin/sh\nsleep 3\n');
    writeFileSync(failCli, '#!/bin/sh\necho "broken cli" >&2\nexit 1\n');
    chmodSync(slowCli, 0o755);
    chmodSync(failCli, 0o755);

    const resolveAppPathsFn = (spec) => {
      if (spec.key === 'cursor') {
        return { ...spec, installed: true, appPath: '/Applications/Cursor.app', cliPath: slowCli };
      }
      if (spec.key === 'codebuddy') {
        return { ...spec, installed: true, appPath: '/Applications/CodeBuddy CN.app', cliPath: failCli };
      }
      return { ...spec, installed: false, appPath: null, cliPath: null };
    };

    const logs = [];
    const results = installVsix({
      root: fakeRoot,
      homeDir: fakeHome,
      timeoutMs: 180,
      log: (m) => logs.push(m),
      resolveAppPathsFn,
    });

    assert.equal(results.length, 2);
    assert.equal(results[0].key, 'cursor');
    assert.equal(results[0].status, 'failed');
    assert.match(results[0].error, /timeout/i);
    assert.equal(results[1].key, 'codebuddy');
    assert.equal(results[1].status, 'failed');
    assert.ok(logs.some((l) => l.includes('[WARN]') && l.includes('Cursor')));
    assert.ok(logs.some((l) => l.includes('[WARN]') && l.includes('CodeBuddy CN')));

    // installAll must continue to patch hooks and create ~/.local/bin/ai-turn-meter even when VSIX installs fail
    const prevManaged = process.env.AI_TURN_METER_MANAGED_BY;
    delete process.env.AI_TURN_METER_MANAGED_BY;
    try {
      const allLogs = [];
      await installAll({
        root: fakeRoot,
        homeDir: fakeHome,
        skipLaunchAgent: true,
        vsixTimeoutMs: 180,
        log: (m) => allLogs.push(m),
        resolveAppPathsFn,
      });
      assert.ok(existsSync(join(fakeHome, '.cursor', 'hooks.json')));
      assert.ok(existsSync(join(fakeHome, '.local', 'bin', 'ai-turn-meter')));
      assert.ok(allLogs.includes('Install complete.'));
    } finally {
      if (prevManaged !== undefined) process.env.AI_TURN_METER_MANAGED_BY = prevManaged;
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runDoctor reports version parity metadata and formatDoctorReport displays [WARN] on drift', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'atm-doctor-parity-'));
  const fakeRoot = join(tmpDir, 'root');
  const fakeHome = join(tmpDir, 'home');
  const server = http.createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, pid: 99999, version: '0.2.28' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    mkdirSync(fakeRoot, { recursive: true });
    writeFileSync(join(fakeRoot, 'package.json'), JSON.stringify({ version: '0.2.29' }));
    mkdirSync(join(fakeHome, 'Library', 'LaunchAgents'), { recursive: true });
    writeFileSync(
      join(fakeHome, 'Library', 'LaunchAgents', `${LAUNCH_AGENT_LABEL}.plist`),
      `<plist><dict><array><string>/other/path/packages/daemon/bin/daemon.mjs</string></array></dict></plist>`
    );

    const port = await listenServer(server);
    const report = await runDoctor({ port, homeDir: fakeHome, root: fakeRoot });
    assert.equal(report.cliVersion, '0.2.29');
    assert.equal(report.daemonVersionMismatch, true);
    assert.equal(typeof report.vsixVersionMismatch, 'boolean');

    // Verify [WARN] rendering on daemon drift, LaunchAgent path drift, and VSIX lag
    const lines = formatDoctorReport(
      {
        cliVersion: '0.2.29',
        daemonVersionMismatch: true,
        vsixVersionMismatch: true,
        packageRoot: '/repo/current',
        node: { ok: true, version: '24.12.0', sqlite: true },
        daemon: {
          ok: true,
          port: 47831,
          pid: 1234,
          version: '0.2.28',
          adapters: {
            codex: { scanCount: 3, errorCount: 0, running: false, lastSuccessAtMs: 1, lastChangedCount: 2, lastFilesParsed: 4, lastFilesSkipped: 7, lastFilesFailed: 1, lastTurnsParsed: 9, lastErrorFiles: ['/tmp/rollout-bad.jsonl'], lastError: null },
            claude: { scanCount: 2, errorCount: 1, running: false, lastSuccessAtMs: null, lastChangedCount: null, lastError: 'parse failed' },
          },
          sqlite: {
            slowOperationCount: 1,
            maxDurationMs: 125.4,
            lastOperation: { name: 'upsertTurnsBatch', durationMs: 125.4, rows: 200, atMs: 20, error: null },
            operations: {
              upsertTurnsBatch: {
                calls: 2,
                errors: 0,
                workRuns: 2,
                slowCalls: 1,
                totalRows: 200,
                totalDurationMs: 150.2,
                maxDurationMs: 125.4,
                lastDurationMs: 125.4,
                lastRows: 200,
                lastAtMs: 20,
                lastError: null,
                avgDurationMs: 75.1,
              },
              ensureRollupsReady: {
                calls: 4,
                errors: 0,
                workRuns: 1,
                slowCalls: 0,
                totalRows: 200,
                totalDurationMs: 20,
                maxDurationMs: 10,
                lastDurationMs: 1,
                lastRows: 0,
                lastAtMs: 21,
                lastError: null,
                avgDurationMs: 5,
              },
            },
          },
          cdp: {
            cursor: {
              pushAttempts: 5,
              pushSuccesses: 4,
              pushFailures: 1,
              targetAttempts: 6,
              targetFailures: 1,
              lastTargetCount: 2,
              injectedTargets: 1,
              watchersOpen: 1,
              watchersTotal: 2,
              lastSuccessAtMs: 10,
              lastFailureAtMs: 8,
              lastError: null,
            },
          },
        },
        launchAgent: {
          plistPath: '/tmp/test.plist',
          plistExists: true,
          launchAgentLoaded: true,
          programDaemonPath: '/repo/old/packages/daemon/bin/daemon.mjs',
          pointsToCurrentRoot: false,
          managedByApp: false,
        },
        cursorHooks: { path: '/tmp/hooks.json', validVersion: true, configured: true },
        apps: {
          cursor: {
            installed: true,
            appPath: '/Applications/Cursor.app',
            cdpPort: 47922,
            vsixVersion: '0.2.28',
            vsixVersionMismatch: true,
          },
          codebuddy: {
            installed: true,
            appPath: '/Applications/CodeBuddy CN.app',
            cdpPort: null,
            vsixVersion: '0.2.29',
            vsixVersionMismatch: false,
          },
        },
      },
      '0.2.29'
    );

    const daemonLine = lines.find((l) => l.includes('Daemon http://'));
    const laLine = lines.find((l) => l.includes('LaunchAgent'));
    const cursorLine = lines.find((l) => l.includes('cursor'));
    const codebuddyLine = lines.find((l) => l.includes('codebuddy'));

    assert.ok(daemonLine?.includes('[WARN]'), `Expected [WARN] on daemon line: ${daemonLine}`);
    assert.ok(laLine?.includes('[WARN]'), `Expected [WARN] on LaunchAgent line: ${laLine}`);
    assert.ok(cursorLine?.includes('[WARN]'), `Expected [WARN] on cursor VSIX drift: ${cursorLine}`);
    assert.ok(codebuddyLine?.includes('[INFO]'), `Expected [INFO] on matching VSIX: ${codebuddyLine}`);
    const scanHeader = lines.find((l) => l.includes('数据源扫描'));
    const codexScanLine = lines.find((l) => l.includes('codex') && l.includes('scans=3'));
    const claudeScanLine = lines.find((l) => l.includes('claude') && l.includes('errors=1'));
    assert.ok(scanHeader, 'Expected adapter scan section');
    assert.ok(codexScanLine?.includes('[OK'), `Expected healthy codex scan line: ${codexScanLine}`);
    assert.ok(
      codexScanLine?.includes('parsed=4') && codexScanLine.includes('skipped=7') && codexScanLine.includes('failed=1') && codexScanLine.includes('turns=9') && codexScanLine.includes('错误文件=1:rollout-bad.jsonl'),
      `Expected file scan counters in codex line: ${codexScanLine}`
    );
    assert.ok(claudeScanLine?.includes('[WARN]') && claudeScanLine.includes('parse failed'), `Expected claude scan warning: ${claudeScanLine}`);
    const cdpHeader = lines.find((l) => l.includes('CDP 内嵌注入'));
    const cursorCdpLine = lines.find((l) => l.includes('cursor') && l.includes('pushes=5'));
    assert.ok(cdpHeader, 'Expected CDP injection section');
    assert.ok(
      cursorCdpLine?.includes('targets=1/2') && cursorCdpLine.includes('targetFail=1') && cursorCdpLine.includes('watchers=1/2'),
      `Expected CDP target and watcher counters: ${cursorCdpLine}`
    );
    const sqliteHeader = lines.find((l) => l.includes('SQLite 同步操作'));
    const batchSqliteLine = lines.find((l) => l.includes('upsertTurnsBatch'));
    const rollupSqliteLine = lines.find((l) => l.includes('ensureRollupsReady'));
    assert.ok(sqliteHeader, 'Expected SQLite operation section');
    assert.ok(
      batchSqliteLine?.includes('[WARN]') && batchSqliteLine.includes('rows=200') && batchSqliteLine.includes('slow=1'),
      `Expected slow batch warning: ${batchSqliteLine}`
    );
    assert.ok(
      rollupSqliteLine?.includes('calls=4 work=1 rows=200'),
      `Expected rollup work/call counters: ${rollupSqliteLine}`
    );

    // When managedByApp is true, LaunchAgent pointsToCurrentRoot=false should stay [OK  ]
    const appManagedLines = formatDoctorReport(
      {
        cliVersion: '0.2.29',
        daemonVersionMismatch: false,
        vsixVersionMismatch: false,
        packageRoot: '/repo/current',
        node: { ok: true, version: '24.12.0', sqlite: true },
        daemon: { ok: true, port: 47831, pid: 1234, version: '0.2.29' },
        launchAgent: {
          plistPath: '/tmp/test.plist',
          plistExists: true,
          launchAgentLoaded: true,
          programDaemonPath: '/Applications/AI Turn Meter.app/Contents/Resources/runtime/packages/daemon/bin/daemon.mjs',
          pointsToCurrentRoot: false,
          managedByApp: true,
        },
        cursorHooks: { path: '/tmp/hooks.json', validVersion: true, configured: true },
        apps: {},
      },
      '0.2.29'
    );
    assert.ok(appManagedLines.find((l) => l.includes('LaunchAgent'))?.includes('[OK  ]'));
    assert.ok(appManagedLines.find((l) => l.includes('Daemon http://'))?.includes('[OK  ]'));
  } finally {
    await closeServer(server);
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('cmdAppAutostart strictly validates action and never deletes plist on unknown args', () => {
  assert.deepEqual(parseAppAutostartAction('enable'), { kind: 'set', enabled: true });
  assert.deepEqual(parseAppAutostartAction('on'), { kind: 'set', enabled: true });
  assert.deepEqual(parseAppAutostartAction('true'), { kind: 'set', enabled: true });
  assert.deepEqual(parseAppAutostartAction('disable'), { kind: 'set', enabled: false });
  assert.deepEqual(parseAppAutostartAction('off'), { kind: 'set', enabled: false });
  assert.deepEqual(parseAppAutostartAction('false'), { kind: 'set', enabled: false });
  assert.deepEqual(parseAppAutostartAction('status'), { kind: 'status' });
  assert.equal(parseAppAutostartAction('bogus').kind, 'invalid');

  const tmpHome = mkdtempSync(join(tmpdir(), 'atm-autostart-'));
  try {
    const plistPath = join(tmpHome, 'Library', 'LaunchAgents', `${APP_LAUNCH_AGENT_LABEL}.plist`);
    mkdirSync(join(tmpHome, 'Library', 'LaunchAgents'), { recursive: true });
    writeFileSync(plistPath, '<plist>keep-me</plist>');

    const res = spawnSync(process.execPath, [CLI_BIN, 'app-autostart', 'bogus'], {
      env: { ...process.env, HOME: tmpHome },
      encoding: 'utf8',
    });
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /Invalid app-autostart action|Usage:/i);
    assert.ok(existsSync(plistPath), 'Existing autostart plist must NOT be deleted on invalid action');
    assert.equal(readFileSync(plistPath, 'utf8'), '<plist>keep-me</plist>');
  } finally {
    rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('cmdOpen strips AI_TURN_METER_*, ANTIGRAVITY_*, proxy vars, and temp proxy_cert CA vars from child env', async () => {
  const dirtyEnv = {
    PATH: '/usr/bin:/bin',
    HOME: '/Users/tester',
    AI_TURN_METER_STABLE_ROOT: '/Applications/AI Turn Meter.app/Contents/Resources/runtime',
    AI_TURN_METER_NODE_BIN: '/Applications/AI Turn Meter.app/Contents/Resources/runtime/node',
    AI_TURN_METER_MANAGED_BY: 'homebrew',
    ANTIGRAVITY_SOURCE_METADATA: '{"foo":"bar"}',
    ELECTRON_RUN_AS_NODE: '1',
    HTTP_PROXY: 'http://127.0.0.1:50104',
    HTTPS_PROXY: 'http://127.0.0.1:50104',
    ALL_PROXY: 'http://127.0.0.1:50104',
    http_proxy: 'http://127.0.0.1:50104',
    https_proxy: 'http://127.0.0.1:50104',
    SSL_CERT_FILE: '/var/folders/1n/abc/T/proxy_cert_12345.pem',
    NODE_EXTRA_CA_CERTS: '/var/folders/1n/abc/T/proxy_cert_12345.pem',
    CURL_CA_BUNDLE: '/etc/ssl/custom-corp-ca.pem',
    KEEP_ME: 'yes',
  };

  const clean = buildCleanLaunchEnv(dirtyEnv);
  assert.equal(clean.AI_TURN_METER_STABLE_ROOT, undefined);
  assert.equal(clean.AI_TURN_METER_NODE_BIN, undefined);
  assert.equal(clean.AI_TURN_METER_MANAGED_BY, undefined);
  assert.equal(clean.ANTIGRAVITY_SOURCE_METADATA, undefined);
  assert.equal(clean.ELECTRON_RUN_AS_NODE, undefined);
  assert.equal(clean.HTTP_PROXY, undefined);
  assert.equal(clean.HTTPS_PROXY, undefined);
  assert.equal(clean.ALL_PROXY, undefined);
  assert.equal(clean.http_proxy, undefined);
  assert.equal(clean.https_proxy, undefined);
  assert.equal(clean.SSL_CERT_FILE, undefined);
  assert.equal(clean.NODE_EXTRA_CA_CERTS, undefined);
  assert.equal(clean.CURL_CA_BUNDLE, '/etc/ssl/custom-corp-ca.pem');
  assert.equal(clean.KEEP_ME, 'yes');
  assert.equal(clean.PATH, '/usr/bin:/bin');

  const openCalls = [];
  const ok = await openSingleApp('antigravity', {
    exitOnError: false,
    restartIfRunning: false,
    baseEnv: dirtyEnv,
    resolveAppPathsFn: (spec) => ({
      ...spec,
      installed: true,
      appPath: '/Applications/Antigravity.app',
      exePath: '/Applications/Antigravity.app/Contents/MacOS/Antigravity',
    }),
    readActivePortFn: () => null,
    readRunningProcessArgsFn: () => [],
    isAppRunningFn: () => false,
    hasAppHelpersRunningFn: () => false,
    isPortListeningFn: () => openCalls.length > 0,
    isCdpHttpReadyFn: async () => true,
    sleepFn: async () => {},
    execFileSyncFn: (cmd, args, opts) => {
      openCalls.push({ cmd, args, opts });
    },
  });

  assert.equal(ok, true);
  assert.equal(openCalls.length, 1);
  assert.equal(openCalls[0].cmd, 'open');
  assert.deepEqual(openCalls[0].args, ['-a', '/Applications/Antigravity.app', '--args', '--remote-debugging-port=47924']);
  assert.equal(openCalls[0].opts.env.AI_TURN_METER_STABLE_ROOT, undefined);
  assert.equal(openCalls[0].opts.env.AI_TURN_METER_NODE_BIN, undefined);
  assert.equal(openCalls[0].opts.env.AI_TURN_METER_MANAGED_BY, undefined);
  assert.equal(openCalls[0].opts.env.ELECTRON_RUN_AS_NODE, undefined);
  assert.equal(openCalls[0].opts.env.KEEP_ME, 'yes');
});

test('TPS launch focuses a running client, and batch restart skips closed and ready clients', async () => {
  const calls = [];
  let running = true;
  let ready = false;
  const options = {
    exitOnError: false,
    resolveAppPathsFn: (spec) => ({ ...spec, installed: true, appPath: '/Applications/ChatGPT.app' }),
    isAppRunningFn: () => running,
    hasAppHelpersRunningFn: () => false,
    readRunningProcessArgsFn: () => ['--keep-flag'],
    readActivePortFn: ({ port }) => ready ? port : null,
    isPortListeningFn: () => ready,
    isCdpHttpReadyFn: async () => ready,
    sleepFn: async () => {},
    execFileSyncFn: (cmd, args) => {
      calls.push([cmd, args]);
      if (cmd === 'osascript') running = false;
      if (args[0] === '-gna') running = ready = true;
    },
  };

  assert.equal(await openSingleApp('codex', { ...options, restartIfRunning: false }), true);
  assert.deepEqual(calls.splice(0), [['open', ['-a', '/Applications/ChatGPT.app']]]);

  assert.equal(await openSingleApp('codex', { ...options, onlyPending: true }), true);
  assert.deepEqual(calls.splice(0).map(([cmd, args]) => [cmd, args[0]]), [['osascript', '-e'], ['open', '-gna']]);
  assert.equal(await openSingleApp('codex', { ...options, onlyPending: true }), true);
  running = false;
  ready = false;
  assert.equal(await openSingleApp('codex', { ...options, onlyPending: true }), true);
  assert.deepEqual(calls, []);
  assert.equal(await openSingleApp('codex', { ...options, restartIfRunning: false, withInline: false }), true);
  assert.deepEqual(calls, [['open', ['-a', '/Applications/ChatGPT.app']]]);
});

test('Dock launchers are signed, reuse their path and preserve unrelated files', { skip: process.platform !== 'darwin' }, () => {
  const directory = mkdtempSync(join(tmpdir(), 'atm-dock-test-'));
  const options = { directory, resolveClient: spec => ({ ...spec, appPath: directory }) };
  try {
    const app = createDockLauncher('cursor', options);
    execFileSync('/usr/bin/codesign', ['--verify', '--strict', app]);
    const script = execFileSync('/usr/bin/osadecompile', [app], { encoding: 'utf8' });
    assert.match(script, /open cursor --no-restart --respect-settings/);
    assert.equal(createDockLauncher('cursor', options), app);
    const devinApp = createDockLauncher('devin', options);
    execFileSync('/usr/bin/codesign', ['--verify', '--strict', devinApp]);
    const devinScript = execFileSync('/usr/bin/osadecompile', [devinApp], { encoding: 'utf8' });
    assert.match(devinScript, /open devin --no-restart --respect-settings/);
    assert.equal(createDockLauncher('devin', options), devinApp);
    const occupied = join(directory, 'Antigravity（胶囊）.app');
    writeFileSync(occupied, 'user file');
    assert.throws(() => createDockLauncher('antigravity', options), /同名文件/);
    assert.equal(readFileSync(occupied, 'utf8'), 'user file');
    assert.throws(() => createDockLauncher('invalid', options), /请选择/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('batch TPS restart honors display preferences and continues after a client fails', async () => {
  const targets = [];
  const result = await openPendingApps(['antigravity', 'codex', 'cursor', 'codebuddy', 'claude', 'antigravity'], {
    config: { tools: { codebuddy: false }, inlineTools: { cursor: false } },
    openApp: async (target, options) => {
      targets.push(target);
      assert.deepEqual(options, { exitOnError: false, onlyPending: true });
      return target !== 'antigravity';
    },
  });
  assert.equal(result, false);
  assert.deepEqual(targets, ['antigravity', 'codex']);
});

test('CDP readiness rejects empty and unrelated targets and skips a stale active-port file', async () => {
  let list = [];
  const good = http.createServer((_req, res) => res.end(JSON.stringify(list)));
  const stale = http.createServer((_req, res) => res.writeHead(401).end());
  const work = mkdtempSync(join(tmpdir(), 'atm-target-readiness-'));
  try {
    const [port, stalePort] = await Promise.all([listenServer(good), listenServer(stale)]);
    const portFile = join(work, 'DevToolsActivePort');
    writeFileSync(portFile, `${stalePort}\n`);
    const spec = { portFile, port };
    const listening = new Set([port, stalePort]);
    assert.equal(await findReadyCdpPort(spec, work, listening), null);
    list = [
      { type: 'page', url: 'about:blank', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/1` },
      { type: 'page', url: 'app://-/index.html', webSocketDebuggerUrl: `ws://127.0.0.1:${stalePort}/devtools/page/2` },
    ];
    assert.equal(await isCdpHttpReady(port), false);
    list.push({ type: 'page', url: 'app://-/index.html', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/3` });
    assert.equal(await findReadyCdpPort(spec, work, listening), port);
  } finally {
    await Promise.all([closeServer(good), closeServer(stale)]);
    rmSync(work, { recursive: true, force: true });
  }
});

test('cmdFingerprint formats lmfpd 3-round results and surfaces daemon HTTP errors without offline fallback', async () => {
  const lines = formatFingerprintOutput({
    ok: true,
    mode: 'lmfpd',
    run: {
      mode: 'lmfpd',
      targetName: 'My Relay',
      verdict: 'healthy',
      score: 94,
      summary: '识别为 claude-opus-4.6（置信度 94%），与声明模型一致',
      details: {
        candidates: [
          { model: 'claude-opus-4.6', displayName: 'claude-opus-4.6', probability: 0.94 },
          { model: 'claude-sonnet-4.6', displayName: 'claude-sonnet-4.6', probability: 0.06 },
        ],
        rounds: [
          { index: 1, ok: true, parsedCount: 305, expectedCount: 310, latencyMs: 1200 },
          { index: 2, ok: true, parsedCount: 312, expectedCount: 315, latencyMs: 1100 },
          { index: 3, ok: true, parsedCount: 298, expectedCount: 300, latencyMs: 1300 },
        ],
      },
    },
  });
  const text = lines.join('\n');
  assert.match(text, /\[lmfpd\] My Relay \| 结论: healthy \(置信度 94%\)/);
  assert.match(text, /claude-opus-4\.6 \(94%\)/);
  assert.match(text, /第 1 次: 305\/310 数字 · 1200ms/);
  assert.match(text, /第 3 次: 298\/300 数字 · 1300ms/);

  // Stub daemon returning HTTP 401 on /v1/fingerprint/run and /v1/providers DELETE
  const server = http.createServer((req, res) => {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
  });
  try {
    const port = await listenServer(server);
    const fpRes = await runSubprocessAsync(
      process.execPath,
      [CLI_BIN, 'fingerprint', '--target=ep-custom'],
      {
        env: {
          ...process.env,
          AI_TURN_METER_PORT: String(port),
          AI_TURN_METER_TOKEN: 'wrong-token',
        },
      }
    );
    assert.notEqual(fpRes.code, 0);
    assert.match(fpRes.stderr, /401/);
    assert.match(fpRes.stderr, /unauthorized/);

    const rmRes = await runSubprocessAsync(
      process.execPath,
      [CLI_BIN, 'providers', 'remove', 'ext:demo'],
      {
        env: {
          ...process.env,
          AI_TURN_METER_PORT: String(port),
          AI_TURN_METER_TOKEN: 'wrong-token',
        },
      }
    );
    assert.notEqual(rmRes.code, 0);
    assert.match(rmRes.stderr, /401/);
    assert.match(rmRes.stderr, /unauthorized/);
    assert.doesNotMatch(rmRes.stderr, /未找到插件/);
  } finally {
    await closeServer(server);
  }
});

test('CLI lightweight commands and cursor-hook.mjs emit zero SQLite ExperimentalWarning on stderr', async () => {
  for (const args of [['--version'], ['--help']]) {
    const res = await runSubprocessAsync(process.execPath, [CLI_BIN, ...args]);
    assert.equal(res.code, 0);
    assert.equal(res.stderr.trim(), '', `Expected clean stderr for cli ${args.join(' ')}, got: ${res.stderr}`);
  }

  // Online cursor-hook forwarding -> zero stderr
  let receivedHook = null;
  const stubServer = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (c) => {
      body += c;
    });
    req.on('end', () => {
      receivedHook = JSON.parse(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, buffered: true }));
    });
  });

  const tmpDir = mkdtempSync(join(tmpdir(), 'atm-cursor-hook-clean-'));
  try {
    const port = await listenServer(stubServer);
    const onlineRes = await runSubprocessAsync(process.execPath, [CURSOR_HOOK_BIN], {
      env: { ...process.env, AI_TURN_METER_PORT: String(port), AI_TURN_METER_STATE_DIR: tmpDir },
      stdinText: JSON.stringify({
        hook_event_name: 'beforeSubmitPrompt',
        conversation_id: 'c-clean',
        generation_id: 'g-clean',
      }),
    });
    assert.equal(onlineRes.code, 0);
    assert.equal(onlineRes.stderr.trim(), '', `Expected clean stderr for online cursor-hook, got: ${onlineRes.stderr}`);
    assert.equal(receivedHook?.conversation_id, 'c-clean');

    await closeServer(stubServer);

    // Offline cursor-hook spooling -> zero stderr and writes cursor-spool.jsonl
    const offlineStateDir = join(tmpDir, 'offline');
    const off1 = await runSubprocessAsync(process.execPath, [CURSOR_HOOK_BIN], {
      env: { ...process.env, AI_TURN_METER_PORT: String(port), AI_TURN_METER_STATE_DIR: offlineStateDir },
      stdinText: JSON.stringify({
        hook_event_name: 'beforeSubmitPrompt',
        conversation_id: 'c-off',
        generation_id: 'g-off',
        workspace_roots: ['/tmp/ws-offline'],
      }),
    });
    assert.equal(off1.code, 0);
    assert.equal(off1.stderr.trim(), '', `Expected clean stderr for offline hook 1, got: ${off1.stderr}`);

    const off2 = await runSubprocessAsync(process.execPath, [CURSOR_HOOK_BIN], {
      env: { ...process.env, AI_TURN_METER_PORT: String(port), AI_TURN_METER_STATE_DIR: offlineStateDir },
      stdinText: JSON.stringify({
        hook_event_name: 'stop',
        conversation_id: 'c-off',
        generation_id: 'g-off',
        model_id: 'claude-4-sonnet',
        input_tokens: 5000,
        cache_read_tokens: 4000,
        output_tokens: 200,
      }),
    });
    assert.equal(off2.code, 0);
    assert.equal(off2.stderr.trim(), '', `Expected clean stderr for offline hook 2, got: ${off2.stderr}`);

    const spoolPath = join(offlineStateDir, 'cursor-spool.jsonl');
    assert.ok(existsSync(spoolPath), 'Offline hook should spool completed turn to cursor-spool.jsonl');
    const spooledTurn = JSON.parse(readFileSync(spoolPath, 'utf8').trim());
    assert.equal(spooledTurn.turnUid, 'cursor:c-off:g-off');
    assert.equal(spooledTurn.totalInputTokens, 5000);
    assert.equal(spooledTurn.outputTokens, 200);
  } finally {
    try {
      await closeServer(stubServer);
    } catch {}
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('daemon --once --json keeps stdout machine-readable for CLI and daemon bin', async () => {
  const tmpState = mkdtempSync(join(tmpdir(), 'atm-daemon-once-json-'));
  const probe = http.createServer((_req, res) => res.end('ok'));
  try {
    const freePort = await listenServer(probe);
    await closeServer(probe);
    const cases = [
      ['cli', (port) => [CLI_BIN, 'daemon', '--once', '--json', `--port=${port}`]],
      ['bin', (port) => [DAEMON_BIN, '--once', '--json', `--port=${port}`]],
    ];
    for (const [name, makeArgs] of cases) {
      const res = await runSubprocessAsync(process.execPath, makeArgs(freePort), {
        env: {
          ...process.env,
          HOME: tmpState,
          AI_TURN_METER_DB: join(tmpState, `meter-${name}.db`),
          AI_TURN_METER_DISABLE_CDP: '1',
        },
        timeoutMs: 12000,
      });
      assert.equal(res.code, 0, res.stderr);
      assert.doesNotMatch(res.stdout, /\[ai-turn-meter\]/);
      const parsed = JSON.parse(res.stdout);
      assert.ok(parsed && typeof parsed === 'object');
      assert.ok(Object.prototype.hasOwnProperty.call(parsed, 'updatedAtMs'));
      assert.ok(Object.prototype.hasOwnProperty.call(parsed, 'recent'));
      assert.match(res.stderr, /daemon listening on/);
      assert.match(res.stderr, /daemon --once complete/);
    }
  } finally {
    try {
      await closeServer(probe);
    } catch {}
    rmSync(tmpState, { recursive: true, force: true });
  }
});

test('daemon.mjs handles EADDRINUSE cleanly with ISO timestamp and guards duplicate shutdown signals', async () => {
  const blocker = http.createServer((_req, res) => res.end('ok'));
  const tmpState = mkdtempSync(join(tmpdir(), 'atm-daemon-bin-'));
  try {
    const busyPort = await listenServer(blocker);
    const busyRes = await runSubprocessAsync(process.execPath, [DAEMON_BIN, `--port=${busyPort}`], {
      // The daemon must never open the real ~/.local/share/ai-turn-meter/meter.db or scan real
      // session logs: the DB path and every adapter root derive from HOME / AI_TURN_METER_DB.
      env: {
        ...process.env,
        HOME: tmpState,
        AI_TURN_METER_DB: join(tmpState, 'meter.db'),
        AI_TURN_METER_STATE_DIR: tmpState,
        AI_TURN_METER_DISABLE_CDP: '1',
      },
      timeoutMs: 8000,
    });
    assert.equal(busyRes.code, 1);
    assert.match(busyRes.stderr, /\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\]/);
    assert.match(busyRes.stderr, /EADDRINUSE/);
    assert.doesNotMatch(busyRes.stderr, /Unhandled 'error' event/);

    // Release port and test normal startup + double SIGTERM re-entrancy guard
    await closeServer(blocker);
    const child = spawn(process.execPath, [DAEMON_BIN, `--port=${busyPort}`], {
      env: {
        ...process.env,
        HOME: join(tmpState, 'run2'),
        AI_TURN_METER_DB: join(tmpState, 'run2', 'meter.db'),
        AI_TURN_METER_STATE_DIR: join(tmpState, 'run2'),
        AI_TURN_METER_DISABLE_CDP: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`Daemon failed to start: ${stderr}`)), 8000);
      child.stdout.on('data', (d) => {
        stdout += d;
        if (stdout.includes('daemon listening on')) {
          clearTimeout(t);
          resolve();
        }
      });
      child.stderr.on('data', (d) => {
        stderr += d;
      });
      child.once('exit', (code) => {
        clearTimeout(t);
        reject(new Error(`Daemon exited prematurely (${code}): ${stderr}`));
      });
    });

    assert.match(stdout, /\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\] \[ai-turn-meter\] daemon listening on/);

    // Send two rapid SIGTERMs to verify shuttingDown re-entrancy guard
    const exitResult = await new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {}
        reject(new Error('Daemon did not exit after SIGTERM'));
      }, 8000);
      child.once('exit', (code, signal) => {
        clearTimeout(t);
        resolve({ code, signal });
      });
      child.kill('SIGTERM');
      child.kill('SIGTERM');
    });

    assert.equal(exitResult.code, 0);
    const shutdownMatches = stdout.match(/received SIGTERM, shutting down daemon/g) || [];
    assert.equal(shutdownMatches.length, 1, `Expected single shutdown log, got stdout:\n${stdout}`);
    assert.match(stdout, /\[\d{4}-\d{2}-\d{2}T.*\] \[ai-turn-meter\] daemon stopped cleanly\./);
  } finally {
    try {
      await closeServer(blocker);
    } catch {}
    rmSync(tmpState, { recursive: true, force: true });
  }
});

test('vscode extension filters cursor-cloud, debounces SSE refresh, avoids reconnect clobber, and widens pollTimer', async () => {
  const sseClients = [];
  const requestedUrls = [];
  let matchCount = 0;

  const server = http.createServer((req, res) => {
    requestedUrls.push(req.url);
    if (req.url.startsWith('/v1/match')) {
      matchCount += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          turn: {
            tool: 'cursor',
            toolLabel: 'Cursor',
            model: 'claude-4-sonnet',
            inlineText: '输入 10k (80%) · 输出 500 · 55 tok/s',
            totalInputTokens: 10000,
            outputTokens: 500,
            cacheRatePct: 80,
            tps: 55,
          },
        })
      );
      return;
    }
    if (req.url.startsWith('/v1/turns')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          turns: [
            {
              tool: 'cursor',
              toolLabel: 'Cursor',
              host: 'cursor-cloud',
              model: 'grok-bot-default',
              inlineText: '输入 5k · 输出 100 · N/A tok/s',
              completedAtMs: Date.now(),
              uncachedInputTokens: 5000,
              cacheReadTokens: 0,
              tpsMethodLabel: '不可用',
            },
            {
              tool: 'cursor',
              toolLabel: 'Cursor',
              host: 'cursor-ide',
              model: 'claude-4-sonnet',
              inlineText: '输入 12k (90%) · 输出 400 · 60 tok/s',
              completedAtMs: Date.now(),
              uncachedInputTokens: 1200,
              cacheReadTokens: 10800,
              tpsMethodLabel: '扣工具含首字等待',
            },
          ],
        })
      );
      return;
    }
    if (req.url === '/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write(': connected\n\n');
      sseClients.push(res);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const port = await listenServer(server);

  const commands = new Map();
  let configListener = null;
  let pickedItems = null;
  const intervalDelays = [];
  const origSetInterval = globalThis.setInterval;
  globalThis.setInterval = (fn, delay, ...rest) => {
    intervalDelays.push(delay);
    return origSetInterval(fn, delay, ...rest);
  };

  const mockVscode = {
    StatusBarAlignment: { Right: 2 },
    MarkdownString: class {
      constructor() {
        this.value = '';
      }
      appendMarkdown(s) {
        this.value += s;
      }
    },
    env: { appName: 'Cursor' },
    workspace: {
      workspaceFolders: [{ uri: { fsPath: '/tmp/test-ws' } }],
      getConfiguration: () => ({
        get: (key) => {
          if (key === 'daemonUrl') return `http://127.0.0.1:${port}`;
          if (key === 'toolFilter') return 'auto';
          return undefined;
        },
      }),
      onDidChangeConfiguration: (fn) => {
        configListener = fn;
        return { dispose() {} };
      },
      onDidChangeWorkspaceFolders: () => ({ dispose() {} }),
    },
    window: {
      createStatusBarItem: () => ({
        text: '',
        tooltip: null,
        command: null,
        show() {},
        hide() {},
        dispose() {},
      }),
      showInformationMessage() {},
      showWarningMessage() {},
      showQuickPick: async (items) => {
        pickedItems = items;
        return undefined;
      },
    },
    commands: {
      registerCommand: (name, fn) => {
        commands.set(name, fn);
        return { dispose() {} };
      },
    },
  };

  const origLoad = Module._load;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === 'vscode') return mockVscode;
    return origLoad.call(this, request, parent, isMain);
  };

  const context = { subscriptions: [] };
  try {
    const req = Module.createRequire(import.meta.url);
    const extPath = join(REPO_ROOT, 'packages', 'vscode-extension', 'extension.js');
    delete req.cache[req.resolve(extPath)];
    const ext = req(extPath);
    ext.activate(context);

    // Wait for initial SSE connection
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(sseClients.length, 1);
    assert.ok(intervalDelays.includes(5000), `Expected initial 5000ms fallback poll, got ${intervalDelays}`);
    assert.ok(intervalDelays.includes(30000), `Expected 30000ms poll after SSE connect, got ${intervalDelays}`);

    // 1. showRecent sends excludeCloud=1 and defensively filters cursor-cloud client-side
    await commands.get('aiTurnMeter.showRecent')();
    const turnsUrl = requestedUrls.find((u) => u.startsWith('/v1/turns'));
    assert.ok(turnsUrl?.includes('tool=cursor'), `Expected tool=cursor in ${turnsUrl}`);
    assert.ok(turnsUrl?.includes('excludeCloud=1'), `Expected excludeCloud=1 in ${turnsUrl}`);
    assert.equal(pickedItems?.length, 1);
    assert.match(pickedItems[0].description, /claude-4-sonnet/);

    // 2. Burst of 8 SSE events within 10ms triggers only 1 debounced /v1/match call
    const beforeBurst = matchCount;
    for (let i = 0; i < 8; i += 1) {
      sseClients[0].write(`event: turn\ndata: {"id":${i}}\n\n`);
    }
    await new Promise((r) => setTimeout(r, 450));
    assert.equal(matchCount - beforeBurst, 1, `Expected 1 debounced refresh, got ${matchCount - beforeBurst}`);

    // 3. Reconnect clobber check: config change calls connectSse() destroying old stream;
    // old stream's error/close must NOT schedule a reconnect that opens a 3rd stream
    configListener({ affectsConfiguration: (s) => s === 'aiTurnMeter' });
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(sseClients.length, 2, 'Config change should open stream #2');
    // Wait briefly and verify stream #2 stays healthy and doesn't immediately drop to 5s poll
    const delaysBeforeWait = intervalDelays.length;
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(intervalDelays[intervalDelays.length - 1], 30000);
    assert.equal(intervalDelays.length, delaysBeforeWait);
  } finally {
    for (const sub of context.subscriptions) {
      try {
        sub.dispose?.();
      } catch {}
    }
    for (const c of sseClients) {
      try {
        c.end();
      } catch {}
    }
    Module._load = origLoad;
    globalThis.setInterval = origSetInterval;
    await closeServer(server);
  }
});

test('build-dmg semver sorting, .DS_Store filter, version parity check, and Homebrew caveats', () => {
  const sorted = sortSemverDesc(['v22.5.0', 'v24.9.0', 'v24.12.0', 'v24.2.1', 'v22.14.0', '.DS_Store']);
  assert.deepEqual(sorted, ['v24.12.0', 'v24.9.0', 'v24.2.1', 'v22.14.0', 'v22.5.0', '.DS_Store']);

  assert.equal(shouldCopyBundlePath('/repo/packages/daemon/.DS_Store'), false);
  assert.equal(shouldCopyBundlePath('/repo/packages/daemon/src/.DS_Store'), false);
  assert.equal(shouldCopyBundlePath('/repo/packages/daemon/src/server.mjs'), true);

  // Repo root passes version parity in both build scripts
  const dmgParity = assertDmgVersionParity(REPO_ROOT);
  const relParity = assertReleaseVersionParity(REPO_ROOT);
  assert.equal(dmgParity.rootVersion, dmgParity.vsixVersion);
  assert.equal(relParity.rootVersion, relParity.vsixVersion);

  // Mismatched package versions fail fast
  const tmpDir = mkdtempSync(join(tmpdir(), 'atm-parity-'));
  try {
    mkdirSync(join(tmpDir, 'packages', 'vscode-extension'), { recursive: true });
    writeFileSync(join(tmpDir, 'package.json'), JSON.stringify({ version: '0.2.30' }));
    writeFileSync(join(tmpDir, 'packages', 'vscode-extension', 'package.json'), JSON.stringify({ version: '0.2.29' }));
    assert.throws(() => assertDmgVersionParity(tmpDir), /Version mismatch/);
    assert.throws(() => assertReleaseVersionParity(tmpDir), /Version mismatch/);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  // Homebrew formula caveats mention brew upgrade + ai-turn-meter install
  const formula = readFileSync(join(REPO_ROOT, 'packaging', 'homebrew', 'ai-turn-meter.rb'), 'utf8');
  assert.match(formula, /brew upgrade/);
  assert.match(formula, /ai-turn-meter install/);
});

test('Node 22.5-22.14 compatibility: dynamic zstd fallback, sqlite flag detection, and no static zstd imports', () => {
  const sampleBuf = Buffer.from('28b52ffd', 'hex');
  assert.equal(decompressZstdSync(sampleBuf, { nativeImpl: null, cliFallback: null }), null);
  assert.equal(
    decompressZstdSync(sampleBuf, {
      nativeImpl: null,
      cliFallback: () => Buffer.from('ok'),
    }).toString('utf8'),
    'ok'
  );

  const codexSrc = readFileSync(join(REPO_ROOT, 'packages', 'daemon', 'src', 'adapters', 'codex.mjs'), 'utf8');
  const quotaSrc = readFileSync(join(REPO_ROOT, 'packages', 'daemon', 'src', 'quota.mjs'), 'utf8');
  assert.doesNotMatch(codexSrc, /import\s*\{[^}]*zstdDecompressSync[^}]*\}\s*from\s*['"]node:zlib['"]/);
  assert.doesNotMatch(quotaSrc, /import\s*\{[^}]*zstdDecompressSync[^}]*\}\s*from\s*['"]node:zlib['"]/);

  assert.equal(needsExperimentalSqliteFlag('22.5.0'), true);
  assert.equal(needsExperimentalSqliteFlag('22.12.9'), true);
  assert.equal(needsExperimentalSqliteFlag('22.13.0'), false);
  assert.equal(needsExperimentalSqliteFlag('24.12.0'), false);

  const plist225 = buildLaunchAgentPlist({ nodeBin: '/usr/local/bin/node', nodeVersion: '22.5.0' });
  const plist24 = buildLaunchAgentPlist({ nodeBin: '/usr/local/bin/node', nodeVersion: '24.12.0' });
  assert.match(plist225, /<string>--experimental-sqlite<\/string>/);
  assert.doesNotMatch(plist24, /--experimental-sqlite/);
  assert.match(plist225, /<string>--disable-warning=ExperimentalWarning<\/string>/);
  assert.match(plist24, /<string>--disable-warning=ExperimentalWarning<\/string>/);

  const tmpCliHome = mkdtempSync(join(tmpdir(), 'atm-cli-link-'));
  try {
    const cliDst = installCliLink({
      root: '/Applications/AI Turn Meter.app/Contents/Resources/runtime',
      nodeBin: process.execPath,
      homeDir: tmpCliHome,
      log: () => {},
    });
    const wrapper = readFileSync(cliDst, 'utf8');
    assert.match(wrapper, /--disable-warning=ExperimentalWarning/);
    const wickDst = join(tmpCliHome, '.local', 'bin', 'wick');
    assert.equal(lstatSync(wickDst).isSymbolicLink(), true);
    assert.equal(readlinkSync(wickDst), 'ai-turn-meter');

    uninstallCliLink({ dryRun: false, homeDir: tmpCliHome, log: () => {} });
    assert.equal(existsSync(cliDst), false);
    assert.throws(() => lstatSync(wickDst));

    // Pre-existing non-Wick binary at ~/.local/bin/wick must not be overwritten or uninstalled
    writeFileSync(wickDst, '#!/bin/sh\necho foreign\n', { mode: 0o755 });
    installCliLink({
      root: '/Applications/AI Turn Meter.app/Contents/Resources/runtime',
      nodeBin: process.execPath,
      homeDir: tmpCliHome,
      log: () => {},
    });
    assert.equal(lstatSync(wickDst).isSymbolicLink(), false);
    assert.match(readFileSync(wickDst, 'utf8'), /echo foreign/);
    uninstallCliLink({ dryRun: false, homeDir: tmpCliHome, log: () => {} });
    assert.equal(existsSync(wickDst), true);

    assert.equal(
      resolveInstalledAppExe(tmpCliHome),
      existsSync('/Applications/Wick.app/Contents/MacOS/AITurnMeter')
        ? '/Applications/Wick.app/Contents/MacOS/AITurnMeter'
        : existsSync('/Applications/AI Turn Meter.app/Contents/MacOS/AITurnMeter')
          ? '/Applications/AI Turn Meter.app/Contents/MacOS/AITurnMeter'
          : '/Applications/Wick.app/Contents/MacOS/AITurnMeter'
    );
  } finally {
    rmSync(tmpCliHome, { recursive: true, force: true });
  }
});

test('build-dmg Mach-O minos parsing and LSMinimumSystemVersion compatibility enforcement', () => {
  const sampleOtool = `
Load command 9
      cmd LC_BUILD_VERSION
  cmdsize 32
 platform 1
    minos 13.5
      sdk 15.0
`;
  assert.equal(parseMachOMinOs(sampleOtool), '13.5');
  assert.equal(parseMachOMinOs('cmd LC_VERSION_MIN_MACOSX\n version 13.0\n'), '13.0');
  assert.equal(
    resolveMinimumSystemVersion({ declaredMinOs: '13.0', binaryMinVersions: ['13.0', '13.5'] }),
    '13.5'
  );
  assert.equal(
    assertMinimumSystemVersionCompatible({
      plistMinOs: '13.5',
      binaries: [
        { name: 'AITurnMeter', minOs: '13.0' },
        { name: 'runtime/node', minOs: '13.5' },
      ],
    }),
    '13.5'
  );
  assert.throws(
    () =>
      assertMinimumSystemVersionCompatible({
        plistMinOs: '13.0',
        binaries: [{ name: 'runtime/node', minOs: '13.5' }],
      }),
    /LSMinimumSystemVersion \(13\.0\) is lower than runtime\/node Mach-O minos \(13\.5\)/
  );
});

test('createDeterministicTarGz produces identical SHA-256 across builds and verifyFormulaSha256 detects drift', () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'atm-det-tar-'));
  try {
    const s1 = join(tmpDir, 's1');
    const s2 = join(tmpDir, 's2');
    const longSub = join('ai-turn-meter-0.2.38', 'packages', 'desktop-macos', 'Sources', 'AITurnMeterApp', 'VeryLongNestedDirectoryNameForPaxTest');
    for (const root of [s1, s2]) {
      mkdirSync(join(root, longSub), { recursive: true });
      writeFileSync(join(root, 'ai-turn-meter-0.2.38', 'package.json'), '{"name":"ai-turn-meter"}\n');
      writeFileSync(join(root, longSub, 'hello-world-deterministic-test.txt'), 'deterministic content\n');
    }
    utimesSync(join(s1, 'ai-turn-meter-0.2.38', 'package.json'), new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:00:00Z'));
    utimesSync(join(s2, 'ai-turn-meter-0.2.38', 'package.json'), new Date('2026-11-27T12:34:56Z'), new Date('2026-11-27T12:34:56Z'));

    const t1 = join(tmpDir, 'a.tar.gz');
    const t2 = join(tmpDir, 'b.tar.gz');
    const sha1 = createDeterministicTarGz(s1, 'ai-turn-meter-0.2.38', t1);
    const sha2 = createDeterministicTarGz(s2, 'ai-turn-meter-0.2.38', t2);
    assert.equal(sha1, sha2);
    assert.equal(createHash('sha256').update(readFileSync(t1)).digest('hex'), sha1);

    const listed = execFileSync('tar', ['-tzf', t1], { encoding: 'utf8' });
    assert.match(listed, /hello-world-deterministic-test\.txt/);

    const rbPath = join(tmpDir, 'formula.rb');
    writeFileSync(rbPath, `class Foo < Formula\n  sha256 "${sha1}"\nend\n`);
    assert.equal(verifyFormulaSha256(rbPath, sha1).actual, sha1);
    assert.throws(() => verifyFormulaSha256(rbPath, '0'.repeat(64)), /sha256 mismatch/);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('assertReleaseNodeVersion requires the .nvmrc Node so local and CI gzip bytes match', () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'atm-nvmrc-'));
  try {
    assert.equal(assertReleaseNodeVersion(tmpDir, '24.22.3'), null);
    writeFileSync(join(tmpDir, '.nvmrc'), 'v24.12.0\n');
    assert.equal(assertReleaseNodeVersion(tmpDir, '24.12.0'), '24.12.0');
    assert.throws(() => assertReleaseNodeVersion(tmpDir, '24.22.3'), /must be built with Node 24\.12\.0/);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('cli readFlagValue preserves "=" inside values and parseDaemonPortFlag rejects invalid ports', async () => {
  assert.equal(readFlagValue(['--app=/tmp/A=B/App.app'], '--app='), '/tmp/A=B/App.app');
  assert.equal(parseDaemonPortFlag(['--port=47832'], 47831), 47832);
  assert.equal(parseDaemonPortFlag(['--port=abc'], 47831), null);
  assert.equal(parseDaemonPortFlag(['--port=0'], 47831), null);

  const badDaemon = await runSubprocessAsync(process.execPath, [CLI_BIN, 'daemon', '--port=notanumber']);
  assert.notEqual(badDaemon.code, 0);
  assert.match(badDaemon.stderr, /invalid --port/);
});

test('readInstalledVsixVersion reads extensions.json/folders without spawning CLIs and CURSOR_EVENTS includes tool hooks', () => {
  assert.ok(CURSOR_EVENTS.includes('preToolUse'));
  assert.ok(CURSOR_EVENTS.includes('postToolUse'));
  assert.ok(CURSOR_EVENTS.includes('postToolUseFailure'));

  const tmpHome = mkdtempSync(join(tmpdir(), 'atm-vsix-read-'));
  try {
    // Missing extensions return null; non-VSIX tools like devin always return null
    assert.equal(readInstalledVsixVersion('cursor', { homeDir: tmpHome }), null);
    assert.equal(readInstalledVsixVersion('codebuddy', { homeDir: tmpHome }), null);
    assert.equal(readInstalledVsixVersion('devin', { homeDir: tmpHome }), null);

    // Cursor manifest with existing extension directory
    const cursorExtDir = join(tmpHome, '.cursor', 'extensions');
    const cursorPkgDir = join(cursorExtDir, `${VSIX_EXT_ID}-0.2.42`);
    mkdirSync(cursorPkgDir, { recursive: true });
    writeFileSync(
      join(cursorExtDir, 'extensions.json'),
      JSON.stringify([
        {
          identifier: { id: VSIX_EXT_ID },
          version: '0.2.42',
          relativeLocation: `${VSIX_EXT_ID}-0.2.42`,
        },
      ])
    );
    assert.equal(readInstalledVsixVersion('cursor', { homeDir: tmpHome }), '0.2.42');

    // Stale manifest entry whose folder was removed returns null
    rmSync(cursorPkgDir, { recursive: true, force: true });
    assert.equal(readInstalledVsixVersion('cursor', { homeDir: tmpHome }), null);

    // CodeBuddy CN fallback to directory scan when extensions.json is absent
    const cbExtDir = join(tmpHome, '.codebuddycn', 'extensions', `${VSIX_EXT_ID}-0.2.41`);
    mkdirSync(cbExtDir, { recursive: true });
    writeFileSync(join(cbExtDir, 'package.json'), JSON.stringify({ version: '0.2.41' }));
    assert.equal(readInstalledVsixVersion('codebuddy', { homeDir: tmpHome }), '0.2.41');
  } finally {
    rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('daemon.mjs exits non-zero on startup failure and --once failure without hanging', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'atm-daemon-fail-'));
  const probe = http.createServer((_req, res) => res.end('ok'));
  try {
    const freePort = await listenServer(probe);
    await closeServer(probe);

    const blockingFile = join(tmpDir, 'not-a-dir');
    writeFileSync(blockingFile, 'blocker');
    const badDbEnv = {
      ...process.env,
      HOME: tmpDir,
      AI_TURN_METER_DB: join(blockingFile, 'meter.db'),
      AI_TURN_METER_STATE_DIR: tmpDir,
      AI_TURN_METER_DISABLE_CDP: '1',
    };

    const failRun = await runSubprocessAsync(process.execPath, [DAEMON_BIN, `--port=${freePort}`], {
      env: badDbEnv,
      timeoutMs: 8000,
    });
    assert.equal(failRun.code, 1, `expected exit 1 on startup failure, stderr:\n${failRun.stderr}`);
    assert.doesNotMatch(failRun.stderr, /daemon kept alive/);

    const failOnceRun = await runSubprocessAsync(process.execPath, [DAEMON_BIN, '--once', `--port=${freePort}`], {
      env: badDbEnv,
      timeoutMs: 8000,
    });
    assert.equal(failOnceRun.code, 1, `expected exit 1 on --once startup failure, stderr:\n${failOnceRun.stderr}`);
    assert.doesNotMatch(failOnceRun.stderr, /daemon kept alive/);

    const okOnceRun = await runSubprocessAsync(
      process.execPath,
      [DAEMON_BIN, '--once', '--json', `--port=${freePort}`],
      {
        env: {
          ...process.env,
          HOME: tmpDir,
          AI_TURN_METER_DB: join(tmpDir, 'ok.db'),
          AI_TURN_METER_STATE_DIR: tmpDir,
          AI_TURN_METER_DISABLE_CDP: '1',
        },
        timeoutMs: 12000,
      }
    );
    assert.equal(okOnceRun.code, 0, okOnceRun.stderr);
    const parsed = JSON.parse(okOnceRun.stdout);
    assert.ok(Array.isArray(parsed.recent));
  } finally {
    try {
      await closeServer(probe);
    } catch {}
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runDoctor requires all CURSOR_EVENTS for cursorHooks.configured', async () => {
  const tmpHome = mkdtempSync(join(tmpdir(), 'atm-doctor-hooks-'));
  const probe = http.createServer((_req, res) => res.end('ok'));
  try {
    const port = await listenServer(probe);
    await closeServer(probe);
    const hooksPath = join(tmpHome, '.cursor', 'hooks.json');
    mkdirSync(join(tmpHome, '.cursor'), { recursive: true });
    writeFileSync(
      hooksPath,
      JSON.stringify({
        version: 1,
        hooks: {
          afterAgentResponse: [{ command: 'node /tmp/cursor-hook.mjs' }],
          stop: [{ command: 'node /tmp/cursor-hook.mjs' }],
        },
      })
    );
    const partialReport = await runDoctor({ port, homeDir: tmpHome });
    assert.equal(partialReport.cursorHooks.configured, false);

    patchCursorHooks({ homeDir: tmpHome, hookCmd: 'node /tmp/cursor-hook.mjs', log: () => {} });
    const fullReport = await runDoctor({ port, homeDir: tmpHome });
    assert.equal(fullReport.cursorHooks.configured, true);
  } finally {
    try {
      await closeServer(probe);
    } catch {}
    rmSync(tmpHome, { recursive: true, force: true });
  }
});
