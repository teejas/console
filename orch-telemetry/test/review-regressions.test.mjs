import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync, statSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { hcReport } from '../bin/hc-report.mjs';
import { TaskStore, readPrivateJson } from '../src/task-store.mjs';
import { HcWatcher } from '../src/hc-watcher.mjs';
import { queueReceipt, drainReceipts } from '../src/report-queue.mjs';
import { MAX_REPORT_MESSAGE_BYTES, MAX_RECEIPT_BYTES } from '../src/report-schema.mjs';
import { acquireProcessLock } from '../src/process-lock.mjs';

function fixture(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'orch-review-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('hc-report rejects oversize UTF-8 messages before any send, request, or receipt', async () => {
  const calls = [], options = { execImpl: async () => { calls.push('send'); return { stdout: '{"turn":1}' }; },
    post: async () => calls.push('post'), queue: () => calls.push('queue') };
  const args = ['--task', 'tsk_1234abcd', '--source', 't1'];
  for (const message of ['x'.repeat(17000), 'é'.repeat(MAX_REPORT_MESSAGE_BYTES / 2 + 1), '', '   ']) {
    assert.equal(await hcReport([...args, message], options), 2);
  }
  assert.deepEqual(calls, []);
  assert.equal(await hcReport([...args, 'é'.repeat(MAX_REPORT_MESSAGE_BYTES / 2)], options), 0);
  assert.deepEqual(calls, ['send', 'post']);
});

test('poison receipts are quarantined individually while valid delivery, alerts, and heartbeats continue', async t => {
  const dir = fixture(t); let clock = Date.now(), reconciled = 0;
  const now = () => clock, store = new TaskStore(dir, { now });
  const task = store.create({ terminal: 't1', role: 'implementation', harness: 'codex', reportPath: path.join(dir, 'report.md') });
  const receipt = { taskId: task.id, source: 't1', target: 'orch', message: 'valid report' };
  // This is the reviewer's original poison path: legacy/manual receipt >16 KiB.
  queueReceipt({ ...receipt, message: 'x'.repeat(17000) }, { env: { ORCH_WATCH_STATE_DIR: dir } });
  const inbox = path.join(dir, 'report-inbox');
  const bad = [JSON.stringify({ ...receipt, message: '' }), JSON.stringify({ ...receipt, target: 'other' }), '{', 'null',
    JSON.stringify({ ...receipt, taskId: '../invalid' }), JSON.stringify(receipt), 'x'.repeat(MAX_RECEIPT_BYTES + 1)];
  bad.forEach((body, i) => writeFileSync(path.join(inbox, `${i.toString(16).padStart(24, '0')}.json`), body, { mode: i === 5 ? 0o644 : 0o600 }));
  const target = path.join(dir, 'untouched.txt'); writeFileSync(target, 'untouched fixture', { mode: 0o600 });
  symlinkSync(target, path.join(inbox, 'eeeeeeeeeeeeeeeeeeeeeeee.json'));
  queueReceipt(receipt, { env: { ORCH_WATCH_STATE_DIR: dir } });
  const watcher = new HcWatcher({ store, now, router: { reconcile: async () => reconciled++ }, readScreen: async () => 'working' });
  watcher.snapshot([{ address: 't1', state: 'live', turn: 0, labels: { role: 'implementation' }, status: { app: 'codex', state: 'working' } }]);
  for (let i = 0; i < 3; i++) { watcher.observeLiveness(); await watcher.tick(); clock += 60_000; }
  assert.equal(reconciled, 3);
  assert.equal(watcher.saved.spool.length, 1); assert.equal(watcher.saved.spool[0].message, 'valid report');
  assert.deepEqual(readdirSync(inbox), []);
  const quarantine = path.join(dir, 'report-quarantine'); assert.equal(readdirSync(quarantine).length, 9);
  assert.equal(statSync(quarantine).mode & 0o777, 0o700);
  assert.equal(readFileSync(target, 'utf8'), 'untouched fixture');
  assert.equal(readPrivateJson(path.join(dir, 'watcher-heartbeat.json')).updated_at_ms, clock - 60_000);
  await watcher.tick(); assert.equal(reconciled, 4); assert.equal(readdirSync(quarantine).length, 9);
});

test('quarantine filesystem failure does not block subsequent valid receipts', t => {
  const dir = fixture(t), store = new TaskStore(dir), task = store.create({ terminal: 't1', role: 'implementation', harness: 'codex', reportPath: path.join(dir, 'report.md') });
  queueReceipt({ taskId: task.id, source: 't1', message: '' }, { env: { ORCH_WATCH_STATE_DIR: dir } });
  queueReceipt({ taskId: task.id, source: 't1', message: 'valid' }, { env: { ORCH_WATCH_STATE_DIR: dir } });
  writeFileSync(path.join(dir, 'report-quarantine'), 'blocked quarantine directory', { mode: 0o600 });
  const messages = [], result = drainReceipts({ store, enqueue: item => messages.push(item.message) });
  assert.equal(result.failed, 1); assert.equal(result.processed, 1); assert.deepEqual(messages, ['valid']);
});

test('watcher and task locks recover dead owners without removing live or unknown owners', t => {
  const dir = fixture(t), moduleUrl = new URL('../src/process-lock.mjs', import.meta.url).href;
  for (const name of ['watcher.lock', 'tasks.lock']) {
    execFileSync(process.execPath, ['--input-type=module', '-e', `import { acquireProcessLock } from ${JSON.stringify(moduleUrl)}; acquireProcessLock(process.argv[1], process.argv[2]);`, dir, name]);
    const release = acquireProcessLock(dir, name);
    assert.throws(() => acquireProcessLock(dir, name), /busy/);
    assert.throws(() => acquireProcessLock(dir, name, { killImpl: () => { throw Object.assign(new Error(), { code: 'EPERM' }); } }), /busy/);
    release(); release();
    assert.ok(!readdirSync(dir).some(file => file.startsWith(`.${name}-`)));
  }
});

test('a competing stale recovery cannot remove a replacement owner', t => {
  const dir = fixture(t), releaseOld = acquireProcessLock(dir, 'watcher.lock'); let releaseNew;
  assert.throws(() => acquireProcessLock(dir, 'watcher.lock', { killImpl: () => {
    releaseOld(); releaseNew = acquireProcessLock(dir, 'watcher.lock');
    throw Object.assign(new Error(), { code: 'ESRCH' });
  } }));
  assert.equal(readdirSync(path.join(dir, 'watcher.lock')).length, 1);
  assert.throws(() => acquireProcessLock(dir, 'watcher.lock'), /busy/);
  releaseNew();
});

test('bounded lock contention waits for the owning process to release', async t => {
  const dir = fixture(t), moduleUrl = new URL('../src/process-lock.mjs', import.meta.url).href;
  const child = spawn(process.execPath, ['--input-type=module', '-e', `import { acquireProcessLock } from ${JSON.stringify(moduleUrl)};
const release = acquireProcessLock(process.argv[1], 'tasks.lock'); process.stdout.write('ready'); setTimeout(release, 50);`, dir]);
  t.after(() => child.kill()); const closed = once(child, 'close');
  await once(child.stdout, 'data');
  const release = acquireProcessLock(dir, 'tasks.lock', { waitMs: 1000 }); release();
  assert.equal((await closed)[0], 0);
});

test('pruning archives only old closed tasks and preserves history and parent trace lookup', async t => {
  const dir = fixture(t); let clock = Date.now(); const now = () => clock, store = new TaskStore(dir, { now });
  const create = terminal => store.create({ terminal, role: 'implementation', harness: 'codex', reportPath: path.join(dir, `${terminal}.md`) });
  const closed = create('t1'), active = create('t2'); store.update(closed.id, task => { task.closed = true; });
  clock += 8 * 86_400_000;
  const recent = create('t3'); store.update(recent.id, task => { task.closed = true; });
  const watcher = new HcWatcher({ store, now, router: { reconcile: async () => {} } }); await watcher.tick();
  assert.deepEqual(store.list().map(task => task.id).sort(), [active.id, recent.id].sort());
  assert.equal(store.get(closed.id).traceId, closed.traceId);
  assert.equal(statSync(store.archiveFile(closed.id)).mode & 0o777, 0o600);
  store.update(closed.id, task => { task.ackSource = 'explicit_or_followup'; });
  assert.ok(!store.list().some(task => task.id === closed.id));
  const review = store.create({ terminal: 't4', role: 'pr-review', harness: 'claude', reportPath: path.join(dir, 'review.md'), parentTaskId: closed.id });
  assert.equal(review.traceId, closed.traceId); assert.deepEqual(store.prune(), { archived: 0 });
});
