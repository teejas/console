import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import type { TestContext } from 'node:test';

const script = fileURLToPath(new URL('./ci-changes.ts', import.meta.url));
const components = ['voice', 'desktop', 'desktop_canvas', 'python', 'observability', 'ci', 'typecheck', 'monitoring', 'actionlint'];
function fixture(t: TestContext) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'console-ci-changes-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git(['init', '-q']);
  const commit = () => {
    git(['add', '.']);
    git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'fixture']);
    return git(['rev-parse', 'HEAD']);
  };
  const base = commit();
  const write = (file: string) => {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), 'fixture\n');
  };
  const run = (event: unknown = { pull_request: { base: { sha: base }, head: { sha: git(['rev-parse', 'HEAD']) } } }, eventName = 'pull_request') => {
    const eventFile = path.join(os.tmpdir(), `${path.basename(dir)}.json`);
    t.after(() => rmSync(eventFile, { force: true }));
    writeFileSync(eventFile, typeof event === 'string' ? event : JSON.stringify(event)!);
    const result = spawnSync(process.execPath, [script], { cwd: dir, encoding: 'utf8', env: { ...process.env, GITHUB_EVENT_NAME: eventName, GITHUB_EVENT_PATH: eventFile } });
    assert.equal(result.status, 0, result.stderr);
    const outputs = Object.fromEntries(result.stdout.trim().split('\n').map(line => line.split('=')));
    assert.deepEqual(Object.keys(outputs).sort(), [...components].sort());
    assert.ok(Object.values(outputs).every(value => ['true', 'false'].includes(value as string)));
    return components.filter(name => outputs[name] === 'true');
  };
  return { git, write, commit, base, run };
}

for (const [name, file, expected] of [
  ['docs only', 'docs/ci.md', []],
  ['component readme', 'desktop/README.md', []],
  ['voice only', 'voice/src/canvas.mjs', ['voice', 'desktop_canvas', 'typecheck', 'monitoring']],
  ['voice telemetry', 'voice/src/telemetry.ts', ['voice', 'desktop_canvas', 'observability', 'typecheck', 'monitoring']],
  ['voice package.json', 'voice/package.json', ['voice', 'desktop_canvas', 'observability', 'typecheck', 'monitoring']],
  ['voice package-lock.json', 'voice/package-lock.json', ['voice', 'desktop_canvas', 'observability', 'typecheck', 'monitoring']],
  ['desktop only', 'desktop/src/main.mjs', ['desktop', 'desktop_canvas', 'typecheck', 'monitoring']],
  ['executor', 'executors/contract.py', ['python', 'typecheck', 'monitoring']],
  ['worker', 'cloud-worker/server.py', ['python', 'typecheck', 'monitoring']],
  ['observability', 'observability/otelcol.yaml', ['observability', 'typecheck', 'monitoring']],
  ['unknown path', 'new-component/source.js', components],
  ...['Makefile', 'package.json', 'package-lock.json', 'requirements-ci.txt', 'requirements-ci.in', '.python-version', '.github/workflows/tests.yml', 'scripts/helper.mjs', 'voice/jsconfig.json', 'nested/tsconfig.build.json'].map(file => [`shared ${file}`, file, components]),
] as [string, string, string[]][]) {
  test(`change detection: ${name}`, t => {
    const f = fixture(t);
    f.write(file);
    f.commit();
    assert.deepEqual(f.run(), expected);
  });
}

test('missing, malformed, zero and nonexistent base/head run everything', t => {
  const f = fixture(t);
  for (const sha of [undefined, '$(invalid)', '0'.repeat(40), 'f'.repeat(40)]) {
    for (const field of ['base', 'head']) {
      const pr = { base: { sha: f.base }, head: { sha: f.base }, [field]: { sha } };
      assert.deepEqual(f.run({ pull_request: pr }), components);
    }
  }
  assert.deepEqual(f.run('{broken JSON'), components);
});

test('pushes, dispatch and unknown events always run everything', t => {
  const f = fixture(t);
  for (const eventName of ['push', 'workflow_dispatch', 'unknown']) assert.deepEqual(f.run({}, eventName), components);
});

test('a later docs commit cannot hide earlier code changes in the PR', t => {
  const f = fixture(t);
  f.write('desktop/src/main.mjs');
  f.commit();
  f.write('docs/followup.md');
  f.commit();
  assert.deepEqual(f.run(), ['desktop', 'desktop_canvas', 'typecheck', 'monitoring']);
});

test('deleted paths and code renamed into docs still select the original component', t => {
  const f = fixture(t);
  f.write('desktop/src/old.mjs');
  const base = f.commit();
  f.write('docs/old.md');
  f.git(['rm', 'desktop/src/old.mjs']);
  const head = f.commit();
  assert.deepEqual(f.run({ pull_request: { base: { sha: base }, head: { sha: head } } }), ['desktop', 'desktop_canvas', 'typecheck', 'monitoring']);
});
