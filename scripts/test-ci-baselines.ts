import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import type { TestContext } from 'node:test';

const script = fileURLToPath(new URL('./check-ci-baselines.ts', import.meta.url));
const debt = { file: 'source.mjs', rule: 'TS2339', message: 'Missing field', count: 2 };
const root = 'scripts/typecheck-baseline.json';
const desktop = 'scripts/typecheck-desktop-baseline.json';
const coverage = 'scripts/coverage-thresholds.json';
function fixture(t: TestContext) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'console-ci-baselines-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, 'scripts'));
  const write = (file: string, value: unknown) => writeFileSync(path.join(dir, file), JSON.stringify(value));
  const git = (args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git(['init', '-q']);
  for (const file of [root, desktop]) write(file, { diagnostics: [debt] });
  write(coverage, { voice: { lines: 97 }, desktop: { branches: 81 } });
  git(['add', '.']);
  git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'baseline']);
  const base = git(['rev-parse', 'HEAD']);
  const run = (ref = base) => spawnSync(process.execPath, [script], { cwd: dir, encoding: 'utf8', env: { ...process.env, CI_BASE_REF: ref } });
  return { write, run };
}

test('baseline ratchet accepts unchanged allowances and reductions', t => {
  const f = fixture(t);
  assert.equal(f.run().status, 0);
  f.write(root, { diagnostics: [{ ...debt, count: 1 }] });
  f.write(desktop, { diagnostics: [] });
  f.write(coverage, { voice: { lines: 98 }, desktop: { branches: 82 } });
  assert.equal(f.run().status, 0);
});

test('baseline ratchet rejects new type allowances in either baseline', t => {
  for (const file of [root, desktop]) {
    const f = fixture(t);
    f.write(file, { diagnostics: [{ ...debt, message: 'Different diagnostic', count: 1 }] });
    assert.notEqual(f.run().status, 0);
  }
});

test('baseline ratchet rejects lowered or removed coverage floors', t => {
  for (const current of [{ voice: { lines: 96 }, desktop: { branches: 81 } }, { voice: { lines: 97 } }]) {
    const f = fixture(t);
    f.write(coverage, current);
    assert.notEqual(f.run().status, 0);
  }
});

test('invalid baseline refs fail closed; an initial push has no prior baseline', t => {
  const f = fixture(t);
  assert.notEqual(f.run('f'.repeat(40)).status, 0);
  assert.equal(f.run('0'.repeat(40)).status, 0);
});
