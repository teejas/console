import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { accessSync, constants, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import type { TestContext } from 'node:test';

const root = fileURLToPath(new URL('../', import.meta.url));
function fixture(t: TestContext) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'console-git-hooks-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of ['.githooks', 'scripts', 'bin']) mkdirSync(path.join(dir, name));
  for (const file of ['Makefile', '.githooks/pre-commit', '.githooks/pre-push', 'scripts/check-staged.ts']) {
    copyFileSync(path.join(root, file), path.join(dir, file));
  }
  const env = { ...process.env, PATH: `${dir}/bin:${process.env.PATH}`, HOOK_FIXTURE: dir };
  const git = (args: string[]) => execFileSync('git', args, { cwd: dir, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git(['init', '-q']);
  const stub = (name: string, source: string) => writeFileSync(path.join(dir, 'bin', name), source, { mode: 0o755 });
  stub('trufflehog', `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args[0] !== 'filesystem' || !['--json', '--no-verification', '--no-update', '--fail', '--fail-on-scan-errors'].every(flag => args.includes(flag))) process.exit(8);
const snapshot = args[1];
for (const [file, content] of Object.entries(JSON.parse(process.env.EXPECT_STAGED || '{}'))) {
  if (fs.readFileSync(path.join(snapshot, file), 'utf8') !== content) process.exit(9);
}
fs.writeFileSync(path.join(process.env.HOOK_FIXTURE, 'scanned'), 'yes');
if (process.env.SCAN_FAIL) {
  console.log(JSON.stringify({ SourceMetadata: { Data: { Filesystem: { file: path.join(snapshot, 'note.txt'), line: 3 } } }, Raw: 'private-fixture-value' }));
  process.exit(183);
}
`);
  const write = (file: string, body: string) => {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), body);
  };
  const hook = (name: string, extraEnv: NodeJS.ProcessEnv = {}) => spawnSync(path.join(dir, '.githooks', name), [], { cwd: dir, env: { ...env, ...extraEnv }, encoding: 'utf8' });
  return { dir, env, git, stub, write, hook };
}

test('both Git hooks exist and are executable', () => {
  for (const name of ['pre-commit', 'pre-push']) accessSync(path.join(root, '.githooks', name), constants.X_OK);
});

test('make setup preserves dependency setup and configures the hooks path', t => {
  const f = fixture(t);
  for (const name of ['npm', 'python', 'node']) {
    f.stub(name, `#!/bin/sh\nprintf '%s\\n' '${name}' "$@" >> "$HOOK_FIXTURE/setup.log"\n`);
  }
  const result = spawnSync('make', ['setup', `PYTHON=${f.dir}/bin/python`, `NODE=${f.dir}/bin/node`], { cwd: f.dir, env: f.env, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(f.git(['config', '--local', 'core.hooksPath']), '.githooks');
  const log = readFileSync(path.join(f.dir, 'setup.log'), 'utf8');
  assert.match(log, /npm\nci\n--ignore-scripts/);
  assert.match(log, /python\n-m\npip\ninstall\n-r\nrequirements-ci.txt/);
  assert.match(log, /node\nscripts\/desktop.ts\nsetup/);
});

test('pre-push runs make ci and blocks on failure with an actionable message', t => {
  const f = fixture(t);
  f.stub('make', '#!/bin/sh\nprintf "%s\\n" "$@" > "$HOOK_FIXTURE/make.log"\nexit "${MAKE_STATUS:-0}"\n');
  assert.equal(f.hook('pre-push').status, 0);
  assert.equal(readFileSync(path.join(f.dir, 'make.log'), 'utf8'), 'ci\n');
  const failure = f.hook('pre-push', { MAKE_STATUS: '7' });
  assert.notEqual(failure.status, 0);
  assert.match(failure.stdout, /Pre-push Node: v\d+\./);
  assert.match(failure.stderr, /Push blocked: make ci failed/);
});

test('pre-push clears inherited Git repository/config variables before CI fixtures run', t => {
  const f = fixture(t);
  f.stub('make', `#!/bin/sh
set -eu
test -z "\${GIT_DIR+x}"
test -z "\${GIT_WORK_TREE+x}"
test -z "\${GIT_INDEX_FILE+x}"
test -z "\${GIT_CONFIG_PARAMETERS+x}"
test -z "\${GIT_CONFIG_COUNT+x}"
git init -q "$HOOK_FIXTURE/child"
git -C "$HOOK_FIXTURE/child" rev-parse --show-toplevel > "$HOOK_FIXTURE/child-root"
`);
  const result = f.hook('pre-push', {
    GIT_DIR: path.join(f.dir, '.git'), GIT_WORK_TREE: f.dir,
    GIT_INDEX_FILE: path.join(f.dir, '.git/index'),
    GIT_CONFIG_PARAMETERS: "'fixture.inherited=true'",
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'fixture.extra', GIT_CONFIG_VALUE_0: 'true',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(path.join(f.dir, 'child-root'), 'utf8').trim(), realpathSync(path.join(f.dir, 'child')));
  assert.equal(f.git(['rev-parse', '--show-toplevel']), realpathSync(f.dir));
});

test('pre-commit checks and scans the index, preserves partial staging and handles unusual filenames', t => {
  const f = fixture(t);
  const file = 'nested/staged space\nand newline.mjs';
  const staged = 'export const answer = 42;\n';
  f.write(file, staged);
  f.git(['add', '--', file]);
  f.write(file, 'this is unstaged invalid JavaScript (\n');
  f.write('untracked.mjs', 'also invalid (\n');
  const result = f.hook('pre-commit', { EXPECT_STAGED: JSON.stringify({ [file]: staged }) });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(f.git(['show', `:${file}`]), staged.trim());
  assert.match(readFileSync(path.join(f.dir, file), 'utf8'), /unstaged invalid/);
  assert.equal(readFileSync(path.join(f.dir, 'scanned'), 'utf8'), 'yes');
});

for (const [name, file, content] of [
  ['whitespace', 'note.txt', 'trailing space \n'],
  ['JavaScript syntax', 'broken.mjs', 'export const = ;\n'],
  ['TypeScript syntax', 'broken.ts', 'export const x: number = ;\n'],
  ['non-erasable TypeScript enum', 'enum.ts', 'export enum Kind { A = 1 }\n'],
  ['JSON syntax', 'broken.json', '{ invalid }\n'],
  ['shell syntax', 'broken.sh', '#!/bin/sh\nif then\n'],
  ['Python syntax', 'broken.py', 'def broken(:\n'],
]) {
  test(`pre-commit blocks staged ${name} errors`, t => {
    const f = fixture(t);
    f.write(file, content);
    f.git(['add', '--', file]);
    f.write(file, '');
    const result = f.hook('pre-commit');
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Commit blocked:/);
  });
}

test('pre-commit accepts valid erasable TypeScript syntax', t => {
  const f = fixture(t);
  const content = 'export interface Config { readonly port: number; }\nexport const value: number = 42;\n';
  f.write('typed.ts', content);
  f.git(['add', 'typed.ts']);
  const result = f.hook('pre-commit', { EXPECT_STAGED: JSON.stringify({ 'typed.ts': content }) });
  assert.equal(result.status, 0, result.stderr);
});

test('staged secret findings block commits without printing credential values', t => {
  const f = fixture(t);
  f.write('note.txt', 'safe fixture\n');
  f.git(['add', 'note.txt']);
  const result = f.hook('pre-commit', { SCAN_FAIL: '1' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /note.txt:3: possible secret/);
  assert.doesNotMatch(result.stdout + result.stderr, /private-fixture-value/);
});

test('missing secret scanner fails closed', t => {
  const f = fixture(t);
  f.write('note.txt', 'safe fixture\n');
  f.git(['add', 'note.txt']);
  const noScannerBin = path.join(f.dir, 'no-scanner-bin');
  mkdirSync(noScannerBin);
  symlinkSync(process.execPath, path.join(noScannerBin, 'node'));
  for (const tool of ['bash', 'git', 'sh']) {
    const found = (process.env.PATH || '').split(path.delimiter).map(dir => path.join(dir, tool)).find(candidate => {
      try { accessSync(candidate, constants.X_OK); return statSync(candidate).isFile(); } catch { return false; }
    });
    assert.ok(found, `required tool missing on PATH: ${tool}`);
    symlinkSync(found, path.join(noScannerBin, tool));
  }
  const missing = f.hook('pre-commit', { PATH: noScannerBin });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /TruffleHog is required on PATH/);
  f.stub('trufflehog', '#!/bin/sh\nexit 127\n');
  const failed = f.hook('pre-commit');
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /Staged secret scan failed/);
});

test('empty indexes and deletion-only commits pass without invoking the scanner', t => {
  const f = fixture(t);
  f.stub('trufflehog', '#!/bin/sh\nexit 9\n');
  assert.equal(f.hook('pre-commit').status, 0);
  f.write('old.mjs', 'export const old = true;\n');
  f.git(['add', 'old.mjs']);
  f.git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture']);
  f.git(['rm', 'old.mjs']);
  assert.equal(f.hook('pre-commit').status, 0);
});
