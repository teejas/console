import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import type { TestContext } from 'node:test';

const script = fileURLToPath(new URL('./desktop.ts', import.meta.url));

function fixture(t: TestContext, { desktop = true, packages = true, voiceCanvas = false as boolean | string, makeTest = 'exit 0' } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'console-desktop-gate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, 'scripts'));
  copyFileSync(script, path.join(dir, 'scripts/desktop.ts'));
  const write = (file: string, text: string) => {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), text);
  };
  if (desktop) {
    write('desktop/Makefile', `.PHONY: build-desktop test test-canvas\nbuild-desktop:\n\t@true\ntest:\n\t${makeTest}\ntest-canvas:\n\t@echo MAKE-TEST-CANVAS\n`);
    write('desktop/test/canvas.test.mjs', "import { test } from 'node:test';\ntest('desktop canvas', () => {});\n");
    if (packages) mkdirSync(path.join(dir, 'desktop/node_modules'));
  }
  if (voiceCanvas) write(voiceCanvas === true ? 'voice/test/canvas.test.mjs' : voiceCanvas, '');
  const { NODE_TEST_CONTEXT, ...env } = process.env;
  return (step: string) => spawnSync(process.execPath, [path.join(dir, 'scripts/desktop.ts'), step], { encoding: 'utf8', env });
}

test('every step skips with exit 0 only when desktop/ is absent', t => {
  const run = fixture(t, { desktop: false });
  for (const step of ['setup', 'test', 'test-canvas', 'coverage']) {
    const result = run(step);
    assert.equal(result.status, 0);
    assert.match(result.stdout, new RegExp(`SKIP desktop ${step}: desktop/ is absent`));
  }
});

test('a present desktop/ without installed packages fails instead of skipping', t => {
  const result = fixture(t, { packages: false })('test');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /packages are missing/);
  assert.doesNotMatch(result.stdout, /SKIP/);
});

test('desktop test failures propagate their exit status', t => {
  const failed = fixture(t, { makeTest: 'exit 3' })('test');
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /Error 3/);
  assert.equal(fixture(t)('test').status, 0);
});

test('canvas runs the desktop suite alone and reports the skipped voice suite', t => {
  const result = fixture(t)('test-canvas');
  assert.equal(result.status, 0);
  assert.match(result.stdout, /SKIP voice\/test\/canvas\.test\.mjs: file absent/);
  assert.match(result.stdout, /^(?:#|ℹ) pass 1$/m);
  assert.doesNotMatch(result.stdout, /MAKE-TEST-CANVAS/);
});

test('canvas uses the desktop make target when the voice suite exists', t => {
  for (const voiceCanvas of ['voice/test/canvas.test.mjs', 'voice/test/canvas.test.ts']) {
    const result = fixture(t, { voiceCanvas })('test-canvas');
    assert.equal(result.status, 0);
    assert.match(result.stdout, /MAKE-TEST-CANVAS/);
    assert.doesNotMatch(result.stdout, /SKIP/);
  }
});

test('unknown steps fail', t => {
  assert.notEqual(fixture(t)('deploy').status, 0);
});
