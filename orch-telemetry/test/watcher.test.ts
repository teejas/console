import type { WatcherOptions } from '../src/hc-watcher.ts';
import type { Alert, TodoitSink, VoiceNotice, TerminalRow, WatcherTelemetry } from '../src/types.ts';
import type { TestContext } from 'node:test';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, statSync, utimesSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TaskStore, readPrivateJson } from '../src/task-store.ts';
import { HcWatcher } from '../src/hc-watcher.ts';
import { AlertRouter } from '../src/alert-router.ts';
import { STARTUP_WINDOW_MAX_MS, harnessOf, startupDialog, screenHash } from '../src/screen.ts';
import { checkPinnedStrings } from '../scripts/check-codex-strings.ts';

const capture = readFileSync(new URL('./fixtures/codex-0.173-trust.txt', import.meta.url), 'utf8');
function fixture(t: TestContext, options: Partial<WatcherOptions> = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'orch-watcher-test-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  let clock = 1_700_000_000_000;
  const now = () => clock, store = new TaskStore(dir, { now });
  const calls: { add: Alert[]; update: [string, string][]; complete: string[]; osc: string[]; voice: VoiceNotice[]; telemetry: [string, unknown?, unknown?][]; reads: string[] } = { add: [], update: [], complete: [], osc: [], voice: [], telemetry: [], reads: [] };
  const todoit: TodoitSink = { open: async alert => { calls.add.push(structuredClone(alert)); return { id: `row${calls.add.length}`, owned: true }; },
    find: async () => null, update: async (...args) => { calls.update.push(args); }, complete: async id => { calls.complete.push(id); } };
  const router = new AlertRouter({ dir, todoit, osc: value => calls.osc.push(value), notify: async notice => calls.voice.push(notice) });
  let screens = new Map<string, string>();
  const watcherOptions: WatcherOptions = { store, router, now, readScreen: async address => { calls.reads.push(address); return screens.get(address) ?? 'static'; },
    telemetry: { log: (...args) => calls.telemetry.push(args), count: (...args) => calls.telemetry.push(args) }, ...options };
  let watcher = new HcWatcher(watcherOptions);
  const row = (address = 't1', state: string | null = null, role = 'implementation', harness = 'codex'): TerminalRow & { name: string; turn: number; labels: Record<string, string> } => ({ address, name: address,
    state: 'live', turn: 0, labels: { role }, status: state === null ? null : { app: harness, state }, foreground: { argv: [harness] }, argv: [harness] });
  let rows: TerminalRow[] = [];
  const snapshot = (...values: TerminalRow[]) => { rows = structuredClone(values); watcher.snapshot(rows); watcher.observeLiveness(); };
  const advance = async (ms: number, { connected = true } = {}) => {
    for (let elapsed = 0; elapsed < ms; elapsed += Math.min(20_000, ms - elapsed)) {
      clock += Math.min(20_000, ms - elapsed);
      if (connected) watcher.observeLiveness();
      await watcher.tick();
    }
  };
  const register = (terminal = 't1', harness = 'codex') => store.create({ terminal, harness, role: 'implementation', reportPath: path.join(dir, `${terminal.replaceAll('/', '_')}.md`) });
  const report = (id: string) => {
    const task = store.get(id)!; writeFileSync(task.reportPath, 'Report complete'); utimesSync(task.reportPath, new Date(clock), new Date(clock));
  };
  return { dir, store, calls, row, snapshot, advance, register, report, screens, now, todoit, router,
    get watcher() { return watcher; }, restart() { watcher = new HcWatcher(watcherOptions); watcher.snapshot(rows); watcher.observeLiveness(); } };
}

for (const withTask of [true, false]) test(`static null startup alerts by 140 seconds, task=${withTask}`, async t => {
  const f = fixture(t, { startupWithoutTask: ['codex'] });
  if (withTask) f.register();
  const worker = f.row(); f.snapshot(worker);
  await f.watcher.tick(); await f.advance(140_000);
  assert.equal(f.calls.add.length, 1); assert.equal(f.calls.add[0].kind, 'worker_blocked');
  assert.equal(f.calls.voice[0].text, 't1 has not started after launch');
  assert.ok(f.calls.telemetry.some(call => call[0] === 'orch.state.seconds' && (call[2] as Record<string, unknown>)['orch.state'] === 'unknown' && (call[2] as Record<string, unknown>)['worker.harness'] === 'codex'));
  worker.status = { app: 'codex', state: 'working' }; f.screens.set('t1', 'new output'); f.snapshot(worker);
  await f.advance(20_000); assert.equal(f.calls.complete.length, 1);
});

test('NB1: primed Codex and Claude waiting for a brief never fire generic startup alarms by default', async t => {
  const f = fixture(t); f.snapshot(f.row(), f.row('t2', null, 'planning', 'claude'));
  await f.watcher.tick(); await f.advance(3_600_000);
  assert.equal(f.calls.add.length, 0);
  const count = f.calls.reads.length; await f.advance(60_000); assert.equal(f.calls.reads.length, count);
});

test('real captured trust screen, sanitized key and fixed sinks, no screen telemetry', async t => {
  const f = fixture(t), worker = f.row('laptop/t5z'); worker.name = 'Build worker';
  f.screens.set(worker.address, capture); f.snapshot(worker); await f.advance(20_000);
  assert.equal(f.calls.add.length, 1);
  assert.equal(f.calls.add[0].title, 'decide: unblock Build worker');
  assert.match(f.calls.add[0].key, /^worker_blocked:laptop_t5z:\d+$/);
  assert.equal(f.calls.voice[0].text, 'Build worker is stuck on a startup prompt');
  assert.ok(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/.test(f.calls.voice[0].key));
  const surfaces = JSON.stringify([f.calls.add, f.calls.voice, f.calls.osc, f.calls.telemetry]);
  for (const forbidden of ['Trust this folder?', 'Trust and continue', '/tmp/example-project']) assert.ok(!surfaces.includes(forbidden));
  worker.status = { state: 'blocked', app: 'codex' }; f.snapshot(worker); await f.advance(240_000);
  assert.equal(f.calls.add.length, 1); assert.equal(f.calls.voice.length, 1);
  assert.equal(f.calls.osc.filter(x => x.startsWith('\x1b]9;')).length, 1);
});

test('matcher handles boxed capture and rejects scrollback, wrong harness and Codex approval prose', () => {
  assert.equal(startupDialog(capture.split('\n').map(line => `│ ${line} │`).join('\n'), 'codex'), 'trust_prompt');
  assert.equal(startupDialog(capture + '\n' + Array(13).fill('later output').join('\n'), 'codex'), null);
  assert.equal(startupDialog(capture, 'opencode'), null); assert.equal(startupDialog(capture, 'claude'), null);
  assert.equal(startupDialog('Would you like to run the following command?\n1. Yes, proceed', 'codex'), null);
  assert.equal(startupDialog('Do you want to proceed?\n❯ 1. Yes', 'claude'), 'confirm_prompt');
  assert.equal(startupDialog('Quick safety check: is this a project you created or one you trust?\n❯ 1. Yes, I trust this folder', 'claude'), 'trust_prompt');
  assert.equal(checkPinnedStrings(Buffer.from('Would you like to run the following command? Yes, proceed')), false);
  assert.equal(checkPinnedStrings(Buffer.from(capture)), true);
});

test('canonical harness resolution across actual direct and wrapper launch shapes', async t => {
  const f = fixture(t);
  const shapes = [
    { argv: ['codex'], foreground: { argv: ['codex'] } },
    { argv: ['zsh', '-ic', 'exec codex --no-daemon'], foreground: { argv: ['codex'] } },
    { argv: ['sh', '-c', '<wrapper>', 'sh', 'claude', 'prompt mentioning codex'], foreground: { argv: ['claude'], name: '2.1.323' } },
    { argv: ['/bin/zsh', '-lic', '<wrapper>', 'zsh', '-li'], foreground: { argv: ['/example/bin/codex'] } },
    { argv: ['zsh', 'prompt mentioning codex'], foreground: { argv: ['zsh'] } },
  ];
  for (const [i, shape] of shapes.entries()) {
    const row = { ...f.row(`t${i + 1}`), ...shape };
    assert.equal(harnessOf(row), ['codex', 'codex', 'claude', 'codex', 'shell'][i]);
    f.screens.set(row.address, capture);
  }
  assert.equal(harnessOf({ ...f.row(), status: { app: 'claude-code' } }), 'claude');
  assert.equal(harnessOf(f.row(), { harness: 'opencode' }), 'opencode');
  const wrapped = { ...f.row(), ...shapes[1] }; f.snapshot(wrapped); await f.advance(20_000);
  assert.equal(f.calls.add[0].kind, 'worker_blocked');
});

test('label arrival begins startup window; restart re-arms an old static launch', async t => {
  const f = fixture(t, { startupWithoutTask: ['codex'] }), worker = f.row(); worker.labels = {};
  f.snapshot(worker); await f.advance(3_600_000); worker.labels.role = 'implementation'; f.snapshot(worker);
  f.screens.set('t1', capture); await f.advance(20_000); assert.equal(f.calls.add.length, 1);
  f.restart(); await f.advance(20_000); assert.equal(f.calls.add.length, 1, 'persisted episode must not duplicate');
});

for (const withTask of [true, false]) test(`watcher restart catches already old trust/static launch task=${withTask}`, async t => {
  const f = fixture(t, { startupWithoutTask: ['codex'] });
  if (withTask) { f.register('t1', 'codex'); f.register('t2', 'codex'); }
  f.snapshot(f.row('t1'), f.row('t2'));
  const steps = Math.floor(STARTUP_WINDOW_MAX_MS / 100_000) + 1;
  for (let step = 0; step < steps; step++) {
    f.screens.set('t1', `boot ${step}`); f.screens.set('t2', `boot ${step}`);
    await f.advance(100_000);
  }
  f.screens.set('t1', capture); f.screens.set('t2', 'static');
  await f.advance(140_000);
  assert.equal(f.calls.add.length, 0);
  f.restart();
  await f.watcher.tick();
  assert.equal(f.calls.add.length, 1);
  assert.equal(f.calls.add[0].terminal, 't1');
  assert.equal(f.calls.add[0].kind, 'worker_blocked');
  assert.equal(f.calls.voice[0].text, 't1 is stuck on a startup prompt');
  await f.advance(140_000);
  assert.equal(f.calls.add.length, 2);
  assert.equal(f.calls.add[1].terminal, 't2');
  assert.equal(f.calls.add[1].kind, 'worker_blocked');
  assert.equal(f.calls.voice[1].text, 't2 has not started after launch');
});

test('negative fixtures: idle opencode, shell, orchestrator, servers, secretary, known working text', async t => {
  const f = fixture(t);
  const rows = [f.row('t1', null, 'planning', 'opencode'), f.row('t2', null, 'implementation', 'shell'),
    f.row('t3', 'blocked', 'orchestrator', 'claude'), f.row('t4', 'blocked', 'server'),
    f.row('t5', 'blocked', 'secretary'), f.row('t6', 'working')];
  for (const row of rows) f.screens.set(row.address, capture);
  f.snapshot(...rows); await f.watcher.tick(); await f.advance(3_600_000);
  assert.equal(f.calls.add.length, 0); assert.equal(f.calls.reads.length, 0);
  assert.ok(f.calls.telemetry.some(call => (call[2] as Record<string, unknown> | undefined)?.['worker.harness'] === 'opencode' && (call[2] as Record<string, unknown> | undefined)?.['orch.state'] === 'unknown'));
});

test('opencode quoting trust strings never matches startup; unreported active task stalls at 15min', async t => {
  const f = fixture(t); f.register('t1', 'opencode'); f.screens.set('t1', capture + '\nDo you want to proceed?\n1. Yes, I trust this folder');
  f.snapshot(f.row('t1', null, 'planning', 'opencode')); await f.watcher.tick(); await f.advance(880_000);
  assert.equal(f.calls.add.length, 0); await f.advance(20_000);
  assert.equal(f.calls.add.length, 1); assert.equal(f.calls.add[0].kind, 'stalled_run_no_output');
  f.screens.set('t1', 'new output'); await f.advance(20_000); assert.equal(f.calls.complete.length, 1);
});

test('quiet shell active task stalls at 10min; idle/done/finished never stall', async t => {
  const quiet = ['idle', 'done', 'finished'];
  const active = fixture(t);
  for (let i = 0; i < quiet.length; i++) active.register(`t${i + 1}`, 'shell');
  active.snapshot(...quiet.map((_, i) => active.row(`t${i + 1}`, null, 'implementation', 'shell')));
  await active.watcher.tick(); await active.advance(600_000);
  assert.equal(active.calls.add.length, quiet.length);
  assert.ok(active.calls.add.every(alert => alert.kind === 'stalled_run_no_output'));
  assert.equal(active.calls.complete.length, 0);
  active.snapshot(...quiet.map((state, i) => active.row(`t${i + 1}`, state, 'implementation', 'shell')));
  await active.watcher.tick();
  assert.equal(active.calls.complete.length, quiet.length);
  await active.advance(600_000);
  assert.equal(active.calls.add.length, quiet.length);
  const fresh = fixture(t);
  for (let i = 0; i < quiet.length; i++) fresh.register(`t${i + 1}`, 'shell');
  fresh.snapshot(...quiet.map((state, i) => fresh.row(`t${i + 1}`, state, 'implementation', 'shell')));
  await fresh.watcher.tick(); await fresh.advance(620_000);
  assert.ok(fresh.calls.reads.length >= quiet.length);
  assert.equal(fresh.calls.add.length, 0);
});

test('working to blocked permission gets one row at 3min, no voice and no stall at 20min', async t => {
  const f = fixture(t); f.register('t1', 'claude'); const worker = f.row('t1', 'working', 'implementation', 'claude');
  f.snapshot(worker); await f.watcher.tick(); worker.status!.state = 'blocked'; f.snapshot(worker);
  f.screens.set('t1', 'Do you want to proceed?\n❯ 1. Yes'); await f.watcher.tick(); await f.advance(180_000);
  assert.equal(f.calls.add.length, 1); await f.advance(1_020_000);
  assert.equal(f.calls.add.length, 1); assert.equal(f.calls.voice.length, 0);
});

test('five-hour two-worker flapping-dialog replay keeps frozen incident through partial drain', async t => {
  const f = fixture(t), orch = f.row('t9', 'blocked', 'orchestrator', 'claude'); orch.name = 'orch';
  const a = f.register('t1'), b = f.register('t2');
  f.snapshot(orch, f.row('t1', 'done'), f.row('t2', 'done')); await f.advance(1_800_000);
  assert.equal(f.calls.add.length, 0, 'standalone dialog must not alert');
  f.report(a.id); await f.watcher.tick(); await f.advance(120_000);
  assert.equal(f.calls.add.length, 1); const frozen = f.calls.add[0].key;
  f.report(b.id); await f.watcher.tick(); assert.equal(f.calls.add.length, 1);
  assert.equal(f.calls.voice.length, 0);
  for (let i = 0; i < 4; i++) {
    orch.status!.state = 'working'; orch.turn++; f.snapshot(orch, f.row('t1', 'done'), f.row('t2', 'done'));
    await f.advance(1_800_000);
    orch.status!.state = 'blocked'; f.snapshot(orch, f.row('t1', 'done'), f.row('t2', 'done')); await f.advance(1_800_000);
  }
  f.watcher.ack(a.id, 'hook_read'); await f.watcher.tick();
  assert.equal(f.calls.complete.length, 0); assert.equal(f.calls.add.length, 1);
  assert.equal(f.watcher.saved.activeOrchBlockedIncident!.key, frozen);
  f.restart(); await f.advance(3_600_000);
  assert.equal(f.calls.add.length, 1); assert.equal(f.calls.complete.length, 0);
  f.watcher.ack(b.id, 'explicit_or_followup'); await f.watcher.tick();
  assert.equal(f.calls.complete.length, 1); assert.equal(f.calls.osc.filter(value => value.startsWith('\x1b]9;')).length, 1);
  assert.ok(f.calls.update.some(([, title]) => title.includes('2 pending')));
  assert.ok(f.calls.update.some(([, title]) => title.includes('1 pending')));
});

test('clean delivery, nonblocked turn fallback and cosmetic rewrite do not re-arm; new fix turn does', async t => {
  const f = fixture(t), task = f.register(), worker = f.row('t1', 'done'), orch = f.row('t9', 'idle', 'orchestrator', 'claude'); orch.name = 'orch';
  f.snapshot(worker, orch); f.report(task.id); await f.watcher.tick(); f.watcher.ack(task.id, 'hc_send_delivered');
  await f.advance(1000); f.report(task.id); await f.watcher.tick(); await f.advance(300_000);
  assert.equal(f.calls.add.length, 0); assert.equal(f.store.get(task.id)!.pendingSinceMs, null);
  worker.status!.state = 'working'; worker.turn++; f.snapshot(worker, orch); await f.advance(1000);
  f.report(task.id); worker.status!.state = 'done'; f.snapshot(worker, orch); await f.watcher.tick(); await f.advance(300_000);
  assert.equal(f.calls.add.length, 1); orch.turn++; f.snapshot(worker, orch); await f.watcher.tick();
  assert.equal(f.store.get(task.id)!.ackSource, 'orch_turn_advanced'); assert.equal(f.calls.complete.length, 1);
  f.watcher.ack(task.id, 'terminal_closed', true); await f.advance(1000); f.report(task.id); await f.advance(300_000);
  assert.equal(f.calls.add.length, 1);
});

test('heartbeat stops on hung hc stream even while watcher ticks', async t => {
  const f = fixture(t); f.snapshot(f.row()); await f.watcher.tick();
  const file = path.join(f.dir, 'watcher-heartbeat.json'), first = readPrivateJson<{ updated_at_ms: number }>(file)!.updated_at_ms;
  await f.advance(240_000, { connected: false }); assert.equal(readPrivateJson<{ updated_at_ms: number }>(file)!.updated_at_ms, first);
  assert.equal(statSync(file).mode & 0o777, 0o600);
});

test('Mode B never sends, leased hook claims survive failed hook and explicit ack clears spool', async t => {
  let sends = 0; const f = fixture(t, { sendIdle: async () => sends++, readOrch: async () => ({ state: 'idle' }) });
  const task = f.register(), orch = f.row('t9', 'idle', 'orchestrator', 'claude'); orch.name = 'orch';
  f.snapshot(f.row('t1', 'done'), orch);
  f.watcher.enqueue({ taskId: task.id, source: 't1', message: 'read local report' });
  await f.advance(10_000); assert.equal(sends, 0);
  assert.equal(f.watcher.claim().length, 1); assert.equal(f.watcher.claim().length, 0);
  f.restart(); await f.advance(40_000); assert.equal(f.watcher.claim().length, 1);
  f.watcher.hook({ kind: 'confirm_claim', taskIds: [task.id] }); assert.equal(f.watcher.saved.spool.length, 0);
});

test('Mode A is probe-gated, waits 5s, and requeues refusal using bounded backoff', async t => {
  const empty = fixture(t); assert.throws(() => new HcWatcher({ store: empty.store, router: empty.router, retryMode: 'A' }), /probe/);
  let sends = 0;
  const f = fixture(t, { retryMode: 'A', modeAValidated: true, sendIdle: async () => { if (++sends < 3) throw new Error('status_mismatch'); },
    readOrch: async () => ({ state: 'idle', dialog: false }) });
  const task = f.register(), orch = f.row('t9', 'idle', 'orchestrator', 'claude'); orch.name = 'orch';
  f.snapshot(f.row('t1', 'done'), orch); f.watcher.enqueue({ taskId: task.id, source: 't1', message: 'report' });
  await f.advance(4000); assert.equal(sends, 0); await f.advance(1000); assert.equal(sends, 1);
  await f.advance(10_000); assert.equal(sends, 2); await f.advance(30_000); assert.equal(sends, 3);
  assert.equal(f.watcher.saved.spool.length, 0);
});

test('private task IDs, parent trace, permissions, and normalized spinner hashing', t => {
  const f = fixture(t), a = f.register();
  const b = f.store.create({ terminal: 't2', harness: 'claude', role: 'pr-review', reportPath: path.join(f.dir, 'review.md'), parentTaskId: a.id });
  assert.match(a.id, /^tsk_[a-f0-9]{8}$/); assert.match(a.branchHash, /^br_[a-f0-9]{12}$/);
  assert.equal(a.traceId, b.traceId); assert.equal(statSync(f.store.file(a.id)).mode & 0o777, 0o600);
  assert.equal(statSync(f.dir).mode & 0o777, 0o700); assert.throws(() => f.store.file('../outside'));
  assert.equal(screenHash('⠋ running 12s'), screenHash('⠙ running 13s'));
});


test('a matched startup prompt clears on screen advance even if the harness remains unknown', async t => {
  const f = fixture(t); f.screens.set('t1', capture); f.snapshot(f.row()); await f.advance(20_000);
  assert.equal(f.calls.add.length, 1);
  f.screens.set('t1', 'ready for the first task'); await f.advance(20_000);
  assert.equal(f.calls.complete.length, 1); await f.advance(180_000); assert.equal(f.calls.add.length, 1);
});

test('closed task hashes cannot produce a stall during a later unassigned working turn', async t => {
  const f = fixture(t), task = f.register(); f.snapshot(f.row('t1', 'working')); await f.watcher.tick();
  f.store.update(task.id, task => { task.closed = true; }); await f.advance(1_000_000);
  assert.equal(f.calls.add.length, 0); assert.equal(f.watcher.workers.get('t1')!.hash, null);
});

test('unspooled pending reports raise the local flag so gated Read hooks can still acknowledge them', async t => {
  const f = fixture(t), task = f.register(); f.snapshot(f.row('t1', 'done')); f.report(task.id); await f.watcher.tick();
  const flag = path.join(f.dir, 'spool.flag'); assert.equal(f.watcher.saved.spool.length, 0); assert.ok(existsSync(flag));
  f.watcher.hook({ kind: 'read_report', path: task.reportPath }); assert.equal(existsSync(flag), false);
});
