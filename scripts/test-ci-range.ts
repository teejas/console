import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const script = fileURLToPath(new URL('./ci-range.ts', import.meta.url));

test('event range uses PR head rather than synthetic merge; push and initial push are explicit', t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'console-ci-range-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git(['init', '-q']);
  const commit = (message: string) => {
    git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', message]);
    return git(['rev-parse', 'HEAD']);
  };
  const base = commit('base');
  const head = commit('head');
  const run = (event: unknown, eventName = 'pull_request') => {
    const eventFile = path.join(dir, 'event.json');
    writeFileSync(eventFile, JSON.stringify(event));
    return spawnSync(process.execPath, [script], { cwd: dir, encoding: 'utf8', env: { ...process.env, GITHUB_EVENT_NAME: eventName, GITHUB_EVENT_PATH: eventFile } });
  };
  for (const event of [{ before: base, after: head }, { pull_request: { base: { sha: base }, head: { sha: head } }, after: 'f'.repeat(40) }]) {
    const result = run(event);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, `base=${base}\nhead=${head}\ntrufflehog_base=${base}\n`);
  }
  git(['update-ref', 'refs/remotes/origin/main', base]);
  const manual = run({}, 'workflow_dispatch');
  assert.equal(manual.status, 0, manual.stderr);
  assert.equal(manual.stdout, `base=${base}\nhead=${head}\ntrufflehog_base=\n`);
  const initial = run({ before: '0'.repeat(40), after: head });
  assert.equal(initial.status, 0, initial.stderr);
  assert.ok(initial.stdout.endsWith('trufflehog_base=\n'));
  for (const event of [{}, { before: base, after: '0'.repeat(40) }, { before: '$(invalid)', after: head }, { before: 'f'.repeat(40), after: head }]) {
    assert.notEqual(run(event).status, 0);
  }
});
