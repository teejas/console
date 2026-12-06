import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import type { TestContext } from 'node:test';

const script = fileURLToPath(new URL('./check-coverage.ts', import.meta.url));
const thresholds = JSON.parse(readFileSync(new URL('./coverage-thresholds.json', import.meta.url), 'utf8'));
function fixture(t: TestContext) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'console-coverage-gate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, 'coverage/voice'), { recursive: true });
  const write = (file: string, value: unknown) => writeFileSync(path.join(dir, 'coverage', file), JSON.stringify(value));
  const run = (name: string) => spawnSync(process.execPath, [script, name], { cwd: dir, encoding: 'utf8' });
  return { write, run };
}

test('voice coverage gate accepts sufficient coverage and fails on drops or missing metrics', t => {
  const { write, run } = fixture(t);
  const total = Object.fromEntries(['lines', 'statements', 'branches', 'functions'].map(metric => [metric, { pct: 99 }]));
  write('voice/coverage-summary.json', { total });
  assert.equal(run('voice').status, 0);
  write('voice/coverage-summary.json', { total: { ...total, lines: { pct: thresholds.voice.lines - 0.01 } } });
  assert.equal(run('voice').status, 1);
  write('voice/coverage-summary.json', { total: { ...total, branches: undefined } });
  assert.equal(run('voice').status, 1);
});

test('Python component floors are independent and empty components fail closed', t => {
  const { write, run } = fixture(t);
  const summary = (covered_lines: number, covered_branches: number) => ({ covered_lines, num_statements: 100, covered_branches, num_branches: 100 });
  const pass = (name: string) => summary(Math.min(100, thresholds[name].lines + 1), Math.min(100, thresholds[name].branches + 1));
  const files = {
    'executors/module.py': { summary: pass('executors') },
    'cloud-worker/server.py': { summary: pass('cloud-worker') },
  };
  write('python.json', { files });
  assert.equal(run('python').status, 0);
  write('python.json', { files: {
    'executors/module.py': { summary: summary(100, 100) },
    'cloud-worker/server.py': { summary: summary(thresholds['cloud-worker'].lines - 1, Math.min(100, thresholds['cloud-worker'].branches + 1)) },
  } });
  assert.equal(run('python').status, 1);
  write('python.json', { files: {
    'executors/module.py': { summary: summary(Math.min(100, thresholds.executors.lines + 1), thresholds.executors.branches - 1) },
    'cloud-worker/server.py': { summary: summary(100, 100) },
  } });
  assert.equal(run('python').status, 1);
  write('python.json', { files: { 'executors/module.py': files['executors/module.py'] } });
  assert.notEqual(run('python').status, 0);
  write('python.json', { files: { 'cloud-worker/server.py': files['cloud-worker/server.py'] } });
  assert.notEqual(run('python').status, 0);
});

test('desktop floors apply independently to statements, lines, functions and branches', t => {
  const dirReport = path.join('desktop', 'coverage-summary.json');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'console-desktop-coverage-gate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, 'coverage/desktop'), { recursive: true });
  const total = Object.fromEntries(['lines', 'statements', 'functions', 'branches'].map(metric => [metric, { pct: 100 }]));
  const check = (value: unknown) => {
    writeFileSync(path.join(dir, 'coverage', dirReport), JSON.stringify({ total: value }));
    return spawnSync(process.execPath, [script, 'desktop'], { cwd: dir, encoding: 'utf8' });
  };
  assert.equal(check(total).status, 0);
  for (const metric of Object.keys(total)) {
    assert.equal(check({ ...total, [metric]: { pct: 0 } }).status, 1);
  }
});
