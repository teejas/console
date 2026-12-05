import { createHash } from 'node:crypto';
import { orchTask } from '../bin/orch-task.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once, EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtempSync, rmSync, chmodSync, writeFileSync, readdirSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TaskStore } from '../src/task-store.mjs';
import { createWatcherServer } from '../src/http-server.mjs';
import { HcClient, rpcOnce } from '../src/hc-client.mjs';
import { hcReport } from '../bin/hc-report.mjs';
import { queueReceipt, drainReceipts } from '../src/report-queue.mjs';
import { AlertRouter, safeLabel, safeKey } from '../src/alert-router.mjs';
import { todoitSink } from '../src/sinks.mjs';
import { recordHookProbe } from '../scripts/record-hook-probe.mjs';
import { modeAProofValid } from '../bin/orch-watch.mjs';

function temp(t) { const dir = mkdtempSync(path.join(os.tmpdir(), 'orch-io-test-')); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; }

test('all loopback mutation endpoints reject missing/wrong Bearer token and proxy headers', async t => {
  const calls = [];
  const watcher = { retryMode: 'B', ack: (...args) => calls.push(args), enqueue: item => calls.push(item), claim: () => watcher.retryMode === 'A' ? [] : [{ taskId: 'tsk_1234abcd', message: 'report' }], hook: body => calls.push(body) };
  const server = createWatcherServer({ watcher, token: 'test-token' }); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${server.address().port}`;
  for (const endpoint of ['report-delivered', 'spool-enqueue', 'spool-claim', 'orch-hook']) {
    for (const authorization of [undefined, 'Bearer wrong']) {
      const result = await fetch(`${url}/internal/${endpoint}`, { method: 'POST', body: '{}', headers: authorization ? { authorization } : {} });
      assert.equal(result.status, 401);
    }
  }
  assert.equal(calls.length, 0);
  assert.equal((await fetch(`${url}/internal/spool-claim`, { method: 'POST', body: '{}', headers: { authorization: 'Bearer test-token', 'x-forwarded-for': '127.0.0.1' } })).status, 401);
  const post = (endpoint, body) => fetch(`${url}/internal/${endpoint}`, { method: 'POST', body: JSON.stringify(body), headers: { authorization: 'Bearer test-token' } });
  assert.equal((await post('report-delivered', { taskId: 'tsk_1234abcd' })).status, 200);
  assert.equal((await post('spool-enqueue', { taskId: 'tsk_1234abcd' })).status, 200);
  assert.equal((await post('orch-hook', { kind: 'read_report' })).status, 200);
  assert.equal((await (await post('spool-claim', {})).json()).items.length, 1);
  watcher.retryMode = 'A'; assert.deepEqual((await (await post('spool-claim', {})).json()).items, []);
  assert.equal((await post('missing', {})).status, 404);
  assert.equal((await fetch(`${url}/internal/spool-claim`, { headers: { authorization: 'Bearer test-token' } })).status, 405);
  assert.equal((await fetch(`${url}/internal/spool-claim`, { method: 'POST', body: '{', headers: { authorization: 'Bearer test-token' } })).status, 400);
});

test('hc-report verifies SendResult, durably queues refusal or watcher outage, never forces send', async t => {
  const dir = temp(t), store = new TaskStore(dir), task = store.create({ terminal: 't1', harness: 'codex', role: 'implementation', reportPath: path.join(dir, 'report.md') });
  const calls = [], options = { env: { ORCH_WATCH_STATE_DIR: dir }, execImpl: async (bin, args) => { calls.push([bin, args]); return { stdout: '{"turn":4,"status":"working"}' }; },
    post: async (...args) => calls.push(args) };
  const args = ['--task', task.id, '--source', 't1', 'report ready'];
  assert.equal(await hcReport(args, options), 0);
  assert.equal(calls[1][0], 'report-delivered'); assert.deepEqual(calls[0][1], ['send', '--json', 'orch', 'report ready']);
  const unavailable = { ...options, execImpl: async () => { throw new Error('blocked'); }, post: async () => { throw new Error('down'); } };
  assert.equal(await hcReport(args, unavailable), 3);
  const receipts = readdirSync(path.join(dir, 'report-inbox')); assert.equal(receipts.length, 1);
  const drained = [];
  drainReceipts({ store, enqueue: value => drained.push(value), ack: (...args) => drained.push(args) });
  assert.equal(drained[0].message, 'report ready'); assert.equal(readdirSync(path.join(dir, 'report-inbox')).length, 0);
  assert.equal(await hcReport(args, { ...options, post: unavailable.post }), 0);
  drainReceipts({ store, enqueue() {}, ack: (...args) => drained.push(args) });
  assert.equal(drained.at(-1)[1], 'hc_send_delivered');
  assert.equal(await hcReport([], options), 2);
  assert.equal(await hcReport(args, { ...unavailable, queue: () => { throw new Error('disk'); } }), 1);
  queueReceipt({ taskId: task.id, source: 'other', message: 'ignored' }, options);
  drainReceipts({ store, enqueue: () => assert.fail('wrong source'), ack: () => assert.fail('wrong source') });
});

function fakeChild(onRequest) {
  const child = new EventEmitter(); child.stdin = new PassThrough(); child.stdout = new PassThrough();
  child.kill = () => { child.emit('exit', 0); child.stdout.end(); return true; };
  child.stdin.on('data', data => queueMicrotask(() => onRequest(JSON.parse(String(data)), child)));
  return child;
}

test('fake hc JSON-RPC snapshot/event/heartbeat/missed stream reconnect and read/send contracts', async t => {
  let request;
  const value = await rpcOnce('terminal.list', {}, { spawnImpl: () => fakeChild((message, child) => {
    request = message; child.stdout.write(JSON.stringify({ id: 1, result: { terminals: [] } }) + '\n');
  }) });
  assert.deepEqual(value, { terminals: [] }); assert.equal(request.method, 'terminal.list');
  await assert.rejects(rpcOnce('terminal.list', {}, { spawnImpl: () => fakeChild((message, child) => child.stdout.write('invalid\n')) }), /hc_unavailable/);
  const calls = [], watcher = { store: { list: () => [{ id: 'tsk_1234abcd', terminal: 't1' }] }, now: Date.now,
    lastHcHeartbeatMs: Date.now(), snapshot: rows => calls.push(['snapshot', rows]), observeLiveness: () => calls.push(['heartbeat']), disconnect: () => calls.push(['disconnect']), ack: (...args) => calls.push(['ack', ...args]) };
  let child;
  const client = new HcClient({ watcher, spawnImpl: () => (child = fakeChild((request, child) => {
    assert.equal(request.method, 'events.subscribe'); child.stdout.write(JSON.stringify({ result: { seq: 1, terminals: [] } }) + '\n');
  })), rpc: async () => ({ terminals: [{ address: 't2' }] }), execImpl: async (bin, args, options) => {
    calls.push(['exec', args, options]); return { stdout: 'safe mock screen' };
  } });
  t.after(() => client.close()); client.start(); await new Promise(resolve => setImmediate(resolve));
  for (const message of [{ method: 'heartbeat', params: {} }, { method: 'missed', params: {} },
    { method: 'event', params: { seq: 2, type: 'removed', terminal: 't1' } }]) child.stdout.write(JSON.stringify(message) + '\n');
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.ok(calls.some(call => call[0] === 'ack' && call[2] === 'terminal_closed'));
  assert.ok(calls.some(call => call[0] === 'snapshot' && call[1][0]?.address === 't2'));
  await client.readScreen('t2'); await client.sendIdle('report');
  assert.deepEqual(calls.filter(call => call[0] === 'exec').map(call => call[1]), [['read', '--lines', '60', 't2'], ['send', '--if', 'idle', 'orch', 'report']]);
  child.stdout.write('not json\n'); assert.ok(calls.some(call => call[0] === 'disconnect'));
});

test('alert sink replay across asleep laptop, restart, and failed completion preserves one OSC', async t => {
  const dir = temp(t), calls = []; let asleep = true, completed = false;
  const todoit = { find: async () => null, open: async () => { if (asleep) throw new Error('asleep'); calls.push('add'); return { id: 'row', owned: true }; },
    update: async () => {}, complete: async () => { if (asleep) throw new Error('asleep'); completed = true; } };
  const options = { dir, todoit, osc: text => calls.push(text), notify: async () => { throw new Error('no_session'); } };
  const alert = { key: 'worker_blocked:t1:1', kind: 'worker_blocked', title: 'decide: unblock worker', voice: 'worker is stuck on a startup prompt' };
  let router = new AlertRouter(options); await router.reconcile([alert]); router = new AlertRouter(options);
  asleep = false; await router.reconcile([alert]); assert.equal(calls.filter(x => x === 'add').length, 1);
  assert.equal(calls.filter(x => x.startsWith('\x1b]9;')).length, 1);
  asleep = true; await router.reconcile([]); assert.equal(completed, false);
  asleep = false; await router.reconcile([]); assert.equal(completed, true);
});

test('todoit protocol uses safe argv, dedupes owned rows, preserves existing decide rows', async () => {
  const calls = [], rows = [];
  const sink = todoitSink({ bin: '/example/todoit', machine: 'laptop', execImpl: async (bin, args) => {
    calls.push([bin, args]); const op = args[5], body = JSON.parse(args[6]);
    if (op === 'list') return { stdout: JSON.stringify(rows) };
    if (op === 'add') { const row = { id: 'row1', ...body }; rows.push(row); return { stdout: JSON.stringify(row) }; }
    return { stdout: '{}' };
  } });
  const alert = { key: 'worker_blocked:t1:1', kind: 'worker_blocked', title: 'decide: unblock worker', terminal: 't1' };
  assert.deepEqual(await sink.open(alert), { id: 'row1', owned: true });
  assert.deepEqual(await sink.open(alert), { id: 'row1', owned: true });
  await sink.update('row1', alert.title); await sink.complete('row1');
  assert.equal(calls.filter(([, args]) => args[5] === 'add').length, 1);
  rows.splice(0, 1, { id: 'manual', title: 'decide: unblock t1' });
  assert.deepEqual(await sink.open(alert), { id: 'manual', owned: false });
  assert.equal(safeLabel('path/with\x1b;control'), 'path with  control');
  assert.ok(safeKey('worker:laptop/t1:1').includes('laptop_t1'));
});

test('insecure state fails closed and Mode A cannot be enabled by a stale or forged proof', t => {
  const dir = temp(t); chmodSync(dir, 0o755); assert.throws(() => new TaskStore(dir)); chmodSync(dir, 0o700);
  assert.equal(modeAProofValid({ passed: true }, '/missing'), false);
  const binary = path.join(dir, 'fake-hc'); writeFileSync(binary, 'fake executable', { mode: 0o700 });
  const now = Date.now(), proof = { version: 1, passed: true, hookVerified: true, waitRacePassed: true, enterRacePassed: true, checkedAtMs: now, hcSha256: createHash('sha256').update(readFileSync(binary)).digest('hex') };
  assert.equal(modeAProofValid(proof, binary, now), true);
  assert.equal(modeAProofValid(proof, binary, now + 86_400_001), false);
  writeFileSync(binary, 'updated executable'); assert.equal(modeAProofValid(proof, binary, now), false);
  assert.equal(modeAProofValid({ version: 1, passed: true, hookVerified: true, waitRacePassed: true, enterRacePassed: true, checkedAtMs: 0 }, '/missing'), false);
});


test('scratch hook probe records only a real top-level PostToolUse AskUserQuestion event', t => {
  const dir = temp(t), file = path.join(dir, 'probe.json');
  assert.equal(recordHookProbe({ hook_event_name: 'PostToolUseFailure', tool_name: 'AskUserQuestion', session_id: 'session' }, file), false);
  assert.equal(recordHookProbe({ hook_event_name: 'PostToolUse', tool_name: 'AskUserQuestion', session_id: 'session', agent_id: 'nested' }, file), false);
  assert.equal(recordHookProbe({ hook_event_name: 'PostToolUse', tool_name: 'AskUserQuestion', session_id: 'session', tool_input: 'private question', tool_response: 'private answer' }, file, 123), true);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { hook_event_name: 'PostToolUse', tool_name: 'AskUserQuestion', verified: true, checkedAtMs: 123 });
});


test('task CLI ack snapshots a report before the next watcher scan and finish closes the assignment', t => {
  const dir = temp(t), store = new TaskStore(dir), report = path.join(dir, 'report.md');
  const task = orchTask(['register', '--terminal', 't1', '--role', 'implementation', '--harness', 'codex', '--report', report], { store });
  writeFileSync(report, 'final report');
  const acked = orchTask(['ack', task.id], { store });
  assert.ok(acked.ackedReportMtimeMs > 0); assert.equal(acked.pendingSinceMs, null);
  assert.equal(orchTask(['finish', task.id, 'shipped'], { store }).closed, true);
  assert.throws(() => orchTask(['finish', task.id, 'unknown'], { store }));
});


test('an alert that resolves while the laptop sleeps replays its add and completion after wake', async t => {
  const dir = temp(t), calls = []; let asleep = true;
  const todoit = { find: async () => { if (asleep) throw new Error('asleep'); return null; },
    open: async alert => { if (asleep) throw new Error('asleep'); calls.push(['add', alert.key]); return { id: 'row', owned: true }; },
    update: async () => {}, complete: async id => calls.push(['complete', id]) };
  const options = { dir, todoit }, alert = { key: 'unacked_report:tsk_1234abcd', kind: 'unacked_report', title: 'alert: unacked report from worker' };
  let router = new AlertRouter(options); await router.reconcile([alert]); await router.reconcile([]);
  assert.equal(calls.length, 0);
  router = new AlertRouter(options); asleep = false; await router.reconcile([]);
  assert.deepEqual(calls, [['add', alert.key], ['complete', 'row']]);
  await router.reconcile([]); assert.equal(calls.length, 2);
});
