import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { APP_SPECS, resolveAppPaths } from './apps.mjs';

const clients = new Set(['antigravity', 'cursor', 'devin']);

function plistValue(path, key) {
  return execFileSync('/usr/bin/plutil', ['-extract', key, 'raw', '-o', '-', path], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

// Launch Services resolves the current installation even after the meter is moved or updated.
function launcherSource(tool) {
  return `use framework "AppKit"
use scripting additions
on run
  try
    set workspace to current application's NSWorkspace's sharedWorkspace()
    set meter to workspace's URLForApplicationWithBundleIdentifier:"com.local.ai-turn-meter.app"
    if meter is missing value then error "请先将 AI Turn Meter 安装到应用程序。"
    set runtimePath to (meter's |path|() as text) & "/Contents/Resources/runtime/"
    do shell script (quoted form of (runtimePath & "node")) & " " & (quoted form of (runtimePath & "packages/daemon/bin/cli.mjs")) & " open ${tool} --no-restart --respect-settings"
  on error detail
    display alert "AI Turn Meter" message detail as warning
  end try
end run`;
}

export function createDockLauncher(tool, { directory = join(homedir(), 'Applications', 'AI Turn Meter'), resolveClient = resolveAppPaths } = {}) {
  if (!clients.has(tool)) throw new Error('请选择 Antigravity、Cursor 或 Devin。');
  const client = resolveClient(APP_SPECS[tool]);
  if (!client.appPath) throw new Error(`请先安装 ${client.name}。`);
  const name = `${client.name}（胶囊）.app`;
  const destination = join(directory, name);
  const bundleId = `com.local.ai-turn-meter.launch.${tool}`;
  const ownedLauncherExists = () => {
    if (!existsSync(destination)) return false;
    try {
      if (plistValue(join(destination, 'Contents/Info.plist'), 'CFBundleIdentifier') === bundleId &&
          existsSync(join(destination, 'Contents/MacOS/applet'))) return true;
    } catch {}
    throw new Error(`已有同名文件，请先在 Finder 检查：${destination}`);
  };
  if (ownedLauncherExists()) return destination;
  mkdirSync(directory, { recursive: true });
  const stage = mkdtempSync(join(directory, '.launcher-'));
  try {
    const app = join(stage, name);
    execFileSync('/usr/bin/osacompile', ['-o', app, '-e', launcherSource(tool)], { timeout: 20000 });
    const plist = join(app, 'Contents/Info.plist');
    execFileSync('/usr/bin/plutil', ['-replace', 'CFBundleIdentifier', '-string', bundleId, plist]);
    execFileSync('/usr/bin/plutil', ['-replace', 'LSUIElement', '-bool', 'YES', plist]);
    let icon;
    try { icon = plistValue(join(client.appPath, 'Contents/Info.plist'), 'CFBundleIconFile'); } catch {}
    if (icon && basename(icon) === icon) {
      const source = join(client.appPath, 'Contents/Resources', icon.endsWith('.icns') ? icon : icon + '.icns');
      if (existsSync(source)) copyFileSync(source, join(app, 'Contents/Resources/applet.icns'));
    }
    execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', app], { stdio: 'pipe' });
    try {
      renameSync(app, destination);
    } catch (err) {
      if (!ownedLauncherExists()) throw err;
    }
    return destination;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}
