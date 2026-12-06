import type { HcClientWatcher } from '../src/hc-client.ts';
import type { Alert, WorkerReceipt } from '../src/types.ts';
type FakeChild = EventEmitter & { stdin: PassThrough; stdout: PassThrough; kill: () => boolean };
import type { TestContext } from 'node:test';
import type { AddressInfo } from 'node:net';
import { createHash } from 'node:crypto';
import { orchTask } from '../bin/orch-task.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once, EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtempSync, rmSync, chmodSync, writeFileSync, readdirSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TaskStore } from '../src/task-store.ts';
import { createWatcherServer } from '../src/http-server.ts';
import { HcClient, rpcOnce } from '../src/hc-client.ts';
import { hcReport } from '../bin/hc-report.ts';
import { queueReceipt, drainReceipts } from '../src/report-queue.ts';
import { AlertRouter, safeLabel, safeKey } from '../src/alert-router.ts';
import { todoitSink } from '../src/sinks.ts';
import { recordHookProbe } from '../scripts/record-hook-probe.ts';
import { modeAProofValid } from '../bin/orch-watch.ts';

function temp(t: TestContext) { const dir = mkdtempSync(path.join(os.tmpdir(), 'orch-io-test-')); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; }

test('all loopback mutation endpoints reject missing/wrong Bearer token and proxy headers', async t => {
  const calls: unknown[][] = [], claimed = [{ taskId: 'tsk_1234abcd', message: 'report' }];
  const watcher = {
    ack: (...args: [string, string]) => calls.push(['ack', ...args]),
    enqueue: (item: unknown) => { calls.push(['enqueue', item]); },
    claim: () => { calls.push(['claim']); return claimed; },
    hook: (body: unknown) => calls.push(['hook', body]),
  };
  const server = createWatcherServer({ watcher, token: 'test-token' }); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  for (const endpoint of ['report-delivered', 'spool-enqueue', 'spool-claim', 'orch-hook']) {
    for (const authorization of [undefined, 'Bearer wrong']) {
      const result = await fetch(`${url}/internal/${endpoint}`, { method: 'POST', body: '{}', headers: authorization ? { authorization } : {} });
      assert.equal(result.status, 401);
    }
  }
  assert.equal(calls.length, 0);
  assert.equal((await fetch(`${url}/internal/spool-claim`, { method: 'POST', body: '{}', headers: { authorization: 'Bearer test-token', 'x-forwarded-for': '127.0.0.1' } })).status, 401);
  const post = (endpoint: string, body: unknown) => fetch(`${url}/internal/${endpoint}`, { method: 'POST', body: JSON.stringify(body), headers: { authorization: 'Bearer test-token' } });
  assert.equal((await post('report-delivered', { taskId: 'tsk_1234abcd' })).status, 200);
  assert.equal((await post('spool-enqueue', { taskId: 'tsk_1234abcd', source: 't1', message: 'report' })).status, 200);
  assert.equal((await post('orch-hook', { kind: 'read_report', path: '/tmp/report.md' })).status, 200);
  const claimRes = await post('spool-claim', {});
  assert.equal(claimRes.status, 200);
  assert.deepEqual(await claimRes.json(), { items: claimed });
  assert.deepEqual(calls, [
    ['ack', 'tsk_1234abcd', 'hc_send_delivered'],
    ['enqueue', { taskId: 'tsk_1234abcd', source: 't1', message: 'report' }],
    ['hook', { kind: 'read_report', path: '/tmp/report.md' }],
    ['claim'],
  ]);
  assert.equal((await post('missing', {})).status, 404);
  assert.equal((await fetch(`${url}/internal/spool-claim`, { headers: { authorization: 'Bearer test-token' } })).status, 405);
  assert.equal((await fetch(`${url}/internal/spool-claim`, { method: 'POST', body: '{', headers: { authorization: 'Bearer test-token' } })).status, 400);
});

test('hc-report verifies SendResult, durably queues refusal or watcher outage, never forces send', async t => {
  const dir = temp(t), store = new TaskStore(dir), task = store.create({ terminal: 't1', harness: 'codex', role: 'implementation', reportPath: path.join(dir, 'report.md') });
  const calls: unknown[][] = [], options = { env: { ORCH_WATCH_STATE_DIR: dir }, execImpl: async (bin: string, args: string[]) => { calls.push([bin, args]); return { stdout: '{"turn":4,"status":"working"}' }; },
    post: async (...args: [string, unknown, unknown?]) => calls.push(args) };
  const args = ['--task', task.id, '--source', 't1', 'report ready'];
  assert.equal(await hcReport(args, options), 0);
  assert.equal(calls[1][0], 'report-delivered'); assert.deepEqual(calls[0][1], ['send', '--json', 'orch', 'report ready']);
  const unavailable = { ...options, execImpl: async () => { throw new Error('blocked'); }, post: async () => { throw new Error('down'); } };
  assert.equal(await hcReport(args, unavailable), 3);
  const receipts = readdirSync(path.join(dir, 'report-inbox')); assert.equal(receipts.length, 1);
  const drained: (WorkerReceipt | unknown[])[] = [];
  drainReceipts({ store, enqueue: value => drained.push(value), ack: (...args) => drained.push(args) });
  assert.equal((drained[0] as WorkerReceipt).message, 'report ready'); assert.equal(readdirSync(path.join(dir, 'report-inbox')).length, 0);
  assert.equal(await hcReport(args, { ...options, post: unavailable.post }), 0);
  drainReceipts({ store, enqueue() {}, ack: (...args) => drained.push(args) });
  assert.equal((drained.at(-1) as unknown[])[1], 'hc_send_delivered');
  assert.equal(await hcReport([], options), 2);
  assert.equal(await hcReport(args, { ...unavailable, queue: () => { throw new Error('disk'); } }), 1);
  queueReceipt({ taskId: task.id, source: 'other', message: 'ignored' }, options);
  drainReceipts({ store, enqueue: () => assert.fail('wrong source'), ack: () => assert.fail('wrong source') });
});

function fakeChild(onRequest: (message: { method: string }, child: FakeChild) => void) {
  const child = new EventEmitter() as FakeChild; child.stdin = new PassThrough(); child.stdout = new PassThrough();
  child.kill = () => { child.emit('exit', 0); child.stdout.end(); return true; };
  child.stdin.on('data', data => queueMicrotask(() => onRequest(JSON.parse(String(data)), child)));
  return child;
}

test('fake hc JSON-RPC snapshot/event/heartbeat/missed stream reconnect and read/send contracts', { timeout: 5_000 }, async t => {
  let request: { method: string } | undefined;
  const value = await rpcOnce('terminal.list', {}, { spawnImpl: () => fakeChild((message, child) => {
    request = message; child.stdout.write(JSON.stringify({ id: 1, result: { terminals: [] } }) + '\n');
  }) });
  assert.deepEqual(value, { terminals: [] }); assert.equal(request!.method, 'terminal.list');
  await assert.rejects(rpcOnce('terminal.list', {}, { spawnImpl: () => fakeChild((message, child) => child.stdout.write('invalid\n')) }), /hc_unavailable/);
  const calls: [string, ...unknown[]][] = [], bus = new EventEmitter();
  const record = (...entry: [string, ...unknown[]]) => { calls.push(entry); bus.emit(entry[0], entry); };
  const watcher: HcClientWatcher = { store: { list: () => [{ id: 'tsk_1234abcd', terminal: 't1' }] }, now: Date.now,
    lastHcHeartbeatMs: Date.now(), snapshot: rows => record('snapshot', rows), observeLiveness: () => record('heartbeat'),
    disconnect: () => record('disconnect'), ack: (...args) => record('ack', ...args) };
  let child: FakeChild | undefined, spawnCount = 0, rpcCount = 0;
  const client = new HcClient({ watcher, refreshDebounceMs: 1, reconnectMs: 1, spawnImpl: () => {
    const generation = ++spawnCount;
    return (child = fakeChild((req, c) => {
      assert.equal(req.method, 'events.subscribe');
      const terminals = generation === 1 ? [] : [{ address: 'reconnected' }];
      c.stdout.write(JSON.stringify({ result: { seq: generation, terminals } }) + '\n');
    }));
  }, rpc: async () => ({ terminals: [{ address: `t${++rpcCount + 1}` }] }), execImpl: async (bin, args, options) => {
    record('exec', args, options); return { stdout: 'safe mock screen' };
  } });
  t.after(() => client.close());
  const initialSnapshot = once(bus, 'snapshot');
  client.start();
  const [[, initialRows]] = await initialSnapshot;
  assert.deepEqual(initialRows, []);
  const heartbeatsBefore = calls.filter(call => call[0] === 'heartbeat').length;
  const nextHeartbeat = once(bus, 'heartbeat');
  child!.stdout.write(JSON.stringify({ method: 'heartbeat', params: {} }) + '\n');
  await nextHeartbeat;
  assert.equal(calls.filter(call => call[0] === 'heartbeat').length, heartbeatsBefore + 1);
  assert.equal(client.refreshTimer ?? null, null);
  assert.equal(rpcCount, 0);
  const missedSnapshot = once(bus, 'snapshot');
  child!.stdout.write(JSON.stringify({ method: 'missed', params: {} }) + '\n');
  const [[, missedRows]] = await missedSnapshot;
  assert.equal(rpcCount, 1);
  assert.deepEqual(missedRows, [{ address: 't2' }]);
  const acked = once(bus, 'ack');
  const eventSnapshot = once(bus, 'snapshot');
  child!.stdout.write(JSON.stringify({ method: 'event', params: { seq: 2, type: 'removed', terminal: 't1' } }) + '\n');
  const [[, taskId, reason, closed]] = await acked;
  assert.deepEqual([taskId, reason, closed], ['tsk_1234abcd', 'terminal_closed', true]);
  const [[, eventRows]] = await eventSnapshot;
  assert.equal(rpcCount, 2);
  assert.deepEqual(eventRows, [{ address: 't3' }]);
  assert.equal(await client.readScreen('t2'), 'safe mock screen');
  await client.sendIdle('report');
  assert.deepEqual(calls.filter(call => call[0] === 'exec').map(call => call[1]), [['read', '--lines', '60', 't2'], ['send', '--if', 'idle', 'orch', 'report']]);
  const disconnected = once(bus, 'disconnect');
  const reconnected = once(bus, 'snapshot');
  child!.stdout.write('not json\n');
  await disconnected;
  const [[, reconnectedRows]] = await reconnected;
  assert.equal(spawnCount, 2);
  assert.deepEqual(reconnectedRows, [{ address: 'reconnected' }]);
});

test('alert sink replay across asleep laptop, restart, and failed completion preserves one OSC', async t => {
  const dir = temp(t), calls: string[] = []; let asleep = true, completed = false;
  const todoit = { find: async () => null, open: async () => { if (asleep) throw new Error('asleep'); calls.push('add'); return { id: 'row', owned: true }; },
    update: async () => {}, complete: async () => { if (asleep) throw new Error('asleep'); completed = true; } };
  const options = { dir, todoit, osc: (text: string) => calls.push(text), notify: async () => { throw new Error('no_session'); } };
  const alert = { key: 'worker_blocked:t1:1', kind: 'worker_blocked', title: 'decide: unblock worker', voice: 'worker is stuck on a startup prompt' };
  let router = new AlertRouter(options); await router.reconcile([alert]); router = new AlertRouter(options);
  asleep = false; await router.reconcile([alert]); assert.equal(calls.filter(x => x === 'add').length, 1);
  assert.equal(calls.filter(x => x.startsWith('\x1b]9;')).length, 1);
  asleep = true; await router.reconcile([]); assert.equal(completed, false);
  asleep = false; await router.reconcile([]); assert.equal(completed, true);
});

test('todoit protocol uses safe argv, dedupes owned rows, preserves existing decide rows', async () => {
  const calls: [string, string[]][] = [], rows: { id: string; title: string; description?: string }[] = [];
  const sink = todoitSink({ bin: '/example/todoit', machine: 'laptop', execImpl: async (bin: string, args: string[]) => {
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
  assert.ok(acked.ackedReportMtimeMs! > 0); assert.equal(acked.pendingSinceMs, null);
  assert.equal(orchTask(['finish', task.id, 'shipped'], { store }).closed, true);
  assert.throws(() => orchTask(['finish', task.id, 'unknown'], { store }));
});


test('an alert that resolves while the laptop sleeps replays its add and completion after wake', async t => {
  const dir = temp(t), calls: [string, string][] = []; let asleep = true;
  const todoit = { find: async () => { if (asleep) throw new Error('asleep'); return null; },
    open: async (alert: Alert) => { if (asleep) throw new Error('asleep'); calls.push(['add', alert.key]); return { id: 'row', owned: true }; },
    update: async () => {}, complete: async (id: string) => calls.push(['complete', id]) };
  const options = { dir, todoit }, alert = { key: 'unacked_report:tsk_1234abcd', kind: 'unacked_report', title: 'alert: unacked report from worker' };
  let router = new AlertRouter(options); await router.reconcile([alert]); await router.reconcile([]);
  assert.equal(calls.length, 0);
  router = new AlertRouter(options); asleep = false; await router.reconcile([]);
  assert.deepEqual(calls, [['add', alert.key], ['complete', 'row']]);
  await router.reconcile([]); assert.equal(calls.length, 2);
});
