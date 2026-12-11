import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';

import {
  CLAUDE_PLUGIN_NAME,
  inspectClaudePlugin,
  installClaudePlugin,
  isClaudeInlineEnabledInConfig,
  uninstallClaudePlugin,
} from '../packages/daemon/src/installer.mjs';
import { createMeterServer } from '../packages/daemon/src/server.mjs';

const REPO_ROOT = process.cwd();

function makeRoot(tmpDir, { withPlugin = true, version = '9.9.9' } = {}) {
  const root = join(tmpDir, 'root');
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ version }));
  if (withPlugin) {
    const src = join(root, 'packages', 'claude-plugin');
    mkdirSync(join(src, '.claude-plugin'), { recursive: true });
    mkdirSync(join(src, 'hooks'), { recursive: true });
    mkdirSync(join(src, '.claude-plugin', 'types'), { recursive: true });
    writeFileSync(join(src, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: CLAUDE_PLUGIN_NAME }));
    writeFileSync(join(src, 'hooks', 'hooks.json'), JSON.stringify({ modules: ['./register.tsx'] }));
    writeFileSync(join(src, 'hooks', 'register.tsx'), 'export const register = () => {}\n');
    writeFileSync(join(src, '.claude-plugin', 'types', 'index.d.ts'), '// engine-written\n');
    writeFileSync(join(src, 'tsconfig.json'), '{ "extends": "./.claude-plugin/types/tsconfig.json" }\n');
    writeFileSync(join(src, '.DS_Store'), 'junk');
    writeFileSync(join(src, '.gitignore'), 'tsconfig.json\n');
    writeFileSync(join(src, 'turn-meter.test.tsx'), 'test()\n');
  }
  return root;
}

function configRoot(homeDir, key) {
  return join(homeDir, key === 'claude-code' ? '.claude' : '.claude-magpie-desktop');
}

function deployed(homeDir, key) {
  return join(configRoot(homeDir, key), 'plugins', CLAUDE_PLUGIN_NAME);
}

function legacyDeployed(homeDir, key) {
  return join(configRoot(homeDir, key), 'skills', CLAUDE_PLUGIN_NAME);
}

function readSettings(homeDir, key) {
  return JSON.parse(readFileSync(join(configRoot(homeDir, key), 'settings.json'), 'utf8'));
}

test('installClaudePlugin deploys into every existing Claude config root and leaves absent ones alone', () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'atm-claude-plugin-'));
  try {
    const root = makeRoot(tmpDir);
    const home = join(tmpDir, 'home');
    mkdirSync(join(home, '.claude'), { recursive: true });
    mkdirSync(join(home, '.claude-magpie-desktop'), { recursive: true });
    // a staging folder left behind by a killed install
    const stale = join(home, '.claude', '.turn-meter.install-4242-1');
    mkdirSync(stale, { recursive: true });
    writeFileSync(join(stale, 'half-copied.tsx'), 'x');

    const logs = [];
    const results = installClaudePlugin({ root, homeDir: home, log: (m) => logs.push(m) });
    assert.deepEqual(results.map((r) => [r.key, r.status]), [
      ['claude-code', 'installed'],
      ['claude-magpie', 'installed'],
    ]);

    for (const key of ['claude-code', 'claude-magpie']) {
      const dir = deployed(home, key);
      assert.ok(existsSync(join(dir, '.claude-plugin', 'plugin.json')));
      assert.ok(existsSync(join(dir, 'hooks', 'register.tsx')));
      // engine-written types, test files, and OS junk never ship
      assert.equal(existsSync(join(dir, '.claude-plugin', 'types')), false);
      assert.equal(existsSync(join(dir, 'tsconfig.json')), false);
      assert.equal(existsSync(join(dir, '.DS_Store')), false);
      assert.equal(existsSync(join(dir, '.gitignore')), false);
      assert.equal(existsSync(join(dir, 'turn-meter.test.tsx')), false);
      const marker = JSON.parse(readFileSync(join(dir, '.ai-turn-meter.json'), 'utf8'));
      assert.equal(marker.managedBy, 'ai-turn-meter');
      assert.equal(marker.packageVersion, '9.9.9');
      const settings = readSettings(home, key);
      assert.equal(settings.env.CLAUDE_CODE_PLUGIN_DIRS, dir);
    }
    // nothing staged is left behind next to the deployed folders
    assert.deepEqual(readdirSync(join(home, '.claude')).sort(), ['plugins', 'settings.json']);
    assert.deepEqual(readdirSync(join(home, '.claude', 'plugins')), [CLAUDE_PLUGIN_NAME]);

    const state = inspectClaudePlugin({ homeDir: home, root });
    assert.deepEqual(state.map((s) => [s.key, s.installed, s.managed, s.registered, s.packageVersion]), [
      ['claude-code', true, true, true, '9.9.9'],
      ['claude-magpie', true, true, true, '9.9.9'],
    ]);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('installClaudePlugin skips a Claude that is not installed and a package without the plugin', () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'atm-claude-plugin-skip-'));
  try {
    const home = join(tmpDir, 'home');
    mkdirSync(join(home, '.claude-magpie-desktop'), { recursive: true });

    const withPlugin = installClaudePlugin({ root: makeRoot(tmpDir), homeDir: home, log: () => {} });
    assert.deepEqual(withPlugin.map((r) => [r.key, r.status]), [
      ['claude-code', 'skipped'],
      ['claude-magpie', 'installed'],
    ]);
    assert.equal(existsSync(join(home, '.claude')), false);

    const bare = installClaudePlugin({
      root: makeRoot(join(tmpDir, 'bare'), { withPlugin: false }),
      homeDir: home,
      log: () => {},
    });
    assert.deepEqual(bare.map((r) => r.status), ['skipped', 'skipped']);
    assert.equal(bare[1].reason, 'not in this package');
    // a package without the plugin leaves an already deployed copy untouched
    assert.ok(existsSync(join(deployed(home, 'claude-magpie'), 'hooks', 'hooks.json')));
    assert.equal(inspectClaudePlugin({ homeDir: home, root: join(tmpDir, 'bare', 'root') })[1].sourceAvailable, false);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('a folder ai-turn-meter did not write is never overwritten or removed', () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'atm-claude-plugin-foreign-'));
  try {
    const root = makeRoot(tmpDir);
    const home = join(tmpDir, 'home');
    const foreign = deployed(home, 'claude-magpie');
    mkdirSync(foreign, { recursive: true });
    writeFileSync(join(foreign, 'mine.txt'), 'hand-made');

    const logs = [];
    const results = installClaudePlugin({ root, homeDir: home, log: (m) => logs.push(m) });
    assert.deepEqual(results.map((r) => r.status), ['skipped', 'foreign']);
    assert.ok(logs.some((l) => l.includes('[WARN]') && l.includes('Claude Magpie')));
    assert.deepEqual(readdirSync(foreign), ['mine.txt']);
    assert.equal(inspectClaudePlugin({ homeDir: home, root })[1].managed, false);

    const removal = uninstallClaudePlugin({ homeDir: home, log: () => {} });
    assert.deepEqual(removal.map((r) => r.status), ['absent', 'foreign']);
    assert.ok(existsSync(join(foreign, 'mine.txt')));
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('reinstall replaces the managed copy and uninstall removes it; dry-run writes nothing', () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'atm-claude-plugin-reinstall-'));
  try {
    const root = makeRoot(tmpDir, { version: '9.9.9' });
    const home = join(tmpDir, 'home');
    mkdirSync(join(home, '.claude'), { recursive: true });

    const dry = installClaudePlugin({ dryRun: true, root, homeDir: home, log: () => {} });
    assert.deepEqual(dry.map((r) => r.status), ['dry_run', 'skipped']);
    assert.equal(existsSync(deployed(home, 'claude-code')), false);

    installClaudePlugin({ root, homeDir: home, log: () => {} });
    writeFileSync(join(deployed(home, 'claude-code'), 'stale.txt'), 'from an older version');
    writeFileSync(join(root, 'package.json'), JSON.stringify({ version: '10.0.0' }));
    installClaudePlugin({ root, homeDir: home, log: () => {} });
    assert.equal(existsSync(join(deployed(home, 'claude-code'), 'stale.txt')), false);
    assert.equal(inspectClaudePlugin({ homeDir: home, root })[0].packageVersion, '10.0.0');

    const dryRemoval = uninstallClaudePlugin({ dryRun: true, homeDir: home, log: () => {} });
    assert.deepEqual(dryRemoval.map((r) => r.status), ['dry_run', 'absent']);
    assert.ok(existsSync(deployed(home, 'claude-code')));

    const removed = uninstallClaudePlugin({ homeDir: home, log: () => {} });
    assert.deepEqual(removed.map((r) => r.status), ['removed', 'absent']);
    assert.equal(existsSync(deployed(home, 'claude-code')), false);
    // the plugins folder itself belongs to Claude and stays; settings entry is removed
    assert.ok(existsSync(join(home, '.claude', 'plugins')));
    assert.equal(readSettings(home, 'claude-code').env, undefined);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('installClaudePlugin preserves existing settings.json entries and migrates legacy skills/turn-meter', () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'atm-claude-plugin-migrate-'));
  try {
    const root = makeRoot(tmpDir, { version: '9.9.9' });
    const home = join(tmpDir, 'home');
    mkdirSync(configRoot(home, 'claude-code'), { recursive: true });
    mkdirSync(configRoot(home, 'claude-magpie'), { recursive: true });

    // Pre-existing settings with custom keys and another plugin dir
    writeFileSync(
      join(configRoot(home, 'claude-magpie'), 'settings.json'),
      JSON.stringify(
        {
          permissions: { defaultMode: 'bypassPermissions' },
          env: {
            CLAUDE_CODE_MAX_CONTEXT_TOKENS: '1048576',
            CLAUDE_CODE_PLUGIN_DIRS: '/tmp/other-plugin',
          },
        },
        null,
        2
      )
    );
    // Legacy ai-turn-meter-managed skills/turn-meter in Magpie -> should be removed on install
    const managedLegacy = legacyDeployed(home, 'claude-magpie');
    mkdirSync(managedLegacy, { recursive: true });
    writeFileSync(join(managedLegacy, '.ai-turn-meter.json'), JSON.stringify({ managedBy: 'ai-turn-meter' }));

    // Foreign (non-managed) skills/turn-meter in Claude Code -> must stay untouched
    const foreignLegacy = legacyDeployed(home, 'claude-code');
    mkdirSync(foreignLegacy, { recursive: true });
    writeFileSync(join(foreignLegacy, 'mine.txt'), 'keep');

    const res = installClaudePlugin({ root, homeDir: home, log: () => {} });
    assert.deepEqual(res.map((r) => r.status), ['installed', 'installed']);
    assert.equal(existsSync(managedLegacy), false);
    assert.equal(existsSync(join(foreignLegacy, 'mine.txt')), true);

    const magpieSettings = readSettings(home, 'claude-magpie');
    assert.deepEqual(magpieSettings.permissions, { defaultMode: 'bypassPermissions' });
    assert.equal(magpieSettings.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, '1048576');
    assert.equal(
      magpieSettings.env.CLAUDE_CODE_PLUGIN_DIRS,
      ['/tmp/other-plugin', deployed(home, 'claude-magpie')].join(delimiter)
    );

    // If settings.json loses our CLAUDE_CODE_PLUGIN_DIRS entry, inspect reports not installed (not foreign)
    writeFileSync(
      join(configRoot(home, 'claude-magpie'), 'settings.json'),
      JSON.stringify({ permissions: { defaultMode: 'bypassPermissions' }, env: { CLAUDE_CODE_PLUGIN_DIRS: '/tmp/other-plugin' } })
    );
    const partial = inspectClaudePlugin({ homeDir: home, root })[1];
    assert.equal(partial.installed, false);
    assert.equal(partial.managed, false);
    assert.equal(partial.registered, false);

    // Reinstall restores registration without duplicating
    installClaudePlugin({ root, homeDir: home, log: () => {} });
    installClaudePlugin({ root, homeDir: home, log: () => {} });
    assert.equal(
      readSettings(home, 'claude-magpie').env.CLAUDE_CODE_PLUGIN_DIRS,
      ['/tmp/other-plugin', deployed(home, 'claude-magpie')].join(delimiter)
    );

    // Uninstall removes only our path and preserves /tmp/other-plugin and other settings
    uninstallClaudePlugin({ homeDir: home, log: () => {} });
    const afterUninstall = readSettings(home, 'claude-magpie');
    assert.deepEqual(afterUninstall.permissions, { defaultMode: 'bypassPermissions' });
    assert.equal(afterUninstall.env.CLAUDE_CODE_PLUGIN_DIRS, '/tmp/other-plugin');
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('installClaudePlugin refuses to overwrite corrupted settings.json', () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'atm-claude-plugin-badjson-'));
  try {
    const root = makeRoot(tmpDir);
    const home = join(tmpDir, 'home');
    mkdirSync(configRoot(home, 'claude-magpie'), { recursive: true });
    const badPath = join(configRoot(home, 'claude-magpie'), 'settings.json');
    writeFileSync(badPath, '{ not valid json');

    const res = installClaudePlugin({ root, homeDir: home, log: () => {} });
    assert.equal(res[1].status, 'failed');
    assert.equal(readFileSync(badPath, 'utf8'), '{ not valid json');
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('the shipped plugin is a complete, loadable Claude plugin', () => {
  const src = join(REPO_ROOT, 'packages', 'claude-plugin');
  const manifest = JSON.parse(readFileSync(join(src, '.claude-plugin', 'plugin.json'), 'utf8'));
  assert.equal(manifest.name, CLAUDE_PLUGIN_NAME);
  assert.ok(manifest.description);
  assert.ok(existsSync(join(src, 'hooks', 'hooks.json')));
  assert.ok(existsSync(join(src, 'hooks', 'register.tsx')));
  assert.ok(existsSync(join(src, 'hooks', 'backfill.ts')));
  assert.ok(existsSync(join(src, 'types', 'index.d.ts')));
  // never ship what the engine writes into a hot-reloaded folder
  assert.equal(existsSync(join(src, '.claude-plugin', 'types')), false);
});

test('isClaudeInlineEnabledInConfig honors enabled, inlineEnabled, tools.claude and inlineTools.claude', () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'atm-claude-cfg-'));
  try {
    const stateDir = join(tmpDir, '.local', 'share', 'ai-turn-meter');
    assert.equal(isClaudeInlineEnabledInConfig({ homeDir: tmpDir }), true);

    mkdirSync(stateDir, { recursive: true });
    const writeCfg = (obj) => writeFileSync(join(stateDir, 'config.json'), JSON.stringify(obj));

    writeCfg({ inlineTools: { claude: false } });
    assert.equal(isClaudeInlineEnabledInConfig({ homeDir: tmpDir }), false);

    writeCfg({ inlineEnabled: false, inlineTools: { claude: true } });
    assert.equal(isClaudeInlineEnabledInConfig({ homeDir: tmpDir }), false);

    writeCfg({ tools: { claude: false }, inlineTools: { claude: true } });
    assert.equal(isClaudeInlineEnabledInConfig({ homeDir: tmpDir }), false);

    writeCfg({ enabled: false, inlineTools: { claude: true } });
    assert.equal(isClaudeInlineEnabledInConfig({ homeDir: tmpDir }), false);

    writeCfg({ enabled: true, inlineEnabled: true, tools: { claude: true }, inlineTools: { claude: true } });
    assert.equal(isClaudeInlineEnabledInConfig({ homeDir: tmpDir }), true);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('POST /v1/config toggles Claude turn-meter plugin deployment and GET /v1/apps reports status', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'atm-claude-toggle-'));
  const root = makeRoot(tmpDir, { version: '9.9.9' });
  const home = join(tmpDir, 'home');
  const stateDir = join(tmpDir, 'state');
  mkdirSync(join(home, '.claude'), { recursive: true });
  mkdirSync(join(home, '.claude-magpie-desktop'), { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  // Seed managed copy in ~/.claude and a foreign copy in ~/.claude-magpie-desktop
  installClaudePlugin({ root, homeDir: home, log: () => {} });
  const magpieDst = deployed(home, 'claude-magpie');
  rmSync(magpieDst, { recursive: true, force: true });
  mkdirSync(magpieDst, { recursive: true });
  writeFileSync(join(magpieDst, 'custom.txt'), 'keep-me');

  const meter = createMeterServer({
    requireAuthToken: false,
    port: 0,
    dbPath: ':memory:',
    stateDir,
    enableWatchers: false,
    enableCdp: false,
    enableAntigravityRpc: false,
    enableQuotaProbe: false,
    enableExternalProviders: false,
    enableClaudePluginSync: true,
    claudePluginHomeDir: home,
    claudePluginRoot: root,
  });

  try {
    const { port } = await meter.start();
    const base = `http://127.0.0.1:${port}`;
    const postCfg = async (body) => {
      const res = await fetch(`${base}/v1/config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      assert.equal(res.status, 200);
      return res.json();
    };

    // Initial /v1/apps reports 1 managed + 1 foreign
    const apps0 = await (await fetch(`${base}/v1/apps`)).json();
    assert.equal(apps0.apps.claude.claudePlugin.enabled, true);
    assert.equal(apps0.apps.claude.claudePlugin.targetCount, 2);
    assert.equal(apps0.apps.claude.claudePlugin.managedCount, 1);
    assert.equal(apps0.apps.claude.claudePlugin.foreignCount, 1);

    // Toggle off inlineTools.claude -> removes managed copy and unregisters settings.json, preserves foreign copy
    const offRes = await postCfg({ inlineTools: { claude: false } });
    assert.equal(offRes.config.inlineTools.claude, false);
    assert.equal(existsSync(deployed(home, 'claude-code')), false);
    assert.equal(readSettings(home, 'claude-code').env?.CLAUDE_CODE_PLUGIN_DIRS, undefined);
    assert.equal(existsSync(join(magpieDst, 'custom.txt')), true);
    assert.equal(offRes.claudePlugin.enabled, false);
    assert.equal(offRes.claudePlugin.managedCount, 0);
    assert.equal(offRes.claudePlugin.foreignCount, 1);

    // Toggle back on -> deploys managed copy and registers settings.json again without touching foreign copy
    const onRes = await postCfg({ inlineTools: { claude: true } });
    assert.equal(onRes.config.inlineTools.claude, true);
    assert.equal(existsSync(join(deployed(home, 'claude-code'), '.ai-turn-meter.json')), true);
    assert.equal(readSettings(home, 'claude-code').env?.CLAUDE_CODE_PLUGIN_DIRS, deployed(home, 'claude-code'));
    assert.equal(existsSync(join(magpieDst, 'custom.txt')), true);
    assert.equal(onRes.claudePlugin.managedCount, 1);
    assert.equal(onRes.claudePlugin.foreignCount, 1);

    // Master inlineEnabled=false also removes managed copy; re-enabling restores it
    await postCfg({ inlineEnabled: false });
    assert.equal(existsSync(deployed(home, 'claude-code')), false);
    await postCfg({ inlineEnabled: true });
    assert.equal(existsSync(join(deployed(home, 'claude-code'), '.ai-turn-meter.json')), true);

    // Disabling tools.claude also removes managed copy; re-enabling restores it
    await postCfg({ tools: { claude: false } });
    assert.equal(existsSync(deployed(home, 'claude-code')), false);
    await postCfg({ tools: { claude: true } });
    assert.equal(existsSync(join(deployed(home, 'claude-code'), '.ai-turn-meter.json')), true);
  } finally {
    await meter.stop();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
