import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  APP_SPECS,
  DEFAULT_DAEMON_PORT,
  inspectAppsStatusAsync,
  resolveAppPaths,
} from './apps.mjs';

export const LAUNCH_AGENT_LABEL = 'com.local.ai-turn-meter.daemon';
export const APP_LAUNCH_AGENT_LABEL = 'com.local.ai-turn-meter.app';
export const VSIX_EXT_ID = 'local-ai-turn-meter.ai-turn-meter';
export const CLAUDE_PLUGIN_NAME = 'turn-meter';

/** Written into a deployed plugin folder; a folder without it is never overwritten or removed. */
const CLAUDE_PLUGIN_MARKER = '.ai-turn-meter.json';

export const CURSOR_EVENTS = [
  'beforeSubmitPrompt',
  'preToolUse',
  'postToolUse',
  'postToolUseFailure',
  'beforeShellExecution',
  'afterShellExecution',
  'beforeMCPExecution',
  'afterMCPExecution',
  'afterAgentResponse',
  'stop',
];

const VSIX_EXTENSION_DIRS = {
  cursor: ['.cursor/extensions'],
  codebuddy: ['.codebuddycn/extensions', '.codebuddy/extensions'],
};

function compareSemverStrings(a, b) {
  const pa = String(a || '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '').split('.').map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff;
  }
  return String(a || '').localeCompare(String(b || ''));
}

export function readInstalledVsixVersion(key, { homeDir = homedir(), extId = VSIX_EXT_ID } = {}) {
  const relDirs = VSIX_EXTENSION_DIRS[key];
  if (!relDirs) return null;
  const targetId = String(extId || '').toLowerCase();

  for (const relDir of relDirs) {
    const extDir = join(homeDir, relDir);
    if (!existsSync(extDir)) continue;

    const manifestPath = join(extDir, 'extensions.json');
    if (existsSync(manifestPath)) {
      try {
        const list = JSON.parse(readFileSync(manifestPath, 'utf8'));
        if (Array.isArray(list)) {
          const matches = list
            .filter((item) => String(item?.identifier?.id || '').toLowerCase() === targetId)
            .filter((item) => {
              const loc =
                typeof item?.relativeLocation === 'string' && item.relativeLocation
                  ? join(extDir, item.relativeLocation)
                  : typeof item?.location?.fsPath === 'string' && item.location.fsPath
                    ? item.location.fsPath
                    : null;
              return !loc || existsSync(loc);
            });
          if (matches.length > 0) {
            matches.sort((a, b) => compareSemverStrings(b?.version, a?.version));
            const ver = matches[0]?.version;
            return typeof ver === 'string' && ver.trim() ? ver.trim() : 'installed';
          }
          continue;
        }
      } catch {}
    }

    try {
      const prefix = `${targetId}-`;
      const versions = [];
      for (const name of readdirSync(extDir)) {
        if (!name.toLowerCase().startsWith(prefix)) continue;
        const pkgPath = join(extDir, name, 'package.json');
        let ver = name.slice(prefix.length) || 'installed';
        if (existsSync(pkgPath)) {
          try {
            const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
            if (typeof pkg?.version === 'string' && pkg.version.trim()) {
              ver = pkg.version.trim();
            }
          } catch {}
        }
        versions.push(ver);
      }
      if (versions.length > 0) {
        versions.sort((a, b) => compareSemverStrings(b, a));
        return versions[0];
      }
    } catch {}
  }

  return null;
}

const LEGACY_APPS = [
  'AI Turn Meter.app',
  'Codex (Meter).app',
  'Cursor (Meter).app',
  'CodeBuddy CN (Meter).app',
];

/**
 * Resolve runtime package root. Prefers stable Homebrew opt_libexec when provided
 * so LaunchAgent and Cursor hooks survive patch upgrades across Cellar versions.
 */
export function resolvePackageRoot() {
  const fromFile = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  const stable = process.env.AI_TURN_METER_STABLE_ROOT;
  if (stable && existsSync(join(stable, 'packages', 'daemon', 'bin', 'daemon.mjs'))) {
    return stable;
  }
  return fromFile;
}

const packageMetaCache = new Map();

export function getPackageMeta(root = resolvePackageRoot()) {
  const envUrl = process.env.AI_TURN_METER_UPDATE_URL || '';
  const pkgPath = join(root, 'package.json');
  try {
    const mtimeMs = statSync(pkgPath).mtimeMs;
    const cached = packageMetaCache.get(root);
    if (cached && cached.mtimeMs === mtimeMs && cached.envUrl === envUrl) {
      return cached.meta;
    }
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    const meta = {
      version: pkg.version || '0.0.0',
      root,
      updateFeedUrl: envUrl || pkg.updateFeedUrl || null,
    };
    packageMetaCache.set(root, { mtimeMs, envUrl, meta });
    return meta;
  } catch {
    return {
      version: '0.0.0',
      root,
      updateFeedUrl: envUrl || null,
    };
  }
}

export function resolveNodeBin() {
  const envNode = process.env.AI_TURN_METER_NODE_BIN;
  if (envNode && existsSync(envNode)) return envNode;
  return process.execPath;
}

function quoteShellArg(arg) {
  const s = String(arg ?? '');
  if (s === '') return "''";
  return /[\s"'\\$&|;<>()!*?~`[\]{}#=]/.test(s) ? `'${s.replace(/'/g, `'\\''`)}'` : s;
}

function writeAtomicTextFile(targetPath, content, mode = undefined) {
  mkdirSync(dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    writeFileSync(tmpPath, content, mode !== undefined ? { encoding: 'utf8', mode } : 'utf8');
    if (mode !== undefined) chmodSync(tmpPath, mode);
    renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
}

export function buildHookCommand({ nodeBin = resolveNodeBin(), root = resolvePackageRoot() } = {}) {
  const hookScript = join(root, 'packages', 'daemon', 'bin', 'cursor-hook.mjs');
  return `${quoteShellArg(nodeBin)} ${quoteShellArg(hookScript)}`;
}

/**
 * Node 22.5–22.12 ships `node:sqlite` behind `--experimental-sqlite` (unflagged in 22.13+).
 */
export function needsExperimentalSqliteFlag(version = process.versions.node) {
  const clean = String(version || '').replace(/^v/i, '');
  const [major = 0, minor = 0] = clean.split('.').map(Number);
  return major === 22 && minor >= 5 && minor < 13;
}

function detectNodeVersion(nodeBin) {
  if (!nodeBin || nodeBin === process.execPath) return process.versions.node || '0.0.0';
  try {
    return execFileSync(nodeBin, ['-p', 'process.versions.node'], {
      encoding: 'utf8',
      timeout: 2000,
    }).trim();
  } catch {
    return process.versions.node || '0.0.0';
  }
}

/**
 * Verify Node version (>= 22.5, required for built-in `node:sqlite`).
 */
export async function checkNodeRuntime() {
  const version = process.versions.node || '0.0.0';
  const [major = 0, minor = 0] = version.split('.').map(Number);
  const versionOk = major > 22 || (major === 22 && minor >= 5);
  return { ok: versionOk, version, sqlite: versionOk };
}

function defaultLog(dryRun) {
  return (msg) => console.log(`${dryRun ? '[dry-run] ' : ''}${msg}`);
}

export function patchCursorHooks({
  dryRun = false,
  homeDir = homedir(),
  hookCmd = buildHookCommand(),
  log = defaultLog(dryRun),
} = {}) {
  const hooksPath = join(homeDir, '.cursor', 'hooks.json');
  let raw = {};
  if (existsSync(hooksPath)) {
    raw = JSON.parse(readFileSync(hooksPath, 'utf8'));
    if (!dryRun) {
      copyFileSync(hooksPath, `${hooksPath}.bak-ai-turn-meter`);
    }
  }
  const hooks = raw.hooks && typeof raw.hooks === 'object' ? { ...raw.hooks } : {};

  for (const ev of CURSOR_EVENTS) {
    const existing = Array.isArray(hooks[ev]) ? hooks[ev] : [];
    const filtered = existing.filter(
      (item) => !(typeof item?.command === 'string' && item.command.includes('cursor-hook.mjs'))
    );
    filtered.push({ command: hookCmd });
    hooks[ev] = filtered;
  }

  const version = typeof raw.version === 'number' ? raw.version : 1;
  const config = { ...raw, version, hooks };

  log(`Update Cursor hooks: ${hooksPath}`);
  if (!dryRun) {
    writeAtomicTextFile(hooksPath, `${JSON.stringify(config, null, 2)}\n`);
  }
  return hooksPath;
}

export function cleanCursorHooks({
  dryRun = false,
  homeDir = homedir(),
  log = defaultLog(dryRun),
} = {}) {
  const hooksPath = join(homeDir, '.cursor', 'hooks.json');
  if (!existsSync(hooksPath)) return false;
  const cfg = JSON.parse(readFileSync(hooksPath, 'utf8'));
  if (!cfg.hooks || typeof cfg.hooks !== 'object') return false;
  for (const [k, arr] of Object.entries(cfg.hooks)) {
    if (Array.isArray(arr)) {
      cfg.hooks[k] = arr.filter(
        (item) => !(typeof item?.command === 'string' && item.command.includes('cursor-hook.mjs'))
      );
    }
  }
  log(`Clean Cursor hooks: ${hooksPath}`);
  if (!dryRun) {
    writeAtomicTextFile(hooksPath, `${JSON.stringify(cfg, null, 2)}\n`);
  }
  return true;
}

export function installVsix({
  dryRun = false,
  root = resolvePackageRoot(),
  homeDir = homedir(),
  log = defaultLog(dryRun),
  timeoutMs = 15000,
  execFileSyncFn = execFileSync,
  resolveAppPathsFn = resolveAppPaths,
} = {}) {
  const vsixPath = join(root, 'dist', 'ai-turn-meter.vsix');
  if (!existsSync(vsixPath)) {
    throw new Error(`Missing ${vsixPath}. Run "npm run package:vsix" first.`);
  }
  const results = [];
  for (const key of ['cursor', 'codebuddy']) {
    const app = resolveAppPathsFn(APP_SPECS[key], { homeDir });
    if (!app.cliPath) {
      log(`Skip ${app.name} (CLI not found in /Applications or ~/Applications)`);
      results.push({ key, name: app.name, status: 'skipped' });
      continue;
    }
    log(`Install VSIX into ${app.name}: ${app.cliPath} --install-extension ${vsixPath} --force`);
    if (!dryRun) {
      try {
        execFileSyncFn(app.cliPath, ['--install-extension', vsixPath, '--force'], {
          stdio: 'inherit',
          timeout: timeoutMs,
        });
        results.push({ key, name: app.name, status: 'installed' });
      } catch (err) {
        const reason =
          err?.code === 'ETIMEDOUT' || err?.killed
            ? `timeout after ${timeoutMs}ms`
            : err?.message || String(err);
        log(`[WARN] Failed to install VSIX into ${app.name} (continuing): ${reason}`);
        results.push({ key, name: app.name, status: 'failed', error: reason });
      }
    } else {
      results.push({ key, name: app.name, status: 'dry_run' });
    }
  }
  return results;
}

export function uninstallVsix({
  dryRun = false,
  homeDir = homedir(),
  log = defaultLog(dryRun),
  timeoutMs = 15000,
} = {}) {
  for (const key of ['cursor', 'codebuddy']) {
    const app = resolveAppPaths(APP_SPECS[key], { homeDir });
    if (!app.cliPath) continue;
    log(`Uninstall VSIX from ${app.name}`);
    if (!dryRun) {
      try {
        execFileSync(app.cliPath, ['--uninstall-extension', VSIX_EXT_ID], {
          stdio: 'inherit',
          timeout: timeoutMs,
        });
      } catch {
        // Ignore if not installed
      }
    }
  }
}

/**
 * Claude config roots ai-turn-meter reads transcripts from. A root that exists
 * on the machine gets the plugin; nothing is created for a Claude that is not
 * installed.
 */
function claudeConfigRoots(homeDir = homedir()) {
  return [
    { key: 'claude-code', name: 'Claude Code', dir: join(homeDir, '.claude') },
    { key: 'claude-magpie', name: 'Claude Magpie', dir: join(homeDir, '.claude-magpie-desktop') },
  ];
}

function claudePluginSourceDir(root) {
  const src = join(root, 'packages', 'claude-plugin');
  return existsSync(join(src, '.claude-plugin', 'plugin.json')) ? src : null;
}

function readClaudePluginMarker(dir) {
  try {
    const marker = JSON.parse(readFileSync(join(dir, CLAUDE_PLUGIN_MARKER), 'utf8'));
    return marker?.managedBy === 'ai-turn-meter' ? marker : null;
  } catch {
    return null;
  }
}

/**
 * What gets deployed: the plugin's own files. `.claude-plugin/types/` and a
 * top-level `tsconfig.json` are written by the engine into a folder it
 * hot-reloads (a developer's checkout, for one); Claude does not need them.
 */
function makeClaudePluginFilter(srcDir) {
  const topTsconfig = resolve(srcDir, 'tsconfig.json');
  return (src) => {
    const normalized = String(src || '').replace(/\\/g, '/');
    const name = basename(normalized);
    if (name === '.DS_Store' || name === 'node_modules' || name === '.gitignore') return false;
    if (/\.test\.tsx?$/.test(name)) return false;
    if (normalized.includes('/.claude-plugin/types')) return false;
    return resolve(src) !== topTsconfig;
  };
}

const CLAUDE_PLUGIN_STAGING_PREFIX = `.${CLAUDE_PLUGIN_NAME}.install-`;
const CLAUDE_PLUGIN_DIRS_ENV = 'CLAUDE_CODE_PLUGIN_DIRS';

function claudePluginDst(configRoot) {
  return join(configRoot, 'plugins', CLAUDE_PLUGIN_NAME);
}

function claudeLegacyPluginDst(configRoot) {
  return join(configRoot, 'skills', CLAUDE_PLUGIN_NAME);
}

function claudeSettingsPath(configRoot) {
  return join(configRoot, 'settings.json');
}

function expandLeadingTilde(value, homeDir) {
  if (typeof value !== 'string') return '';
  if (value === '~') return homeDir;
  if (value.startsWith('~/') || value.startsWith('~\\')) {
    return join(homeDir, value.slice(2));
  }
  return value;
}

function parsePluginDirsEnv(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  return raw
    .split(delimiter)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function isSamePluginDirEntry(entry, targetPath, homeDir) {
  try {
    return resolve(expandLeadingTilde(entry, homeDir)) === resolve(targetPath);
  } catch {
    return entry === targetPath;
  }
}

function readClaudeSettingsJson(settingsPath) {
  if (!existsSync(settingsPath)) {
    return { exists: false, data: {}, valid: true, mode: 0o600 };
  }
  let mode = 0o600;
  try {
    mode = statSync(settingsPath).mode & 0o777;
  } catch {}
  try {
    const parsed = JSON.parse(readFileSync(settingsPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { exists: true, data: null, valid: false, mode };
    }
    return { exists: true, data: parsed, valid: true, mode };
  } catch {
    return { exists: true, data: null, valid: false, mode };
  }
}

function writeClaudeSettingsJsonAtomic(settingsPath, data, mode = 0o600) {
  mkdirSync(dirname(settingsPath), { recursive: true });
  const tmpPath = `${settingsPath}.tmp-${process.pid}-${Date.now()}`;
  try {
    writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { mode });
    chmodSync(tmpPath, mode);
    renameSync(tmpPath, settingsPath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
}

function hasClaudePluginDirInSettings(configRoot, pluginPath, { homeDir = homedir() } = {}) {
  const { exists, data, valid } = readClaudeSettingsJson(claudeSettingsPath(configRoot));
  if (!exists || !valid || !data?.env || typeof data.env !== 'object') return false;
  const dirs = parsePluginDirsEnv(data.env[CLAUDE_PLUGIN_DIRS_ENV]);
  return dirs.some((entry) => isSamePluginDirEntry(entry, pluginPath, homeDir));
}

function registerClaudePluginDirInSettings(
  configRoot,
  pluginPath,
  { homeDir = homedir(), removePaths = [], dryRun = false } = {}
) {
  const settingsPath = claudeSettingsPath(configRoot);
  const { data, valid, mode } = readClaudeSettingsJson(settingsPath);
  if (!valid) {
    throw new Error(`Invalid JSON in ${settingsPath}`);
  }
  const existingEnv = data.env && typeof data.env === 'object' && !Array.isArray(data.env) ? data.env : {};
  const rawDirs = parsePluginDirsEnv(existingEnv[CLAUDE_PLUGIN_DIRS_ENV]);
  const filtered = rawDirs.filter(
    (entry) => !removePaths.some((p) => isSamePluginDirEntry(entry, p, homeDir))
  );
  const alreadyPresent = filtered.some((entry) => isSamePluginDirEntry(entry, pluginPath, homeDir));
  const nextDirs = alreadyPresent ? filtered : [...filtered, pluginPath];
  const nextValue = nextDirs.join(delimiter);
  if (alreadyPresent && rawDirs.length === filtered.length && existingEnv[CLAUDE_PLUGIN_DIRS_ENV] === nextValue) {
    return false;
  }
  if (dryRun) return true;
  const nextData = {
    ...data,
    env: {
      ...existingEnv,
      [CLAUDE_PLUGIN_DIRS_ENV]: nextValue,
    },
  };
  writeClaudeSettingsJsonAtomic(settingsPath, nextData, mode);
  return true;
}

function unregisterClaudePluginDirFromSettings(
  configRoot,
  targetPaths,
  { homeDir = homedir(), dryRun = false } = {}
) {
  const settingsPath = claudeSettingsPath(configRoot);
  const { exists, data, valid, mode } = readClaudeSettingsJson(settingsPath);
  if (!exists || !valid) return false;
  const existingEnv = data.env;
  if (!existingEnv || typeof existingEnv !== 'object' || Array.isArray(existingEnv)) return false;
  const rawDirs = parsePluginDirsEnv(existingEnv[CLAUDE_PLUGIN_DIRS_ENV]);
  if (rawDirs.length === 0) return false;
  const remaining = rawDirs.filter(
    (entry) => !targetPaths.some((p) => isSamePluginDirEntry(entry, p, homeDir))
  );
  if (remaining.length === rawDirs.length) return false;
  if (dryRun) return true;
  const nextEnv = { ...existingEnv };
  if (remaining.length > 0) {
    nextEnv[CLAUDE_PLUGIN_DIRS_ENV] = remaining.join(delimiter);
  } else {
    delete nextEnv[CLAUDE_PLUGIN_DIRS_ENV];
  }
  const nextData = { ...data };
  if (Object.keys(nextEnv).length > 0) {
    nextData.env = nextEnv;
  } else {
    delete nextData.env;
  }
  writeClaudeSettingsJsonAtomic(settingsPath, nextData, mode);
  return true;
}

/** Remove staging folders a killed install left in the config root. */
function removeStaleClaudePluginStaging(configRoot) {
  try {
    for (const name of readdirSync(configRoot)) {
      if (name.startsWith(CLAUDE_PLUGIN_STAGING_PREFIX)) {
        rmSync(join(configRoot, name), { recursive: true, force: true });
      }
    }
  } catch {}
}

/**
 * Deploy the turn-meter plugin into every Claude config root on the machine.
 * Copies the plugin to `<config root>/plugins/turn-meter/` and registers that
 * path in `<config root>/settings.json` (`env.CLAUDE_CODE_PLUGIN_DIRS`), so
 * Claude loads it even when Desktop passes `--managed-settings` with
 * `strictPluginOnlyCustomization` (which skips `skills/` auto-loading).
 * Any legacy ai-turn-meter-managed `skills/turn-meter/` copy is cleaned up to
 * prevent duplicate-name warnings. A folder ai-turn-meter did not write is
 * never overwritten or removed.
 */
export function installClaudePlugin({
  dryRun = false,
  root = resolvePackageRoot(),
  homeDir = homedir(),
  log = defaultLog(dryRun),
} = {}) {
  const src = claudePluginSourceDir(root);
  const version = getPackageMeta(root).version;
  const results = [];
  for (const target of claudeConfigRoots(homeDir)) {
    const dst = claudePluginDst(target.dir);
    const legacyDst = claudeLegacyPluginDst(target.dir);
    const base = { key: target.key, name: target.name, configRoot: target.dir, path: dst };
    if (!src) {
      log(`Skip Claude plugin for ${target.name} (not in this package)`);
      results.push({ ...base, status: 'skipped', reason: 'not in this package' });
      continue;
    }
    if (!existsSync(target.dir)) {
      log(`Skip Claude plugin for ${target.name} (config root not found: ${target.dir})`);
      results.push({ ...base, status: 'skipped', reason: 'Claude not installed' });
      continue;
    }
    if (existsSync(dst) && !readClaudePluginMarker(dst)) {
      log(`[WARN] Skip Claude plugin for ${target.name}: ${dst} exists and was not installed by ai-turn-meter`);
      results.push({ ...base, status: 'foreign' });
      continue;
    }
    const settingsCheck = readClaudeSettingsJson(claudeSettingsPath(target.dir));
    if (!settingsCheck.valid) {
      const reason = `Invalid JSON in ${claudeSettingsPath(target.dir)}`;
      log(`[WARN] Failed to install Claude plugin for ${target.name} (continuing): ${reason}`);
      results.push({ ...base, status: 'failed', error: reason });
      continue;
    }
    log(`Install Claude plugin for ${target.name}: ${dst}`);
    if (dryRun) {
      results.push({ ...base, status: 'dry_run', version });
      continue;
    }
    // Stage outside `plugins/` so the engine never sees a half-copied plugin there.
    const tmp = join(target.dir, `${CLAUDE_PLUGIN_STAGING_PREFIX}${process.pid}-${Date.now()}`);
    try {
      removeStaleClaudePluginStaging(target.dir);
      rmSync(tmp, { recursive: true, force: true });
      cpSync(src, tmp, { recursive: true, filter: makeClaudePluginFilter(src) });
      writeFileSync(
        join(tmp, CLAUDE_PLUGIN_MARKER),
        `${JSON.stringify({ managedBy: 'ai-turn-meter', packageVersion: version }, null, 2)}\n`
      );
      mkdirSync(dirname(dst), { recursive: true });
      rmSync(dst, { recursive: true, force: true });
      renameSync(tmp, dst);
      const legacyManaged = existsSync(legacyDst) && Boolean(readClaudePluginMarker(legacyDst));
      registerClaudePluginDirInSettings(target.dir, dst, {
        homeDir,
        removePaths: legacyManaged ? [legacyDst] : [],
      });
      if (legacyManaged) {
        rmSync(legacyDst, { recursive: true, force: true });
      }
      results.push({ ...base, status: 'installed', version });
    } catch (err) {
      rmSync(tmp, { recursive: true, force: true });
      const reason = err?.message || String(err);
      log(`[WARN] Failed to install Claude plugin for ${target.name} (continuing): ${reason}`);
      results.push({ ...base, status: 'failed', error: reason });
    }
  }
  return results;
}

export function uninstallClaudePlugin({
  dryRun = false,
  homeDir = homedir(),
  log = defaultLog(dryRun),
} = {}) {
  const results = [];
  for (const target of claudeConfigRoots(homeDir)) {
    const dst = claudePluginDst(target.dir);
    const legacyDst = claudeLegacyPluginDst(target.dir);
    const base = { key: target.key, name: target.name, configRoot: target.dir, path: dst };
    const dstExists = existsSync(dst);
    const dstManaged = dstExists && Boolean(readClaudePluginMarker(dst));
    if (dstExists && !dstManaged) {
      log(`Keep ${dst} (not installed by ai-turn-meter)`);
      results.push({ ...base, status: 'foreign' });
      continue;
    }
    const legacyManaged = existsSync(legacyDst) && Boolean(readClaudePluginMarker(legacyDst));
    const pathsToUnregister = legacyManaged ? [dst, legacyDst] : [dst];
    const hasRegisteredEntry = pathsToUnregister.some((p) =>
      hasClaudePluginDirInSettings(target.dir, p, { homeDir })
    );
    if (!dstManaged && !legacyManaged && !hasRegisteredEntry) {
      results.push({ ...base, status: 'absent' });
      continue;
    }
    log(`Remove Claude plugin for ${target.name}: ${dst}`);
    if (dryRun) {
      results.push({ ...base, status: 'dry_run' });
      continue;
    }
    try {
      unregisterClaudePluginDirFromSettings(target.dir, pathsToUnregister, { homeDir });
      if (dstManaged) {
        rmSync(dst, { recursive: true, force: true });
      }
      if (legacyManaged) {
        rmSync(legacyDst, { recursive: true, force: true });
      }
      results.push({ ...base, status: 'removed' });
    } catch (err) {
      const reason = err?.message || String(err);
      log(`[WARN] Failed to remove Claude plugin for ${target.name} (continuing): ${reason}`);
      results.push({ ...base, status: 'failed', error: reason });
    }
  }
  return results;
}

/** Read persisted daemon config to decide whether Claude's inline TPS plugin should be deployed. */
export function isClaudeInlineEnabledInConfig({ homeDir = homedir(), stateDir = null } = {}) {
  const resolvedStateDir =
    stateDir ||
    (homeDir === homedir() && process.env.AI_TURN_METER_STATE_DIR
      ? process.env.AI_TURN_METER_STATE_DIR
      : join(homeDir, '.local', 'share', 'ai-turn-meter'));
  const cfgPath = join(resolvedStateDir, 'config.json');
  if (!existsSync(cfgPath)) return true;
  try {
    const raw = JSON.parse(readFileSync(cfgPath, 'utf8'));
    if (raw?.enabled === false) return false;
    if (raw?.inlineEnabled === false) return false;
    if (raw?.tools?.claude === false) return false;
    if (raw?.inlineTools?.claude === false) return false;
    return true;
  } catch {
    return true;
  }
}

/** Deployed state of the plugin per Claude config root, for doctor. */
export function inspectClaudePlugin({ homeDir = homedir(), root = resolvePackageRoot() } = {}) {
  return claudeConfigRoots(homeDir).map((target) => {
    const path = claudePluginDst(target.dir);
    const filesPresent = existsSync(path);
    const marker = filesPresent ? readClaudePluginMarker(path) : null;
    const foreign = filesPresent && !marker;
    const registered = hasClaudePluginDirInSettings(target.dir, path, { homeDir });
    const managed = Boolean(marker && registered);
    return {
      key: target.key,
      name: target.name,
      configRoot: target.dir,
      path,
      configRootExists: existsSync(target.dir),
      installed: foreign ? true : managed,
      managed,
      registered,
      packageVersion: marker?.packageVersion || null,
      sourceAvailable: Boolean(claudePluginSourceDir(root)),
    };
  });
}

export function removeLegacyApps({
  dryRun = false,
  homeDir = homedir(),
  log = defaultLog(dryRun),
} = {}) {
  if (!dryRun) {
    try {
      execFileSync('pkill', ['-f', 'AITurnMeterBar'], { stdio: 'ignore' });
    } catch {}
  }
  for (const name of LEGACY_APPS) {
    const p = join(homeDir, 'Applications', name);
    if (!existsSync(p)) continue;
    // Never delete a newly installed standalone AI Turn Meter.app in ~/Applications
    if (name === 'AI Turn Meter.app' && !existsSync(join(p, 'Contents', 'MacOS', 'AITurnMeterBar'))) {
      continue;
    }
    log(`Remove legacy app: ${p}`);
    if (!dryRun) rmSync(p, { recursive: true, force: true });
  }
}

function isManagedWickLink(wickDst) {
  try {
    const st = lstatSync(wickDst);
    if (st.isSymbolicLink()) {
      const target = readlinkSync(wickDst);
      return (
        target === 'ai-turn-meter' ||
        target.endsWith('/ai-turn-meter') ||
        target.endsWith('/cli.mjs')
      );
    }
    if (st.isFile() && st.size <= 4096) {
      const content = readFileSync(wickDst, 'utf8');
      return content.includes('AI_TURN_METER_STABLE_ROOT') && content.includes('cli.mjs');
    }
  } catch {}
  return false;
}

function installWickAlias(binDir, { dryRun = false, log = defaultLog(dryRun) } = {}) {
  const wickDst = join(binDir, 'wick');
  let exists = false;
  try {
    lstatSync(wickDst);
    exists = true;
  } catch {}
  if (exists && !isManagedWickLink(wickDst)) {
    log(`Skip CLI alias (existing non-Wick binary): ${wickDst}`);
    return null;
  }
  log(`Link CLI alias: ${wickDst} -> ai-turn-meter`);
  if (!dryRun) {
    mkdirSync(binDir, { recursive: true });
    try {
      unlinkSync(wickDst);
    } catch {}
    symlinkSync('ai-turn-meter', wickDst);
  }
  return wickDst;
}

export function uninstallCliLink({
  dryRun = false,
  homeDir = homedir(),
  log = defaultLog(dryRun),
} = {}) {
  const binDir = join(homeDir, '.local', 'bin');
  const cliDst = join(binDir, 'ai-turn-meter');
  let cliExists = false;
  try {
    lstatSync(cliDst);
    cliExists = true;
  } catch {}
  if (cliExists) {
    log(`Remove ${cliDst}`);
    if (!dryRun) unlinkSync(cliDst);
  }
  const wickDst = join(binDir, 'wick');
  if (isManagedWickLink(wickDst)) {
    log(`Remove ${wickDst}`);
    if (!dryRun) unlinkSync(wickDst);
  }
}

export function installCliLink({
  dryRun = false,
  root = resolvePackageRoot(),
  nodeBin = resolveNodeBin(),
  homeDir = homedir(),
  log = defaultLog(dryRun),
} = {}) {
  if (process.env.AI_TURN_METER_MANAGED_BY === 'homebrew') {
    log('Skip ~/.local/bin symlink (managed by Homebrew)');
    return null;
  }
  const cliSrc = join(root, 'packages', 'daemon', 'bin', 'cli.mjs');
  const binDir = join(homeDir, '.local', 'bin');
  const cliDst = join(binDir, 'ai-turn-meter');
  if (
    (process.env.AI_TURN_METER_STABLE_ROOT && process.env.AI_TURN_METER_NODE_BIN) ||
    root.includes('.app/Contents/Resources/runtime')
  ) {
    log(`Write CLI wrapper: ${cliDst}`);
    if (!dryRun) {
      mkdirSync(dirname(cliDst), { recursive: true });
      rmSync(cliDst, { force: true });
      const sqliteFlag = needsExperimentalSqliteFlag(detectNodeVersion(nodeBin))
        ? ' --experimental-sqlite'
        : '';
      const wrapper = `#!/bin/sh
export AI_TURN_METER_NODE_BIN=${quoteShellArg(nodeBin)}
export AI_TURN_METER_STABLE_ROOT=${quoteShellArg(root)}
exec ${quoteShellArg(nodeBin)}${sqliteFlag} --disable-warning=ExperimentalWarning ${quoteShellArg(cliSrc)} "$@"
`;
      writeFileSync(cliDst, wrapper, { mode: 0o755 });
    }
    installWickAlias(binDir, { dryRun, log });
    return cliDst;
  }

  log(`Link CLI: ${cliDst} -> ${cliSrc}`);
  if (!dryRun) {
    try {
      chmodSync(cliSrc, 0o755);
    } catch {}
    mkdirSync(dirname(cliDst), { recursive: true });
    rmSync(cliDst, { force: true });
    symlinkSync(cliSrc, cliDst);
  }
  installWickAlias(binDir, { dryRun, log });
  return cliDst;
}

function xmlEscape(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function buildLaunchAgentPlist({
  nodeBin = resolveNodeBin(),
  root = resolvePackageRoot(),
  homeDir = homedir(),
  nodeVersion = null,
} = {}) {
  const logDir = join(homeDir, '.local', 'share', 'ai-turn-meter', 'logs');
  const daemonBin = join(root, 'packages', 'daemon', 'bin', 'daemon.mjs');
  const runtimePath = `${dirname(nodeBin)}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`;
  const sqliteArg = needsExperimentalSqliteFlag(nodeVersion || detectNodeVersion(nodeBin))
    ? `\n    <string>--experimental-sqlite</string>`
    : '';
  // node:sqlite is still experimental in every supported runtime and would otherwise spam
  // daemon.err.log twice per (re)start. --disable-warning exists on all Node >= 21.3.
  const suppressWarningsArg = `\n    <string>--disable-warning=ExperimentalWarning</string>`;

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCH_AGENT_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(nodeBin)}</string>${sqliteArg}${suppressWarningsArg}
    <string>${xmlEscape(daemonBin)}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${xmlEscape(runtimePath)}</string>
    <key>NODE_USE_SYSTEM_CA</key>
    <string>1</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${xmlEscape(join(logDir, 'daemon.out.log'))}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(join(logDir, 'daemon.err.log'))}</string>
</dict>
</plist>
`;
}

function syncSleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(1, ms));
}

function findDaemonPidsOnPort(port = DEFAULT_DAEMON_PORT) {
  try {
    const res = spawnSync('/usr/sbin/lsof', ['-nP', '-t', `-iTCP:${port}`, '-sTCP:LISTEN'], {
      encoding: 'utf8',
    });
    if (res.status !== 0 || !res.stdout) return [];
    const pids = [];
    for (const raw of res.stdout.split(/\r?\n/)) {
      const pid = Number(raw.trim());
      if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) continue;
      try {
        const cmdOut = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'command='], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        });
        if (cmdOut.includes('daemon.mjs') || cmdOut.includes('ai-turn-meter')) {
          pids.push(pid);
        }
      } catch {}
    }
    return pids;
  } catch {
    return [];
  }
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function stopExistingDaemonBeforeBootstrap(port = DEFAULT_DAEMON_PORT, log = () => {}) {
  const deadline = Date.now() + 2500;
  let pids = findDaemonPidsOnPort(port);
  while (pids.length > 0 && Date.now() < deadline) {
    syncSleepMs(120);
    pids = findDaemonPidsOnPort(port);
  }
  if (pids.length === 0) return;

  for (const pid of pids) {
    log(`Stop stale daemon pid ${pid} on port ${port}`);
    try {
      process.kill(pid, 'SIGTERM');
    } catch {}
  }
  const termDeadline = Date.now() + 1500;
  while (Date.now() < termDeadline) {
    if (findDaemonPidsOnPort(port).length === 0 && !pids.some(isPidAlive)) return;
    syncSleepMs(100);
  }
  for (const pid of findDaemonPidsOnPort(port)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {}
  }
  syncSleepMs(150);
}

export function installLaunchAgent({
  dryRun = false,
  nodeBin = resolveNodeBin(),
  root = resolvePackageRoot(),
  homeDir = homedir(),
  log = defaultLog(dryRun),
} = {}) {
  const plistPath = join(homeDir, 'Library', 'LaunchAgents', `${LAUNCH_AGENT_LABEL}.plist`);
  const logDir = join(homeDir, '.local', 'share', 'ai-turn-meter', 'logs');
  const plist = buildLaunchAgentPlist({ nodeBin, root, homeDir });

  log(`Install LaunchAgent: ${plistPath}`);
  if (!dryRun) {
    mkdirSync(dirname(plistPath), { recursive: true });
    mkdirSync(logDir, { recursive: true });
    writeFileSync(plistPath, plist);
    const uid = process.getuid();
    try {
      execFileSync('launchctl', ['bootout', `gui/${uid}`, plistPath], { stdio: 'ignore' });
    } catch {}
    stopExistingDaemonBeforeBootstrap(DEFAULT_DAEMON_PORT, log);
    execFileSync('launchctl', ['bootstrap', `gui/${uid}`, plistPath], { stdio: 'inherit' });
  }
  return plistPath;
}

export function uninstallLaunchAgent({
  dryRun = false,
  homeDir = homedir(),
  log = defaultLog(dryRun),
} = {}) {
  const plistPath = join(homeDir, 'Library', 'LaunchAgents', `${LAUNCH_AGENT_LABEL}.plist`);
  if (!existsSync(plistPath)) return false;
  log(`Remove LaunchAgent: ${plistPath}`);
  if (!dryRun) {
    try {
      execFileSync('launchctl', ['bootout', `gui/${process.getuid()}`, plistPath], { stdio: 'ignore' });
    } catch {}
    rmSync(plistPath, { force: true });
  }
  return true;
}

export function resolveInstalledAppExe(homeDir = homedir()) {
  const candidates = [
    '/Applications/Wick.app/Contents/MacOS/AITurnMeter',
    join(homeDir, 'Applications', 'Wick.app', 'Contents', 'MacOS', 'AITurnMeter'),
    '/Applications/AI Turn Meter.app/Contents/MacOS/AITurnMeter',
    join(homeDir, 'Applications', 'AI Turn Meter.app', 'Contents', 'MacOS', 'AITurnMeter'),
  ];
  return candidates.find((p) => existsSync(p)) || candidates[0];
}

export function buildAppLaunchAgentPlist({ appExe = resolveInstalledAppExe() } = {}) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${APP_LAUNCH_AGENT_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(appExe)}</string>
    <string>--background</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <false/>
</dict>
</plist>
`;
}

export function isAppAutostartEnabled({ homeDir = homedir() } = {}) {
  const plistPath = join(homeDir, 'Library', 'LaunchAgents', `${APP_LAUNCH_AGENT_LABEL}.plist`);
  return existsSync(plistPath);
}

export function setAppAutostart(
  enabled,
  { appExe = resolveInstalledAppExe(), homeDir = homedir(), dryRun = false, log = defaultLog(dryRun) } = {}
) {
  const plistPath = join(homeDir, 'Library', 'LaunchAgents', `${APP_LAUNCH_AGENT_LABEL}.plist`);
  if (!enabled) {
    if (!existsSync(plistPath)) return { enabled: false, plistPath };
    log(`Disable app autostart: ${plistPath}`);
    if (!dryRun) {
      const uid = process.getuid();
      // Disable rather than bootout so disabling autostart never SIGTERMs the currently running app session.
      try {
        execFileSync('launchctl', ['disable', `gui/${uid}/${APP_LAUNCH_AGENT_LABEL}`], { stdio: 'ignore' });
      } catch {}
      rmSync(plistPath, { force: true });
    }
    return { enabled: false, plistPath };
  }

  if (!existsSync(appExe)) {
    throw new Error(`未找到应用可执行文件：${appExe}`);
  }
  const plist = buildAppLaunchAgentPlist({ appExe });
  log(`Enable app autostart: ${plistPath}`);
  if (!dryRun) {
    mkdirSync(dirname(plistPath), { recursive: true });
    writeFileSync(plistPath, plist);
    const uid = process.getuid();
    // Mark enabled for next login without bootstrapping RunAtLoad=true right away (avoids spawning a duplicate instance).
    try {
      execFileSync('launchctl', ['enable', `gui/${uid}/${APP_LAUNCH_AGENT_LABEL}`], { stdio: 'ignore' });
    } catch {}
  }
  return { enabled: true, plistPath, appExe };
}

function validateSshHost(host) {
  const cleanHost = String(host || '').trim();
  if (!cleanHost || /\s/.test(cleanHost) || cleanHost.startsWith('-') || /[*?#'"`;&|$\\]/.test(cleanHost)) {
    throw new Error(`无效的 SSH Host: "${host || ''}"`);
  }
  return cleanHost;
}

// Remote Cursor hooks fire-and-forget over the forwarded loopback port; whenever the
// SSH session drops, every event in the gap is lost. The spooling hook stores failed
// payloads as newline-delimited JSON and flushes oldest-first (bounded per invocation)
// once the daemon is reachable again. The spool is size-capped so a permanently
// unreachable daemon cannot grow it without bound.
export function buildSpoolingHookCommand(port, { token = null } = {}) {
  const safePort = validateSshPort(port);
  const auth = typeof token === 'string' && /^[0-9a-f]+$/i.test(token.trim())
    ? ` -H "X-ATM-Token: ${token.trim()}"`
    : '';
  const url = `http://127.0.0.1:${safePort}/v1/ingest/cursor-hook`;
  const send = `printf %s "$l"|curl -fsS -m 1 -X POST -H "Content-Type: application/json"${auth} --data-binary @- "${url}" >/dev/null 2>&1`;
  const sendCur = send.replace(/\$l/g, '$p');
  return (
    `sh -c 'p=$(cat);D="$HOME/.aitm-spool";S="$D/spool.ndjson";mkdir -p "$D" 2>/dev/null;` +
    // A non-empty spool means earlier events are still pending: queue behind them so
    // event ordering survives outages, then flush oldest-first in one pass.
    `if [ -s "$S" ]; then printf "%s\\n" "$p">>"$S";` +
    `T="$S.t";: >"$T";n=0;f=0;` +
    `while IFS= read -r l;do if [ $f = 0 ]&&[ $n -lt 12 ]&&${send}; then n=$((n+1)); else printf "%s\\n" "$l">>"$T";f=1;fi;done<"$S";mv "$T" "$S";` +
    ` elif ${sendCur}; then :;` +
    ` else printf "%s\\n" "$p">>"$S";fi;` +
    `[ -f "$S" ]&&[ "$(wc -c <"$S" 2>/dev/null||echo 0)" -gt 262144 ]&&tail -c 131072 "$S">"$S.t"&&mv "$S.t" "$S"'`
  );
}

function validateSshPort(port) {
  const n = Number(port);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new Error(`无效的端口号: "${port}"`);
  }
  return n;
}

export function buildRemoteHooksConfig(port = DEFAULT_DAEMON_PORT, { token = null } = {}) {
  const safePort = validateSshPort(port);
  const command = buildSpoolingHookCommand(safePort, { token });
  return {
    version: 1,
    hooks: Object.fromEntries(
      CURSOR_EVENTS.map((ev) => [
        ev,
        [
          {
            command,
          },
        ],
      ])
    ),
  };
}

export function applyLocalSshConfig(
  host,
  { port = DEFAULT_DAEMON_PORT, homeDir = homedir(), dryRun = false } = {}
) {
  const cleanHost = validateSshHost(host);
  const safePort = validateSshPort(port);

  const sshDir = join(homeDir, '.ssh');
  const sshConfigPath = join(sshDir, 'config');
  const existing = existsSync(sshConfigPath) ? readFileSync(sshConfigPath, 'utf8') : '';
  const lines = existing ? existing.split(/\r?\n/) : [];

  let hostLineIdx = -1;
  let blockEndIdx = lines.length;
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const hostMatch = trimmed.match(/^Host\s+(.+)$/i);
    if (hostMatch) {
      if (hostLineIdx !== -1) {
        blockEndIdx = i;
        break;
      }
      const patterns = hostMatch[1].trim().split(/\s+/);
      if (patterns.length === 1 && patterns[0] === cleanHost) {
        hostLineIdx = i;
      }
    } else if (hostLineIdx !== -1 && /^Match\s+/i.test(trimmed)) {
      blockEndIdx = i;
      break;
    }
  }

  const forwardLine = `  RemoteForward ${safePort} 127.0.0.1:${safePort}`;
  const exitOptLine = '  ExitOnForwardFailure no';

  if (hostLineIdx !== -1) {
    const blockLines = lines.slice(hostLineIdx + 1, blockEndIdx);
    const hasForward = blockLines.some((l) => {
      const t = l.trim();
      if (!t || t.startsWith('#')) return false;
      return new RegExp(`^RemoteForward\\s+${safePort}\\s+`, 'i').test(t);
    });
    if (hasForward) {
      return { changed: false, status: 'already_configured', path: sshConfigPath, host: cleanHost };
    }
    const hasExitOpt = blockLines.some((l) => /^\s*ExitOnForwardFailure\b/i.test(l) && !l.trim().startsWith('#'));
    const toInsert = hasExitOpt ? [forwardLine] : [forwardLine, exitOptLine];
    lines.splice(hostLineIdx + 1, 0, ...toInsert);
  } else {
    if (lines.length > 0 && lines[lines.length - 1].trim() !== '') {
      lines.push('');
    }
    lines.push(`Host ${cleanHost}`, forwardLine, exitOptLine);
  }

  const nextContent = `${lines.join('\n').replace(/\n+$/, '')}\n`;
  if (!dryRun) {
    mkdirSync(sshDir, { recursive: true, mode: 0o700 });
    if (existsSync(sshConfigPath)) {
      copyFileSync(sshConfigPath, `${sshConfigPath}.bak-ai-turn-meter`);
    }
    writeAtomicTextFile(sshConfigPath, nextContent, 0o600);
  }

  return {
    changed: true,
    status: hostLineIdx !== -1 ? 'updated_host_block' : 'appended_host_block',
    path: sshConfigPath,
    host: cleanHost,
  };
}

export function buildRemoteHookInstallCommand(port = DEFAULT_DAEMON_PORT, { token = null } = {}) {
  const safePort = validateSshPort(port);
  // The spooling one-liner mixes shell quote styles; base64 spares a escaping layer.
  const hookCmd = buildSpoolingHookCommand(safePort, { token });
  const cmdB64 = Buffer.from(hookCmd, 'utf8').toString('base64');
  const py = [
    'import json,os,base64',
    'p=os.path.expanduser("~/.cursor/hooks.json")',
    'os.makedirs(os.path.dirname(p),exist_ok=True)',
    'd=json.load(open(p)) if os.path.exists(p) else {}',
    'if not isinstance(d.get("version"),int): d["version"]=1',
    'h=d.setdefault("hooks",{})',
    `cmd=base64.b64decode("${cmdB64}").decode()`,
    `evs=${JSON.stringify(CURSOR_EVENTS)}`,
    'for e in evs:',
    ' arr=h.get(e) if isinstance(h.get(e),list) else []',
    ' arr=[x for x in arr if "cursor-hook" not in str((x or {}).get("command","")) and "aitm-spool" not in str((x or {}).get("command",""))]',
    ' arr.append({"command":cmd})',
    ' h[e]=arr',
    'open(p,"w").write(json.dumps(d,indent=2)+"\\n")',
    'print("OK",p)',
  ].join('\n');
  const b64 = Buffer.from(py, 'utf8').toString('base64');
  return `echo ${b64} | (base64 -d 2>/dev/null || base64 -D) | python3 -`;
}

export function buildRemoteSshOneLiner(host, { port = DEFAULT_DAEMON_PORT, token = null } = {}) {
  const trimmed = String(host || '').trim();
  const cleanHost = !trimmed || trimmed === '<remote-host>' ? '<remote-host>' : validateSshHost(trimmed);
  const remoteCmd = buildRemoteHookInstallCommand(port, { token });
  return `ssh ${quoteShellArg(cleanHost)} '${remoteCmd}'`;
}

export function buildRemoteToolSetup({
  host = '<remote-host>',
  tool = 'all',
  port = DEFAULT_DAEMON_PORT,
  token = null,
} = {}) {
  const safePort = validateSshPort(port);
  const trimmed = String(host || '').trim();
  const cleanHost = !trimmed || trimmed === '<remote-host>' ? '<remote-host>' : validateSshHost(trimmed);
  const cleanToken = typeof token === 'string' && token.trim() ? token.trim() : '<ingest-token>';
  const normalizedTool = ['cursor', 'claude', 'codex', 'all'].includes(String(tool || '').toLowerCase())
    ? String(tool).toLowerCase()
    : 'all';

  const sshBlock = [
    `Host ${cleanHost}`,
    `  RemoteForward ${safePort} 127.0.0.1:${safePort}`,
    `  ExitOnForwardFailure no`,
  ].join('\n');

  const cursorOneLiner = buildRemoteSshOneLiner(cleanHost, { port: safePort, token: cleanToken });

  const claudeHookScript = [
    `node -e 'const fs=require("fs");let b="";process.stdin.on("data",c=>b+=c);process.stdin.on("end",async()=>{try{const p=JSON.parse(b);const tp=p.transcript_path;if(!tp||!fs.existsSync(tp))return;const lines=fs.readFileSync(tp,"utf8").trim().split(/\\n+/);let last=null;for(let i=lines.length-1;i>=0;i--){try{const o=JSON.parse(lines[i]);if(o?.message?.usage||o?.type==="assistant"){last=o;break}}catch{}}if(!last?.message?.usage)return;const u=last.message.usage;const turn={turnUid:"claude:"+(p.session_id||"remote")+":"+(last.uuid||Date.now()),tool:"claude",host:"remote-ssh",sessionId:p.session_id||"remote",turnId:last.uuid||String(Date.now()),model:last.message.model||"unknown",workspacePath:p.cwd||null,completedAtMs:Date.now(),callCount:1,uncachedInputTokens:u.input_tokens||0,cacheReadTokens:u.cache_read_input_tokens||0,cacheWriteTokens:u.cache_creation_input_tokens||0,outputTokens:u.output_tokens||0};await fetch("http://127.0.0.1:${safePort}/v1/ingest",{method:"POST",headers:{"Content-Type":"application/json","X-ATM-Token":"${cleanToken}"},body:JSON.stringify(turn)});}catch{}})'`,
  ].join('');
  const claudeSnippet = JSON.stringify(
    {
      hooks: {
        Stop: [{ hooks: [{ type: 'command', command: claudeHookScript }] }],
      },
    },
    null,
    2
  );

  const codexSyncCmd = `node -e 'const fs=require("fs"),path=require("path"),os=require("os");const dir=path.join(os.homedir(),".codex","sessions");if(!fs.existsSync(dir))process.exit(0);const walk=(d)=>fs.readdirSync(d,{withFileTypes:true}).flatMap(e=>e.isDirectory()?walk(path.join(d,e.name)):e.name.endsWith(".jsonl")?[path.join(d,e.name)]:[]);const files=walk(dir).sort((a,b)=>fs.statSync(b).mtimeMs-fs.statSync(a).mtimeMs).slice(0,3);const turns=[];for(const f of files){const lines=fs.readFileSync(f,"utf8").split(/\\n+/);for(const l of lines){try{const o=JSON.parse(l);if(o?.type==="event_msg"&&o?.payload?.type==="token_count"&&o?.payload?.info?.last_token_usage){const u=o.payload.info.last_token_usage;turns.push({turnUid:"codex:remote:"+path.basename(f)+":"+(o.timestamp||turns.length),tool:"codex",host:"remote-ssh",sessionId:path.basename(f,".jsonl"),turnId:String(o.timestamp||turns.length),model:o.payload?.info?.model||"gpt-5",completedAtMs:Date.parse(o.timestamp)||Date.now(),callCount:1,totalInputTokens:u.input_tokens||0,cacheReadTokens:u.cached_input_tokens||0,outputTokens:u.output_tokens||0});}}catch{}}}if(turns.length)fetch("http://127.0.0.1:${safePort}/v1/ingest",{method:"POST",headers:{"Content-Type":"application/json","X-ATM-Token":"${cleanToken}"},body:JSON.stringify({turns:turns.slice(-20)})});'`;

  return {
    host: cleanHost,
    port: safePort,
    tool: normalizedTool,
    sshConfigBlock: sshBlock,
    cursor: {
      oneLiner: cursorOneLiner,
    },
    claude: {
      settingsPath: '~/.claude/settings.json',
      hooksSnippet: claudeSnippet,
    },
    codex: {
      syncCommand: codexSyncCmd,
    },
  };
}

export function inspectClaudeStatusline({ homeDir = homedir() } = {}) {
  const settingsPath = join(homeDir, '.claude', 'settings.json');
  if (!existsSync(settingsPath)) {
    return { exists: false, installed: false, managed: false, command: null, settingsPath };
  }
  try {
    const raw = JSON.parse(readFileSync(settingsPath, 'utf8'));
    const sl = raw?.statusLine;
    const command = typeof sl?.command === 'string' ? sl.command : null;
    const managed = Boolean(
      sl &&
        (sl._managedBy === 'ai-turn-meter' ||
          (typeof command === 'string' && command.includes('ai-turn-meter') && command.includes('statusline')))
    );
    return {
      exists: true,
      installed: Boolean(sl && command),
      managed,
      command,
      settingsPath,
    };
  } catch {
    return { exists: true, installed: false, managed: false, command: null, settingsPath };
  }
}

export function installClaudeStatusline({
  homeDir = homedir(),
  cliCommand = null,
  format = null,
  force = false,
  root = resolvePackageRoot(),
  nodeBin = resolveNodeBin(),
} = {}) {
  const claudeDir = join(homeDir, '.claude');
  const settingsPath = join(claudeDir, 'settings.json');
  mkdirSync(claudeDir, { recursive: true });
  let cfg = {};
  if (existsSync(settingsPath)) {
    try {
      const parsed = JSON.parse(readFileSync(settingsPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) cfg = parsed;
    } catch {
      throw new Error(`无法解析 ${settingsPath}，请先检查 JSON 格式`);
    }
  }
  const existing = cfg.statusLine;
  const isOurs =
    existing &&
    (existing._managedBy === 'ai-turn-meter' ||
      (typeof existing.command === 'string' &&
        existing.command.includes('ai-turn-meter') &&
        existing.command.includes('statusline')));
  if (existing && !isOurs && !force) {
    throw new Error('~/.claude/settings.json 已有其他 statusLine 配置（如需覆盖请开启强制替换或传 --force）');
  }
  const baseCmd =
    typeof cliCommand === 'string' && cliCommand.trim()
      ? cliCommand.trim()
      : `${quoteShellArg(nodeBin)} ${quoteShellArg(join(root, 'packages', 'daemon', 'bin', 'cli.mjs'))} statusline`;
  const fullCmd =
    typeof format === 'string' && format.trim()
      ? `${baseCmd} --format=${quoteShellArg(format.trim())}`
      : baseCmd;
  cfg.statusLine = {
    type: 'command',
    command: fullCmd,
    _managedBy: 'ai-turn-meter',
  };
  writeAtomicTextFile(settingsPath, `${JSON.stringify(cfg, null, 2)}\n`, 0o600);
  return inspectClaudeStatusline({ homeDir });
}

export function uninstallClaudeStatusline({ homeDir = homedir() } = {}) {
  const settingsPath = join(homeDir, '.claude', 'settings.json');
  if (!existsSync(settingsPath)) {
    return { removed: false, ...inspectClaudeStatusline({ homeDir }) };
  }
  let cfg = null;
  try {
    cfg = JSON.parse(readFileSync(settingsPath, 'utf8'));
  } catch {
    return { removed: false, ...inspectClaudeStatusline({ homeDir }) };
  }
  const existing = cfg?.statusLine;
  const isOurs =
    existing &&
    (existing._managedBy === 'ai-turn-meter' ||
      (typeof existing.command === 'string' &&
        existing.command.includes('ai-turn-meter') &&
        existing.command.includes('statusline')));
  if (!isOurs) {
    return { removed: false, ...inspectClaudeStatusline({ homeDir }) };
  }
  delete cfg.statusLine;
  writeAtomicTextFile(settingsPath, `${JSON.stringify(cfg, null, 2)}\n`, 0o600);
  return { removed: true, ...inspectClaudeStatusline({ homeDir }) };
}

export function applyRemoteCursorHooks(host, { port = DEFAULT_DAEMON_PORT, token = null } = {}) {
  const cleanHost = validateSshHost(host);
  const remoteCmd = buildRemoteHookInstallCommand(port, { token });
  const out = execFileSync(
    '/usr/bin/ssh',
    ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', cleanHost, remoteCmd],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15000 }
  );
  return { ok: true, host: cleanHost, output: out.trim() };
}

export async function installAll({
  dryRun = false,
  skipCliLink = false,
  skipLaunchAgent = false,
  homeDir = homedir(),
  root = resolvePackageRoot(),
  nodeBin = resolveNodeBin(),
  log = defaultLog(dryRun),
  vsixTimeoutMs = 15000,
  resolveAppPathsFn = resolveAppPaths,
} = {}) {
  const rt = await checkNodeRuntime();
  if (!rt.ok) {
    throw new Error(
      `需要 Node.js >= 22.5（含 node:sqlite），当前版本为 ${rt.version}${rt.error ? `: ${rt.error}` : ''}`
    );
  }
  patchCursorHooks({ dryRun, homeDir, hookCmd: buildHookCommand({ nodeBin, root }), log });
  if (isClaudeInlineEnabledInConfig({ homeDir })) {
    installClaudePlugin({ dryRun, root, homeDir, log });
  } else {
    log('Skip Claude plugin install (disabled in config)');
    uninstallClaudePlugin({ dryRun, homeDir, log });
  }
  installVsix({ dryRun, root, homeDir, log, timeoutMs: vsixTimeoutMs, resolveAppPathsFn });
  removeLegacyApps({ dryRun, homeDir, log });
  if (!skipCliLink) installCliLink({ dryRun, root, nodeBin, homeDir, log });
  if (!skipLaunchAgent) installLaunchAgent({ dryRun, nodeBin, root, homeDir, log });
  log('Install complete.');
}

export function uninstallAll({ dryRun = false, homeDir = homedir(), log = defaultLog(dryRun) } = {}) {
  cleanCursorHooks({ dryRun, homeDir, log });
  uninstallClaudePlugin({ dryRun, homeDir, log });
  uninstallLaunchAgent({ dryRun, homeDir, log });
  setAppAutostart(false, { dryRun, homeDir, log });
  uninstallVsix({ dryRun, homeDir, log });
  uninstallCliLink({ dryRun, homeDir, log });
  removeLegacyApps({ dryRun, homeDir, log });
  log('Uninstall complete.');
}

/**
 * Inspect local environment readiness (Node, Daemon, LaunchAgent, Cursor hooks, 4 apps + VSIX + CDP).
 */
export async function runDoctor({
  port = DEFAULT_DAEMON_PORT,
  homeDir = homedir(),
  root = resolvePackageRoot(),
} = {}) {
  const meta = getPackageMeta(root);
  const cliVersion = meta.version;
  const node = await checkNodeRuntime();
  let daemon = { ok: false, port };
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1200) });
    if (res.ok) daemon = { ...(await res.json()), port };
  } catch {}

  const plistPath = join(homeDir, 'Library', 'LaunchAgents', `${LAUNCH_AGENT_LABEL}.plist`);
  const plistExists = existsSync(plistPath);
  let launchAgentLoaded = false;
  let programDaemonPath = null;
  if (plistExists) {
    try {
      const plistRaw = readFileSync(plistPath, 'utf8');
      const m = plistRaw.match(/<string>([^<]*daemon\.mjs)<\/string>/);
      if (m && m[1]) programDaemonPath = m[1];
    } catch {}
    try {
      execFileSync('launchctl', ['print', `gui/${process.getuid()}/${LAUNCH_AGENT_LABEL}`], {
        stdio: 'ignore',
      });
      launchAgentLoaded = true;
    } catch {}
  }
  const expectedDaemonPath = join(meta.root, 'packages', 'daemon', 'bin', 'daemon.mjs');

  const hooksPath = join(homeDir, '.cursor', 'hooks.json');
  const hooksReport = { path: hooksPath, exists: existsSync(hooksPath), validVersion: false, configured: false };
  if (hooksReport.exists) {
    try {
      const cfg = JSON.parse(readFileSync(hooksPath, 'utf8'));
      hooksReport.validVersion = typeof cfg.version === 'number';
      hooksReport.configured = CURSOR_EVENTS.every(
        (ev) =>
          Array.isArray(cfg.hooks?.[ev]) &&
          cfg.hooks[ev].some((x) => typeof x?.command === 'string' && x.command.includes('cursor-hook.mjs'))
      );
    } catch {
      hooksReport.parseError = true;
    }
  }

  const appStatus = await inspectAppsStatusAsync({ homeDir });
  const apps = {};
  for (const [key] of Object.entries(APP_SPECS)) {
    const info = appStatus[key];
    const vsixVersion =
      info.installed && (key === 'cursor' || key === 'codebuddy')
        ? readInstalledVsixVersion(key, { homeDir })
        : null;
    const appVsixMismatch = Boolean(
      info.installed &&
        (key === 'cursor' || key === 'codebuddy') &&
        vsixVersion &&
        vsixVersion !== cliVersion
    );
    apps[key] = {
      name: info.name,
      appPath: info.appPath,
      installed: info.installed,
      cdpPort: info.cdpPort,
      vsixVersion,
      ...(key === 'cursor' || key === 'codebuddy' ? { vsixVersionMismatch: appVsixMismatch } : {}),
    };
  }

  const daemonVersionMismatch = Boolean(daemon.ok && daemon.version !== cliVersion);
  const vsixVersionMismatch = Object.values(apps).some((app) => Boolean(app.vsixVersionMismatch));

  return {
    cliVersion,
    daemonVersionMismatch,
    vsixVersionMismatch,
    node,
    packageRoot: meta.root,
    updateFeedUrl: meta.updateFeedUrl,
    daemon,
    launchAgent: {
      plistPath,
      plistExists,
      launchAgentLoaded,
      programDaemonPath,
      pointsToCurrentRoot: programDaemonPath === expectedDaemonPath,
      managedByApp: Boolean(programDaemonPath?.includes('.app/Contents/Resources/runtime/')),
    },
    cursorHooks: hooksReport,
    claudePluginEnabled: isClaudeInlineEnabledInConfig({ homeDir }),
    claudePlugin: inspectClaudePlugin({ homeDir, root }),
    apps,
  };
}
