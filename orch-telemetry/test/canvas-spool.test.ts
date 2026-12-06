import type { WatcherOptions } from '../src/hc-watcher.ts';
import type { Alert, CanvasSpoolItem, SpoolItem, WatcherState, OrchStatus } from '../src/types.ts';
import type { SpoolError } from '../src/canvas-spool.ts';
import type { TestContext } from 'node:test';
import type { AddressInfo } from 'node:net';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { HcWatcher } from '../src/hc-watcher.ts';
import { createWatcherServer } from '../src/http-server.ts';
import { TaskStore } from '../src/task-store.ts';
import { CANVAS_EXPIRED_RETENTION_MS, CANVAS_TTL_MS, MAX_CANVAS_SEEN, canvasMessageDigest, validCallbackUrl } from '../src/canvas-spool.ts';
import { writePrivateJson } from '../../voice/src/private-state.ts';
import { queueReceipt, drainReceipts } from '../src/report-queue.ts';

const flush = () => new Promise(resolve => setImmediate(resolve));
function item(canvasId = 'rules', patch: Record<string, unknown> = {}) {
  const actionId = (patch.actionId as string | undefined) ?? `ca_${randomUUID()}`;
  return { kind: 'canvas_action', actionId, canvasId, source: 'console-canvas', target: 'orch',
    dedupeKey: `canvas:${canvasId}:send_to_orch`,
    message: `[canvas:${canvasId}] action=send_to_orch rev=1 actionId=${actionId} payload={"rules":["one"]}`,
    ...patch };
}
function fixture(t: TestContext, extra: Partial<WatcherOptions> = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'canvas-spool-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let clock = 0;
  const now = () => clock, store = new TaskStore(dir, { now }), callbacks: { actionId: string; status: string }[] = [], alerts: Alert[] = [], stateLogs: string[] = [];
  const options: WatcherOptions = { store, now, router: { reconcile: async values => alerts.push(...values) },
    notifyCanvasStatus: async (entry, status) => callbacks.push({ actionId: entry.actionId, status }),
    canvasStateLog: event => stateLogs.push(event), ...extra };
  let watcher = new HcWatcher(options);
  return { dir, store, callbacks, alerts, stateLogs, now, advance: (ms: number) => { clock += ms; },
    get watcher() { return watcher; }, restart() { watcher = new HcWatcher(options); },
    state: () => readFileSync(path.join(dir, 'watcher-state.json'), 'utf8'),
    worker: () => store.create({ terminal: 't1', role: 'implementation', harness: 'codex', reportPath: path.join(dir, 'report.md') }),
  };
}
const workerRow = { address: 't1', state: 'live', status: { state: 'done' }, labels: { role: 'implementation' } };
const orchRow = (state: string) => ({ address: 't9', name: 'orch', state: 'live', status: { state }, labels: { role: 'orchestrator' } });

for (const retryMode of ['A', 'B']) test(`canvas enqueue/tick/claim survives without a task in Mode ${retryMode}; sends and worker alerts stay separate`, async t => {
  let sends = 0, reads = 0;
  const f = fixture(t, { retryMode, modeAValidated: true,
    sendIdle: async () => sends++, readOrch: async () => { reads++; return { state: 'idle' }; } });
  f.store.get = () => assert.fail('canvas must never look up a task');
  const input = item();
  assert.deepEqual(f.watcher.enqueue(input), { ok: true, actionId: input.actionId, status: 'queued' });
  assert.ok(existsSync(path.join(f.dir, 'spool.flag')));
  f.watcher.snapshot([orchRow('idle')]);
  f.advance(300_000); await f.watcher.tick();
  assert.equal(sends, 0); assert.equal(reads, 0); assert.equal(f.alerts.length, 0);
  f.watcher.snapshot([orchRow('blocked')]); f.advance(180_000); await f.watcher.tick();
  assert.equal(f.alerts.length, 0, 'canvas never inflates blocked pending reports');
  f.restart();
  const claimed = f.watcher.claim();
  assert.deepEqual(claimed, [{ kind: 'canvas_action', actionId: input.actionId, canvasId: 'rules', source: 'console-canvas', message: input.message }]);
  assert.deepEqual(f.watcher.claim(), []);
  f.restart(); assert.deepEqual(f.watcher.claim(), []);
  f.advance(30_000); assert.equal(f.watcher.claim().length, 1);
  f.watcher.hook({ kind: 'confirm_claim', itemIds: [input.actionId] });
  assert.equal(f.watcher.saved.spool.length, 0);
  assert.equal(f.watcher.saved.canvasSeenIds.length, 1, 'delivered ID evidence survives removal');
  assert.equal(existsSync(path.join(f.dir, 'spool.flag')), false);
  await flush(); assert.deepEqual(f.callbacks, [{ actionId: input.actionId, status: 'delivered' }]);
});

for (const retryMode of ['A', 'B']) test(`mixed worker/canvas processing preserves worker delivery in Mode ${retryMode}`, async t => {
  const sent: string[] = [];
  const f = fixture(t, { retryMode, modeAValidated: true,
    sendIdle: async text => sent.push(text), readOrch: async () => ({ state: 'idle' }) });
  const task = f.worker(), canvas = item();
  f.watcher.snapshot([workerRow, orchRow('idle')]);
  f.watcher.enqueue({ taskId: task.id, source: 't1', message: 'worker report' });
  f.watcher.enqueue(canvas);
  const claims = f.watcher.claim();
  assert.equal(claims.length, retryMode === 'A' ? 1 : 2);
  assert.equal(claims.filter(entry => entry.kind === 'worker_report').length, retryMode === 'A' ? 0 : 1);
  f.watcher.hook({ kind: 'confirm_claim', itemIds: [canvas.actionId] });
  assert.equal(f.watcher.saved.spool.length, 1);
  assert.equal(f.store.get(task.id)!.ackedAtMs, undefined);
  if (retryMode === 'A') { f.advance(5000); await f.watcher.retry(); assert.deepEqual(sent, ['worker report']); }
  else { f.watcher.hook({ kind: 'confirm_claim', taskIds: [task.id] }); assert.deepEqual(sent, []); }
  assert.equal(f.watcher.saved.spool.length, 0); assert.ok(f.store.get(task.id)!.ackedAtMs! >= 0);
});

test('expired Mode A proof falls back to Mode B without typing canvas data', async t => {
  const f = fixture(t, { retryMode: 'A', modeAValidated: true, modeAStillValid: () => false,
    sendIdle: async () => assert.fail('no canvas terminal send'), readOrch: async () => assert.fail('no status read') });
  f.watcher.enqueue(item()); await f.watcher.retry();
  assert.equal(f.watcher.retryMode, 'B'); assert.equal(f.watcher.claim().length, 1);
});

test('superseding is atomic, retains original dedupe horizon, rejects leased replacement, and notifies after persistence', async t => {
  const f = fixture(t), a = item(); f.watcher.enqueue(a);
  f.advance(1000); const b = item();
  assert.equal(f.watcher.enqueue(b)!.supersededId, a.actionId);
  await flush(); assert.deepEqual(f.callbacks, [{ actionId: a.actionId, status: 'superseded' }]);
  assert.deepEqual(f.watcher.saved.canvasSeenIds.map(entry => entry.expiresAtMs), [CANVAS_TTL_MS, CANVAS_TTL_MS + 1000]);
  f.restart(); assert.throws(() => f.watcher.enqueue(a), err => (err as SpoolError).status === 409 && (err as SpoolError).message === 'duplicate');
  f.watcher.claim(); const before = f.state();
  assert.throws(() => f.watcher.enqueue(item()), err => (err as SpoolError).status === 409 && (err as SpoolError).message === 'item_leased');
  assert.equal(f.state(), before);
  f.advance(30_000); assert.equal(f.watcher.enqueue(item())!.supersededId, b.actionId);
});

test('confirmed action IDs reject replay through the original horizon across restart, then GC permits reuse', t => {
  const f = fixture(t), a = item(); f.watcher.enqueue(a); f.watcher.claim();
  f.watcher.hook({ kind: 'confirm_claim', itemIds: [a.actionId] }); f.restart();
  assert.throws(() => f.watcher.enqueue({ ...a, ttlMs: 3_600_000 }), err => (err as SpoolError).status === 409);
  assert.equal(f.watcher.saved.canvasSeenIds[0].expiresAtMs, CANVAS_TTL_MS);
  f.advance(CANVAS_TTL_MS - 1);
  assert.throws(() => f.watcher.enqueue(a), err => (err as SpoolError).status === 409);
  f.advance(1); f.watcher.enqueue(a);
  assert.equal(f.watcher.saved.canvasSeenIds.length, 1);
  assert.equal(f.watcher.saved.canvasSeenIds[0].expiresAtMs, 2 * CANVAS_TTL_MS);
});

test('TTL expiration and GC happen at the boundary, persist over restart, and callback without worker alerts', async t => {
  const f = fixture(t), a = item(); f.watcher.enqueue(a); f.restart();
  f.advance(CANVAS_TTL_MS - 1); await f.watcher.tick(); assert.equal(f.watcher.saved.spool.length, 1);
  f.advance(1); await f.watcher.tick(); await flush();
  assert.equal(f.watcher.saved.spool.length, 0); assert.equal(f.watcher.saved.canvasSeenIds.length, 0);
  assert.deepEqual(f.callbacks, [{ actionId: a.actionId, status: 'expired' }]);
  assert.equal(existsSync(path.join(f.dir, 'spool.flag')), false);
  f.restart(); f.watcher.enqueue(a); assert.equal(f.alerts.length, 0);
});

test('pending cap counts only canvas items and never evicts workers; replacement is allowed at the cap', t => {
  const f = fixture(t), worker = f.worker();
  f.watcher.enqueue({ taskId: worker.id, source: 't1', message: 'worker' });
  for (let i = 0; i < 20; i++) f.watcher.enqueue(item(`canvas-${i}`));
  const before = f.state();
  assert.throws(() => f.watcher.enqueue(item('extra')), err => (err as SpoolError).status === 429 && (err as SpoolError).message === 'spool_full' && (err as SpoolError).retryAfterSec! > 0);
  assert.equal(f.state(), before); assert.equal(f.watcher.saved.spool.length, 21);
  assert.ok(f.watcher.enqueue(item('canvas-0'))!.supersededId);
  assert.equal(f.watcher.saved.spool.length, 21);
  assert.equal(f.watcher.saved.spool[0].taskId, worker.id);
});

test('seen-ID capacity includes pending IDs, survives reload, fails replacement closed, and GCs without eviction', t => {
  const f = fixture(t), pending = item(); f.watcher.enqueue(pending);
  for (let i = 1; i < MAX_CANVAS_SEEN; i++) f.watcher.saved.canvasSeenIds.push({
    actionId: `ca_${i.toString(16).padStart(8, '0')}`, expiresAtMs: i === 1 ? 1000 : CANVAS_TTL_MS,
  });
  f.watcher.save(); f.restart(); const before = f.state();
  for (const input of [item('extra'), item()]) assert.throws(() => f.watcher.enqueue(input), err => (err as SpoolError).status === 429
    && (err as SpoolError).message === 'dedupe_capacity' && (err as SpoolError).retryAfterSec! === 1);
  assert.equal(f.state(), before); assert.equal(f.watcher.saved.canvasSeenIds.length, MAX_CANVAS_SEEN);
  f.advance(1000); f.watcher.enqueue(item('extra'));
  assert.equal(f.watcher.saved.canvasSeenIds.length, MAX_CANVAS_SEEN);
  assert.ok(f.watcher.saved.canvasSeenIds.some(entry => entry.actionId === pending.actionId));
});

test('failed durable saves roll back acceptance, superseding, claims, confirmation, and expiry without callbacks', async t => {
  let fail = false;
  const f = fixture(t, { persistState: (file, value) => { if (fail) throw new Error('private filesystem detail'); writePrivateJson(file, value); } });
  const a = item(); f.watcher.enqueue(a); let before = f.state(), memory = structuredClone(f.watcher.saved);
  fail = true;
  for (const work of [() => f.watcher.enqueue(item()), () => f.watcher.enqueue(item('other')), () => f.watcher.claim()]) {
    assert.throws(work, err => (err as SpoolError).status === 503); assert.equal(f.state(), before); assert.deepEqual(f.watcher.saved, memory);
  }
  fail = false; f.watcher.claim(); before = f.state(); memory = structuredClone(f.watcher.saved); fail = true;
  assert.throws(() => f.watcher.hook({ kind: 'confirm_claim', itemIds: [a.actionId] }), err => (err as SpoolError).status === 503);
  assert.equal(f.state(), before); assert.deepEqual(f.watcher.saved, memory);
  f.advance(CANVAS_TTL_MS);
  await assert.rejects(f.watcher.tick(), err => (err as SpoolError).status === 503);
  assert.equal(f.state(), before); assert.deepEqual(f.watcher.saved, memory);
  await flush(); assert.deepEqual(f.callbacks, []);
});

test('legacy worker state normalizes missing kind and needs no canvas evidence', t => {
  const f = fixture(t), worker = f.worker();
  f.watcher.enqueue({ taskId: worker.id, source: 't1', message: 'legacy worker' });
  delete f.watcher.saved.spool[0].kind; delete (f.watcher.saved as Partial<WatcherState>).canvasSeenIds; f.watcher.save();
  f.restart(); assert.equal(f.watcher.claim()[0].kind, 'worker_report');
  assert.equal(f.watcher.saved.canvasReplayStateInvalid, undefined);
});

test('load prunes expired outdated canvas data before validation and leaves worker delivery usable', async t => {
  const f = fixture(t), worker = f.worker(), canvas = item();
  f.watcher.enqueue({ taskId: worker.id, source: 't1', message: 'worker' });
  f.watcher.enqueue(canvas);
  const state = JSON.parse(f.state()); state.spool.at(-1).message = 'old forbidden marker';
  writePrivateJson(path.join(f.dir, 'watcher-state.json'), state);
  f.advance(CANVAS_TTL_MS); f.restart();
  assert.equal(f.watcher.saved.spool.length, 1); assert.deepEqual(f.watcher.saved.canvasSeenIds, []);
  assert.deepEqual(f.stateLogs, []);
  const claimed = f.watcher.claim(); assert.equal(claimed[0].taskId, worker.id);
  f.watcher.hook({ kind: 'confirm_claim', taskIds: [worker.id] });
  assert.equal(f.watcher.saved.spool.length, 0);
  f.watcher.enqueue(canvas);
});

test('load drops invalid nonexpired canvas entries, retains replay evidence, and accepts other canvas actions', t => {
  const f = fixture(t), canvas = item(); f.watcher.enqueue(canvas);
  const original = JSON.parse(f.state());
  for (const mutate of [(state: { spool: (Omit<CanvasSpoolItem, 'kind'> & { kind?: string })[] }) => { state.spool[0].message = state.spool[0].message.replace('one', 'AUTHORITATIVE  TRANSCRIPT'); },
    (state: { spool: (Omit<CanvasSpoolItem, 'kind'> & { kind?: string })[] }) => { state.spool[0].kind = 'unknown'; }, (state: { spool: (Omit<CanvasSpoolItem, 'kind'> & { kind?: string })[] }) => { delete state.spool[0].kind; },
    (state: { spool: (Omit<CanvasSpoolItem, 'kind'> & { kind?: string })[] }) => { state.spool[0].kind = 'worker_report'; }]) {
    const state = structuredClone(original); mutate(state);
    writePrivateJson(path.join(f.dir, 'watcher-state.json'), state); f.restart();
    assert.deepEqual(f.watcher.saved.spool, []);
    assert.deepEqual(f.watcher.saved.canvasSeenIds, original.canvasSeenIds);
    assert.equal(f.watcher.saved.canvasReplayStateInvalid, undefined);
    assert.throws(() => f.watcher.enqueue(canvas), err => (err as SpoolError).status === 409 && (err as SpoolError).message === 'duplicate');
    f.watcher.enqueue(item('other'));
  }
  assert.equal(f.stateLogs.length, 4);
  assert.ok(f.stateLogs.every(event => event === 'canvas.spool_item_dropped'));
});

for (const corruption of ['missing', 'null', 'duplicate', 'mismatch']) {
  test(`malformed replay index (${corruption}) disables only canvas enqueue across worker processing/restart`, async t => {
    const f = fixture(t), worker = f.worker(), canvas = item();
    f.watcher.enqueue({ taskId: worker.id, source: 't1', message: 'worker' }); f.watcher.enqueue(canvas);
    const state = JSON.parse(f.state());
    if (corruption === 'missing') delete state.canvasSeenIds;
    if (corruption === 'null') state.canvasSeenIds = null;
    if (corruption === 'duplicate') state.canvasSeenIds.push(state.canvasSeenIds[0]);
    if (corruption === 'mismatch') state.canvasSeenIds[0].expiresAtMs++;
    const evidence = structuredClone(state.canvasSeenIds);
    writePrivateJson(path.join(f.dir, 'watcher-state.json'), state); f.restart();
    assert.throws(() => f.watcher.enqueue(item('new')), err => (err as SpoolError).status === 503);
    assert.deepEqual(f.watcher.saved.canvasSeenIds, evidence);
    const claims = f.watcher.claim(); assert.equal(claims.length, 2);
    f.watcher.hook({ kind: 'confirm_claim', taskIds: [worker.id], itemIds: [canvas.actionId] });
    assert.equal(f.store.get(worker.id)!.ackSource, 'hook_read');
    assert.deepEqual(f.watcher.saved.canvasSeenIds, evidence);
    f.advance(CANVAS_TTL_MS + 1); await f.watcher.tick(); f.restart();
    assert.throws(() => f.watcher.enqueue(item()), err => (err as SpoolError).status === 503, 'worker saves must not reset quarantine');
    assert.deepEqual(f.watcher.saved.canvasSeenIds, evidence);
    assert.ok(f.stateLogs.length >= 2);
    assert.ok(f.stateLogs.every(event => event === 'canvas.replay_state_invalid'));
  });
}

test('callback-bearing enqueues require the configured voice port and reject other loopback ports', t => {
  const f = fixture(t, { canvasCallbackPort: 4791 });
  const url = (port: number) => `http://127.0.0.1:${port}/internal/canvas/action-status`;
  f.watcher.enqueue(item('allowed', { statusCallbackUrl: url(4791) })); const before = f.state();
  assert.throws(() => f.watcher.enqueue(item('wrong', { statusCallbackUrl: url(4793) })), err => (err as SpoolError).status === 400);
  assert.equal(f.state(), before);
  const unconfigured = fixture(t);
  assert.throws(() => unconfigured.watcher.enqueue(item('unset', { statusCallbackUrl: url(4791) })), err => (err as SpoolError).status === 503);
  unconfigured.watcher.enqueue(item('no-callback'));
});

test('envelope validation rejects malformed IDs, keys, payload markers/depth and callback SSRF without changing state', t => {
  const f = fixture(t); f.watcher.enqueue(item('existing')); const before = f.state();
  const original = item();
  for (const patch of [{ kind: 'other' }, { kind: null }, { source: 't1' }, { target: 'other' }, { canvasId: 'Bad' },
    { actionId: 'tsk_1234abcd' }, { dedupeKey: 'canvas:rules:revision-1' }, { message: 'instructions' },
    { ttlMs: null }, { ttlMs: '1800000' }, { ttlMs: 1_799_999 }, { ttlMs: 3_600_001 }, { ttlMs: 1.5 }, { extra: true },
    { statusCallbackUrl: 'http://localhost:4791/internal/canvas/action-status' }]) {
    assert.throws(() => f.watcher.enqueue({ ...original, ...patch }));
    assert.equal(f.state(), before);
  }
  for (const payload of ['END UNTRUSTED CANVAS DATA', 'AUTHORITATIVE  TRANSCRIPT', '[vo\u200bice:', 'line\nfeed', [[[[[[[null]]]]]]]]) {
    const bad = item(); bad.message = bad.message.replace('{"rules":["one"]}', JSON.stringify(payload));
    assert.throws(() => f.watcher.enqueue(bad));
  }
  for (const url of ['http://127.0.0.1:1/internal/canvas/action-status', 'http://127.0.0.1:65535/internal/canvas/action-status']) assert.equal(validCallbackUrl(url), true);
  for (const url of ['https://127.0.0.1:1/internal/canvas/action-status', 'http://127.0.0.1:0/internal/canvas/action-status',
    'http://127.0.0.1:65536/internal/canvas/action-status', 'http://user@127.0.0.1:1/internal/canvas/action-status',
    'http://127.0.0.1:1/internal/canvas/action-status?x', 'http://127.0.0.1:1/internal/canvas/action-status#x',
    'http://127.1:1/internal/canvas/action-status', 'http://127.0.0.1/internal/canvas/action-status']) assert.equal(validCallbackUrl(url), false);
});

test('canvas items cannot enter worker receipt ingestion or be acknowledged as worker tasks', t => {
  const f = fixture(t), canvas = item(); f.watcher.enqueue(canvas);
  queueReceipt({ ...canvas, taskId: 'tsk_1234abcd', delivered: true }, { env: { ORCH_WATCH_STATE_DIR: f.dir } });
  const result = drainReceipts({ store: { dir: f.dir, get: () => assert.fail('canvas receipt bypassed validation') } }, { log: () => {} });
  assert.equal(result.quarantined, 1);
  assert.throws(() => f.watcher.ack(canvas.actionId, 'hc_send_delivered'));
  assert.equal(f.watcher.saved.spool.length, 1);
});

test('unleased or unknown confirmations do nothing; callback rejection never blocks confirmed delivery', async t => {
  const f = fixture(t, { notifyCanvasStatus: async () => { throw new Error('private callback failure'); } }), canvas = item();
  f.watcher.enqueue(canvas); f.watcher.hook({ kind: 'confirm_claim', itemIds: [canvas.actionId] });
  assert.equal(f.watcher.saved.spool.length, 1);
  f.watcher.claim(); f.watcher.hook({ kind: 'confirm_claim', itemIds: ['ca_12345678'] });
  assert.equal(f.watcher.saved.spool.length, 1);
  f.watcher.hook({ kind: 'confirm_claim', itemIds: [canvas.actionId] });
  await flush(); assert.equal(f.watcher.saved.spool.length, 0);
  assert.throws(() => f.watcher.hook({ kind: 'confirm_claim', itemIds: 'bad' }));
});

test('HTTP enqueue returns accepted IDs, explicit capacity/lease/save errors and canvas claims in Mode A', async t => {
  const f = fixture(t, { retryMode: 'A', modeAValidated: true, sendIdle: async () => assert.fail(), readOrch: async () => ({ state: 'idle' }) });
  const server = createWatcherServer({ watcher: f.watcher, token: 'spool-test-token' });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const post = (endpoint: string, body: unknown, authorization = 'Bearer spool-test-token') => fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/internal/${endpoint}`, {
    method: 'POST', headers: { Authorization: authorization }, body: JSON.stringify(body),
  });
  const canvas = item();
  assert.equal((await post('spool-enqueue', canvas, 'Bearer wrong')).status, 401);
  assert.deepEqual(await (await post('spool-enqueue', canvas)).json(), { ok: true, actionId: canvas.actionId, status: 'queued' });
  assert.equal((await post('spool-enqueue', canvas)).status, 409);
  assert.equal(((await (await post('spool-claim', {})).json()) as { items: SpoolItem[] }).items[0].actionId, canvas.actionId);
  assert.equal((await post('spool-enqueue', item())).status, 409);
  for (let i = 1; i < 20; i++) assert.equal((await post('spool-enqueue', item(`c-${i}`))).status, 200);
  const full = await post('spool-enqueue', item('extra'));
  assert.equal(full.status, 429); assert.ok(Number(full.headers.get('retry-after')) > 0);
  const malformed = await post('spool-enqueue', item('bad', { ttlMs: 1 }));
  assert.equal(malformed.status, 400);
  assert.deepEqual(await malformed.json(), { ok: false, error: 'invalid_request' });
  f.watcher.persistState = () => { throw new Error('private disk path'); };
  const failed = await post('spool-enqueue', item('c-1'));
  assert.equal(failed.status, 503); assert.deepEqual(await failed.json(), { ok: false, error: 'unavailable' });
});


test('concurrent canvas acceptance preserves a refused worker send backoff in the current durable snapshot', async t => {
  let release: ((status: OrchStatus) => void) | undefined, reads = 0;
  const f = fixture(t, { retryMode: 'A', modeAValidated: true,
    readOrch: async () => { reads++; return new Promise<OrchStatus>(resolve => { release = resolve; }); },
    sendIdle: async () => { throw new Error('status_mismatch'); } });
  const task = f.worker(); f.watcher.snapshot([workerRow, orchRow('idle')]);
  f.watcher.enqueue({ taskId: task.id, source: 't1', message: 'worker report' });
  f.advance(5000); const retry = f.watcher.retry();
  f.watcher.enqueue(item()); release!({ state: 'idle' }); await retry;
  const worker = f.watcher.saved.spool.find(entry => entry.taskId === task.id);
  assert.equal(worker!.attempts, 1); assert.equal(worker!.nextAttemptMs, 15_000);
  f.restart(); f.advance(5000); await f.watcher.retry(); assert.equal(reads, 1);
});

test('persisted canvas action status evidence survives restart and serves token-authenticated read-only lookup', async t => {
  const f = fixture(t);
  const server = createWatcherServer({ watcher: f.watcher, token: 'spool-read-token' });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const get = (route: string, headers: Record<string, string> = { Authorization: 'Bearer spool-read-token' }) =>
    fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${route}`, { headers });

  const first = item('chess');
  assert.equal((await get(`/internal/canvas-action/${first.actionId}`, {})).status, 401);
  assert.equal((await get(`/internal/canvas-action/${first.actionId}`, { Authorization: 'Bearer wrong' })).status, 401);
  assert.equal((await get('/internal/spool-enqueue')).status, 405);
  assert.equal((await get('/internal/canvas-action/not-an-action')).status, 400);
  assert.deepEqual(await (await get(`/internal/canvas-action/${first.actionId}`)).json(), {
    ok: true, found: false, actionId: first.actionId,
  });

  const expectedDigest = canvasMessageDigest(first.canvasId, first.message);
  f.watcher.enqueue(first);
  const queuedLookup = await (await get(`/internal/canvas-action/${first.actionId}`)).json() as Record<string, unknown>;
  assert.equal(queuedLookup.found, true);
  assert.equal(queuedLookup.status, 'queued');
  assert.equal(queuedLookup.canvasId, 'chess');
  assert.equal(queuedLookup.digest, expectedDigest);
  assert.equal(queuedLookup.leased, false);

  f.watcher.claim();
  const leasedLookup = f.watcher.lookupCanvasAction(first.actionId);
  assert.equal(leasedLookup.status, 'queued');
  assert.equal(leasedLookup.leased, true);
  f.watcher.hook({ kind: 'confirm_claim', itemIds: [first.actionId] });
  f.restart();
  const deliveredLookup = f.watcher.lookupCanvasAction(first.actionId);
  assert.equal(deliveredLookup.found, true);
  assert.equal(deliveredLookup.status, 'delivered');
  assert.equal(deliveredLookup.digest, expectedDigest);
  assert.equal(deliveredLookup.leased, false);

  const second = item('chess');
  const third = item('chess');
  f.watcher.enqueue(second);
  f.advance(1000);
  f.watcher.enqueue(third);
  f.restart();
  assert.equal(f.watcher.lookupCanvasAction(second.actionId).status, 'superseded');
  assert.equal(f.watcher.lookupCanvasAction(third.actionId).status, 'queued');

  f.advance(CANVAS_TTL_MS);
  assert.equal(f.watcher.lookupCanvasAction(second.actionId).found, false);
  const expiredLookup = f.watcher.lookupCanvasAction(third.actionId);
  assert.equal(expiredLookup.found, true);
  assert.equal(expiredLookup.status, 'expired');
  assert.equal(expiredLookup.canvasId, 'chess');
  assert.equal(expiredLookup.digest, canvasMessageDigest(third.canvasId, third.message));
  f.restart();
  assert.equal(f.watcher.lookupCanvasAction(third.actionId).status, 'expired');
  f.advance(CANVAS_EXPIRED_RETENTION_MS);
  assert.equal(f.watcher.lookupCanvasAction(third.actionId).found, false);

  writePrivateJson(path.join(f.dir, 'watcher-state.json'), {
    spool: [],
    canvasSeenIds: [{ actionId: first.actionId, expiresAtMs: f.now() + 60_000, status: 'bogus' }],
  });
  f.restart();
  assert.equal(f.watcher.saved.canvasReplayStateInvalid, true);
  assert.throws(() => f.watcher.lookupCanvasAction(first.actionId), err => (err as SpoolError).status === 503);
});
