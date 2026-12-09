#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = process.cwd();
const requireClean = process.argv.includes('--require-clean');
const errors = [];
const warnings = [];

function git(args, { allowFailure = false } = {}) {
  try {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch (err) {
    if (allowFailure) return null;
    throw err;
  }
}

function readJson(path) {
  return JSON.parse(readFileSync(join(root, path), 'utf8'));
}

const rootPkg = readJson('package.json');
const vsixPkg = readJson('packages/vscode-extension/package.json');
if (rootPkg.version !== vsixPkg.version) {
  errors.push(`version mismatch: root=${rootPkg.version} extension=${vsixPkg.version}`);
}

for (const file of [
  'packages/daemon/src/adapters/cursor-hook-state.mjs',
  'packages/daemon/src/adapters/devin.mjs',
  'packages/daemon/src/vendor/lmfpd-sdk.mjs',
  'packages/daemon/src/vendor/lmfpd-sdk.LICENSE.txt',
  'packages/daemon/src/pricing-data.mjs',
  'packages/daemon/src/external-provider-worker.mjs',
  'packages/daemon/src/quota-format.mjs',
]) {
  if (!existsSync(join(root, file))) {
    errors.push(`missing required runtime file: ${file}`);
  } else if (!git(['ls-files', '--error-unmatch', file], { allowFailure: true })) {
    errors.push(`required runtime file is not tracked by git: ${file}`);
  }
}

if (existsSync(join(root, 'file:'))) {
  errors.push('unexpected root path "file:" exists; remove the accidental file:// path artifact before release');
}

if (!existsSync(join(root, 'dist', 'ai-turn-meter.vsix'))) {
  errors.push('dist/ai-turn-meter.vsix is missing; run npm run package:vsix');
}

const status = git(['status', '--porcelain'], { allowFailure: true }) || '';
if (requireClean && status) {
  errors.push('git worktree is not clean (--require-clean)');
} else if (!requireClean && status) {
  warnings.push('git worktree is dirty; use --require-clean for release tagging');
}

const exactTag = git(['describe', '--tags', '--exact-match', 'HEAD'], { allowFailure: true });
if (exactTag) {
  const expected = `v${rootPkg.version}`;
  if (exactTag !== expected) errors.push(`tag/version mismatch: tag=${exactTag} package=${expected}`);
}

for (const msg of warnings) console.warn(`[release-preflight] warning: ${msg}`);
if (errors.length) {
  for (const msg of errors) console.error(`[release-preflight] error: ${msg}`);
  process.exit(1);
}
console.log(`[release-preflight] ok (version ${rootPkg.version})`);
