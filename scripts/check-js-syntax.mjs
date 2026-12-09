#!/usr/bin/env node
import { readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { spawnSync } from 'node:child_process';

const roots = ['packages/daemon', 'packages/vscode-extension', 'scripts', 'tests'];
const skipDirs = new Set(['node_modules', '.build', 'dist']);
const files = [];

function walk(dir) {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (ent.isDirectory()) {
      if (!skipDirs.has(ent.name)) walk(join(dir, ent.name));
      continue;
    }
    if (/\.(?:mjs|js)$/.test(ent.name)) files.push(join(dir, ent.name));
  }
}
for (const root of roots) walk(root);

const failures = [];
for (const file of files) {
  const res = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  if (res.status !== 0) failures.push({ file, output: `${res.stderr || ''}${res.stdout || ''}`.trim() });
}
if (failures.length) {
  for (const f of failures) console.error(`\n${relative(process.cwd(), f.file)}\n${f.output}`);
  console.error(`[check:static] ${failures.length}/${files.length} JavaScript files failed syntax check`);
  process.exit(1);
}
console.log(`[check:static] ok (${files.length} JavaScript files)`);
