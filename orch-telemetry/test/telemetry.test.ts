import type { TerminalRow, WatcherTelemetry } from '../src/types.ts';
interface WireAttribute { key: string; value: { stringValue?: string; intValue?: string; doubleValue?: number; boolValue?: boolean } }
interface WireValue {
  traceId: string;
  parentSpanId: string;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: WireAttribute[];
  body?: { stringValue?: string };
  sum: { dataPoints: WireValue[] };
}
interface CapturedRecord { type: string; name: string; value: WireValue }
import type { TestContext } from 'node:test';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync, utimesSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { orchLifecycleScenario } from '../../observability/orch-scenarios.ts';
import { TaskStore } from '../src/task-store.ts';
import { HcWatcher } from '../src/hc-watcher.ts';
import { classifierRule } from '../src/classifier.ts';
import { makeHookRecord, sanitizeHookRecord } from '../src/hook-record.ts';
import { createWatcherTelemetry } from '../src/telemetry.ts';
import { ORCH_SAFE_ATTRIBUTE_KEYS, METRIC_IDENTIFIER_KEYS } from '../../observability/safe-attributes.ts';

async function sink(t: TestContext) {
  const records: CapturedRecord[] = [], server = http.createServer((req, res) => {
    let text = ''; req.on('data', data => { text += data; }); req.on('end', () => {
      const body = JSON.parse(text);
      for (const group of body.resourceSpans ?? []) for (const scope of group.scopeSpans ?? []) for (const span of scope.spans) records.push({ type: 'span', name: span.name, value: span });
      for (const group of body.resourceLogs ?? []) for (const scope of group.scopeLogs ?? []) for (const log of scope.logRecords) records.push({ type: 'log', name: attrs(log)['event.name'] as string, value: log });
      for (const group of body.resourceMetrics ?? []) for (const scope of group.scopeMetrics ?? []) for (const metric of scope.metrics) records.push({ type: 'counter', name: metric.name, value: metric });
      res.end('{}');
    });
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { records, env: { OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${(server.address() as AddressInfo).port}` } };
}
const attrs = (record: Pick<WireValue, 'attributes'>) => Object.fromEntries((record!.attributes ?? []).map(({ key, value }) => [key, value.stringValue ?? value.intValue ?? value.doubleValue ?? value.boolValue]));

test('real watcher/hook path exports bounded task stages, exclusive work totals, dialogs and safe metadata', async t => {
  const receiver = await sink(t), fixture = await orchLifecycleScenario(receiver.env); t.after(fixture.cleanup);
  const spans = receiver.records.filter(record => record.type === 'span' && attrs(record.value)['task.id'] === fixture.task.id);
  assert.deepEqual(spans.map(record => record.name).sort(), ['task.blocked', 'task.handoff', 'task.work']);
  for (const span of spans) { assert.equal(span.value.traceId, fixture.task.traceId); assert.equal(span.value.parentSpanId, fixture.task.rootSpanId); }
  const work = spans.find(record => record.name === 'task.work')!.value;
  assert.equal(BigInt(work.startTimeUnixNano), BigInt(fixture.epoch) * 1_000_000n);
  assert.equal(BigInt(work.endTimeUnixNano), BigInt(fixture.epoch + 120_000) * 1_000_000n);
  assert.equal(attrs(work)['task.work_ms'], 40_000);
  const finished = receiver.records.filter(record => record.name === 'task.finished'); assert.equal(finished.length, 1);
  const summary = attrs(finished[0].value);
  assert.equal(summary['task.work_ms'], 40_000); assert.equal(summary['task.blocked_ms'], 80_000);
  assert.equal(summary['task.handoff_wait_ms'], 140_000); assert.equal(summary.duration_ms, 270_000);
  const names = new Set(receiver.records.map(record => record.name));
  for (const name of ['orch.permission_denied', 'orch.dialog.open', 'orch.dialog.heartbeat', 'orch.dialog.closed', 'orch.dialog',
    'task.blocked.heartbeat', 'task.report_unacked.heartbeat', 'watcher.heartbeat', 'alert.fired', 'alert.resolved',
    'hc.send_refused', 'hc.spool', 'orch.compact.start', 'orch.compact.end', 'orch.subagent.start', 'orch.subagent.end',
    'orch.process.start', 'orch.process.exit', 'orch.session.start', 'orch.session.end', 'orch.tool_failure']) assert.ok(names.has(name), name);
  const denied = attrs(receiver.records.find(record => record.name === 'orch.permission_denied')!.value);
  assert.equal(denied['orch.classifier_rule'], 'data_exfiltration'); assert.equal(denied.tool_name_safe, 'mcp_other'); assert.equal(denied.tool_use_id, 'toolu-probe');
  const wire = JSON.stringify(receiver.records); for (const forbidden of ['PRIVATE_', 'mcp__custom__foo', fixture.task.reportPath, 'compact_summary', 'tool_input']) assert.ok(!wire.includes(forbidden), forbidden);
  assert.ok(receiver.records.filter(record => record.type === 'log').every(record => !record.value.body?.stringValue));
  const statePoints = receiver.records.filter(record => record.name === 'orch.state.seconds').flatMap(record => record.value.sum.dataPoints);
  assert.ok(statePoints.some(point => attrs(point)['orch.state'] === 'unknown' && attrs(point)['worker.harness'] === 'opencode'));
  assert.ok(statePoints.every(point => point.attributes.every(attr => ['orch.state', 'worker.harness', 'console.role'].includes(attr.key) && !METRIC_IDENTIFIER_KEYS.includes(attr.key))));
  fixture.setClock(300_000); await fixture.watcher.tick(); await fixture.telemetry.flush();
  assert.equal(receiver.records.filter(record => record.name === 'task.finished').length, 1);
});

for (const persistent of [true, false]) test(`${persistent ? 'persistent' : 'fresh'} idle worker starts work after registration and handoff only after real work`, async t => {
  const receiver = await sink(t), dir = mkdtempSync(path.join(os.tmpdir(), 'orch-idle-registration-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const epoch = 1_700_000_000_000; let clock = epoch;
  const now = () => clock, store = new TaskStore(dir, { now }), telemetry = createWatcherTelemetry({ env: receiver.env });
  t.after(() => telemetry.close());
  const watcher = new HcWatcher({ store, now, telemetry, router: { reconcile: async () => {} }, readScreen: async () => 'progress' });
  const row = { address: 't1', state: 'live', turn: 0, labels: { role: 'implementation' }, status: { app: 'codex', state: 'idle' } };
  const step = async (offset: number) => {
    clock = epoch + offset; watcher.snapshot([structuredClone(row)]); watcher.observeLiveness(); await watcher.tick(); await telemetry.flush();
  };
  if (persistent) await step(0);
  const task = store.create({ terminal: 't1', role: 'implementation', harness: 'codex', reportPath: path.join(dir, 'report.md') });
  await step(0); await step(2000);
  assert.equal(receiver.records.filter(record => record.type === 'span').length, 0);
  assert.equal(receiver.records.filter(record => record.name === 'task.report_unacked.heartbeat').length, 0);
  row.status.state = 'working'; await step(3000); await step(63_000);
  assert.equal(receiver.records.filter(record => record.type === 'span').length, 0);
  assert.equal(receiver.records.filter(record => record.name === 'task.report_unacked.heartbeat').length, 0);
  clock = epoch + 603_000; writeFileSync(task.reportPath, 'report'); utimesSync(task.reportPath, new Date(clock), new Date(clock));
  row.status.state = 'done'; await step(603_000);
  clock = epoch + 608_000; watcher.ack(task.id, 'hc_send_delivered');
  clock = epoch + 609_000; store.update(task.id, value => { value.closed = true; value.outcome = 'shipped'; });
  await step(609_000); await step(670_000);
  const spans = receiver.records.filter(record => record.type === 'span');
  assert.deepEqual(spans.map(record => record.name).sort(), ['task.handoff', 'task.work']);
  for (const [name, start, end] of [['task.work', 3000, 603_000], ['task.handoff', 603_000, 608_000]] as [string, number, number][]) {
    const span = spans.find(record => record.name === name)!.value;
    assert.equal(BigInt(span.startTimeUnixNano), BigInt(epoch + start) * 1_000_000n);
    assert.equal(BigInt(span.endTimeUnixNano), BigInt(epoch + end) * 1_000_000n);
    assert.equal(attrs(span).duration_ms, end - start);
    assert.equal(span.traceId, task.traceId); assert.equal(span.parentSpanId, task.rootSpanId);
  }
  assert.equal(attrs(spans.find(record => record.name === 'task.work')!.value)['task.work_ms'], 600_000);
  const finished = receiver.records.filter(record => record.name === 'task.finished'); assert.equal(finished.length, 1);
  const summary = attrs(finished[0].value);
  assert.equal(summary['task.work_ms'], 600_000); assert.equal(summary['task.blocked_ms'], 0);
  assert.equal(summary['task.handoff_wait_ms'], 5000); assert.equal(summary.duration_ms, 609_000);
  assert.equal(receiver.records.filter(record => record.name === 'task.report_unacked.heartbeat').length, 0);
});

for (const [pause, restart] of [['idle', false], ['done', false], ['idle', true]] as [string, boolean][]) {
  test(`resumed work discards an unreported ${pause} handoff${restart ? ' across restart' : ''}`, async t => {
    const receiver = await sink(t), dir = mkdtempSync(path.join(os.tmpdir(), 'orch-multi-round-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const epoch = 1_700_000_000_000; let clock = epoch;
    const now = () => clock, store = new TaskStore(dir, { now }), telemetry = createWatcherTelemetry({ env: receiver.env });
    t.after(() => telemetry.close());
    const options = { store, now, telemetry, router: { reconcile: async () => {} }, readScreen: async () => 'progress' };
    let watcher = new HcWatcher(options);
    const row = { address: 't1', state: 'live', turn: 0, labels: { role: 'implementation' }, status: { app: 'codex', state: 'working' } };
    const task = store.create({ terminal: 't1', role: 'implementation', harness: 'codex', reportPath: path.join(dir, 'report.md') });
    const step = async (offset: number, state: string) => {
      clock = epoch + offset; row.status.state = state;
      watcher.snapshot([structuredClone(row)]); watcher.observeLiveness(); await watcher.tick();
    };
    await step(0, 'working');
    for (let ms = 10_000; ms < 600_000; ms += 10_000) await step(ms, 'working');
    await step(600_000, pause);
    for (let ms = 610_000; ms < 660_000; ms += 10_000) {
      if (restart && ms === 630_000) watcher = new HcWatcher(options);
      await step(ms, pause);
    }
    row.turn++; await step(660_000, 'working');
    for (let ms = 670_000; ms < 1_260_000; ms += 10_000) await step(ms, 'working');
    await telemetry.flush();
    assert.equal(receiver.records.filter(record => record.name === 'task.handoff').length, 0);
    assert.equal(receiver.records.filter(record => record.name === 'task.report_unacked.heartbeat').length, 0);
    clock = epoch + 1_260_000; writeFileSync(task.reportPath, 'report'); utimesSync(task.reportPath, new Date(clock), new Date(clock));
    await step(1_260_000, 'done');
    clock = epoch + 1_265_000; watcher.ack(task.id, 'hc_send_delivered');
    clock = epoch + 1_266_000; store.update(task.id, value => { value.closed = true; value.outcome = 'shipped'; });
    await step(1_266_000, 'done'); await step(1_326_000, 'done'); await telemetry.flush();
    const spans = receiver.records.filter(record => record.type === 'span');
    assert.deepEqual(spans.map(record => record.name).sort(), ['task.handoff', 'task.work', 'task.work']);
    const expected: [string, number, number][] = [['task.work', 0, 600_000], ['task.work', 660_000, 1_260_000], ['task.handoff', 1_260_000, 1_265_000]];
    for (const [index, [name, start, end]] of expected.entries()) {
      const span = spans[index].value;
      assert.equal(spans[index].name, name);
      assert.equal(BigInt(span.startTimeUnixNano), BigInt(epoch + start) * 1_000_000n);
      assert.equal(BigInt(span.endTimeUnixNano), BigInt(epoch + end) * 1_000_000n);
      assert.equal(attrs(span).duration_ms, end - start);
      assert.equal(span.traceId, task.traceId); assert.equal(span.parentSpanId, task.rootSpanId);
      if (name === 'task.work') assert.equal(attrs(span)['task.work_ms'], 600_000);
    }
    const finished = receiver.records.filter(record => record.name === 'task.finished'); assert.equal(finished.length, 1);
    const summary = attrs(finished[0].value);
    assert.equal(summary['task.work_ms'], 1_200_000); assert.equal(summary['task.blocked_ms'], 0);
    assert.equal(summary['task.handoff_wait_ms'], 5000); assert.equal(summary.duration_ms, 1_266_000);
    assert.equal(receiver.records.filter(record => record.name === 'task.report_unacked.heartbeat').length, 0);
  });
}

test('new work round ignores the old acknowledged report and restart does not duplicate completed stages', async t => {
  const receiver = await sink(t), dir = mkdtempSync(path.join(os.tmpdir(), 'orch-round-test-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  let clock = 1_700_000_000_000; const now = () => clock, store = new TaskStore(dir, { now }), telemetry = createWatcherTelemetry({ env: receiver.env }); t.after(() => telemetry.close());
  const task = store.create({ terminal: 't1', role: 'implementation', harness: 'codex', reportPath: path.join(dir, 'report.md') });
  const options = { store, now, telemetry, router: { reconcile: async () => {} }, readScreen: async () => 'progress' };
  let watcher = new HcWatcher(options), row = { address: 't1', state: 'live', turn: 0, labels: { role: 'implementation' }, status: { app: 'codex', state: 'working' } };
  watcher.snapshot([row]); await watcher.tick(); clock += 20_000;
  writeFileSync(task.reportPath, 'report'); utimesSync(task.reportPath, new Date(clock), new Date(clock)); row.status.state = 'done'; watcher.snapshot([row]); await watcher.tick();
  clock += 20_000; watcher.ack(task.id, 'hc_send_delivered');
  clock += 20_000; row.status.state = 'working'; row.turn++; watcher.snapshot([row]); await watcher.tick(); await telemetry.flush();
  assert.equal(receiver.records.filter(record => record.name === 'task.work' && attrs(record.value)['task.id'] === task.id).length, 1);
  watcher = new HcWatcher(options); watcher.snapshot([row]); await watcher.tick(); clock += 20_000;
  row.status.state = 'done'; watcher.snapshot([row]); await watcher.tick(); await telemetry.flush();
  const work = receiver.records.filter(record => record.name === 'task.work' && attrs(record.value)['task.id'] === task.id);
  assert.equal(work.length, 2); assert.ok(Number(attrs(work[1].value).duration_ms) >= 20_000);
  await watcher.tick(); await telemetry.flush(); assert.equal(receiver.records.filter(record => record.name === 'task.work').length, 2);
});

test('classifiers and hook receiver project only closed enums and opaque IDs', () => {
  for (const [reason, rule] of [['destructive delete', 'destructive_action'], ['undermining oversight', 'undermining_oversight'],
    ['data exfiltration', 'data_exfiltration'], ['infrastructure mutation', 'infra_mutation'], ['no verdict', 'no_verdict'],
    ['classifier unavailable', 'classifier_unavailable'], ['something else', 'other']]) assert.equal(classifierRule(reason), rule);
  const record = makeHookRecord({ hook_event_name: 'PermissionDenied', tool_name: 'mcp__custom__foo', tool_use_id: 'toolu-probe',
    session_id: '/tmp/PRIVATE_SESSION', reason: 'delete PRIVATE_REASON', tool_input: { secret: 'PRIVATE_ARGUMENT' } }, { HC_TERMINAL_ID: 't1' });
  assert.equal(record!.attributes['orch.classifier_rule'], 'destructive_action'); assert.equal(record!.attributes.tool_name_safe, 'mcp_other');
  assert.equal(record!.attributes['orch.session_id'], undefined); assert.ok(!JSON.stringify(record).includes('PRIVATE_'));
  const clean = sanitizeHookRecord({ ...record, attributes: { ...record!.attributes, error_class: 'PRIVATE_ERROR', model: 'PRIVATE_MODEL', prompt: 'PRIVATE_PROMPT' } });
  assert.equal(clean!.attributes.error_class, 'permission_denied'); assert.ok(!JSON.stringify(clean).includes('PRIVATE_'));
  assert.ok(Object.keys(clean!.attributes).every(key => ORCH_SAFE_ATTRIBUTE_KEYS.includes(key)));
  assert.equal(makeHookRecord({ hook_event_name: 'unsupported', tool_input: 'PRIVATE_INPUT' }), null);
  for (const id of ['toolu-probe_1', '_toolu', 'toolu.probe', 'toolu:probe', 'x'.repeat(129), '/tmp/private']) {
    const expected = /^[A-Za-z0-9_-]{1,128}$/.test(id) ? id : undefined;
    assert.equal(makeHookRecord({ hook_event_name: 'PermissionDenied', tool_use_id: id })!.attributes.tool_use_id, expected);
    assert.equal(sanitizeHookRecord({ kind: 'telemetry_hook', event: 'PostToolUseFailure', attributes: { tool_use_id: id } })!.attributes.tool_use_id, expected);
  }
});

test('hook CLI is silent and fail-open on malformed input or an unavailable watcher', async () => {
  const script = new URL('../src/hook-emit.ts', import.meta.url).pathname;
  for (const value of ['{', JSON.stringify({ hook_event_name: 'PermissionDenied', reason: 'PRIVATE_REASON' })]) {
    const child = await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
      const childProcess = execFile(process.execPath, [script], { encoding: 'utf8', timeout: 3000, env: { ...process.env, ORCH_WATCH_PORT: '0' } }, (error, stdout, stderr) => error ? reject(error) : resolve({ stdout, stderr }));
      childProcess.stdin!.end(value);
    });
    assert.equal(child.stdout, ''); assert.equal(child.stderr, '');
  }
});

test('real captured unknown startup exports only a closed dialog kind and unknown state time', async t => {
  const receiver = await sink(t), dir = mkdtempSync(path.join(os.tmpdir(), 'orch-startup-wire-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  let clock = 1_700_000_000_000; const now = () => clock, store = new TaskStore(dir, { now }), telemetry = createWatcherTelemetry({ env: receiver.env }); t.after(() => telemetry.close());
  const capture = readFileSync(new URL('./fixtures/codex-0.173-trust.txt', import.meta.url), 'utf8'); let screen = capture;
  const watcher = new HcWatcher({ store, telemetry, now, router: { reconcile: async () => {} }, readScreen: async () => screen });
  const row = { address: 't1', state: 'live', labels: { role: 'implementation' }, status: null as TerminalRow['status'], foreground: { argv: ['codex'] } };
  watcher.snapshot([row]); watcher.observeLiveness(); await watcher.tick(); clock += 60_000; watcher.observeLiveness(); await watcher.tick();
  screen = 'ready for a brief'; clock += 20_000; row.status = { app: 'codex', state: 'working' }; watcher.snapshot([row]); await watcher.tick(); await telemetry.flush();
  const opened = receiver.records.find(record => record.name === 'orch.dialog.open'); assert.equal(attrs(opened!.value)['orch.dialog_kind'], 'trust_prompt');
  assert.ok(receiver.records.some(record => record.name === 'orch.dialog.closed'));
  const state = receiver.records.filter(record => record.name === 'orch.state.seconds').flatMap(record => record.value.sum.dataPoints);
  assert.ok(state.some(point => attrs(point)['orch.state'] === 'unknown' && attrs(point)['worker.harness'] === 'codex'));
  const wire = JSON.stringify(receiver.records); for (const text of ['Trust this folder?', 'Trust and continue', '/tmp/example-project']) assert.ok(!wire.includes(text));
});

test('telemetry failure cannot turn a delivered worker report into a failed business acknowledgement', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'orch-telemetry-failure-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new TaskStore(dir), task = store.create({ terminal: 't1', role: 'implementation', harness: 'codex', reportPath: path.join(dir, 'report.md') });
  const logs: Parameters<WatcherTelemetry['log']>[] = [], watcher = new HcWatcher({ store, router: { reconcile: async () => {} }, telemetry: { log: (...args) => logs.push(args), count() {} } });
  watcher.enqueue({ taskId: task.id, source: 't1', message: 'report ready' });
  watcher.lifecycle.syncTask = () => { throw new Error('PRIVATE_TELEMETRY_DETAIL'); };
  const delivered = watcher.ack(task.id, 'hc_send_delivered');
  assert.equal(delivered.ackSource, 'hc_send_delivered'); assert.equal(watcher.saved.spool.length, 0);
  assert.ok(logs.some(([name]) => name === 'watcher.telemetry_failed')); assert.ok(!JSON.stringify(logs).includes('PRIVATE_'));
});

test('out-of-order subagent stop does not leave a later start counted as live', t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'orch-agent-order-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new TaskStore(dir), watcher = new HcWatcher({ store, router: { reconcile: async () => {} } });
  for (const event of ['SubagentStop', 'SubagentStart']) watcher.hook(makeHookRecord({ hook_event_name: event, session_id: 'session-probe', agent_id: 'agent-probe' }));
  assert.equal(watcher.lifecycle.state.agents.length, 0);
});

test('launcher example preserves target status while telemetry is unavailable', async () => {
  const launcher = new URL('../examples/run-with-telemetry.example.sh', import.meta.url).pathname;
  const result = await new Promise<{ code: string | number; stdout: string; stderr: string }>(resolve => execFile('bash', [launcher, process.execPath, '-e', 'process.exit(7)'], {
    encoding: 'utf8', timeout: 4000, env: { ...process.env, ORCH_NODE_BIN: process.execPath,
      ORCH_HOOK_EMITTER: new URL('../src/hook-emit.ts', import.meta.url).pathname, ORCH_WATCH_PORT: '0' },
  }, (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr })));
  assert.equal(result.code, 7); assert.equal(result.stdout, ''); assert.equal(result.stderr, '');
});

test('hook emitter loads zero SDK packages, even when exporting sanitized records through an injected client', async () => {
  const source = `import { createRequire } from 'node:module';
import { emitHook } from ${JSON.stringify(new URL('../src/hook-emit.ts', import.meta.url).href)};
await emitHook({hook_event_name:'PermissionDenied',reason:'data exfiltration',tool_input:{secret:'PRIVATE'}},{post:async()=>({ok:true})});
const require=createRequire(import.meta.url);process.stdout.write(JSON.stringify(Object.keys(require.cache).filter(file=>file.includes('@opentelemetry'))));`;
  const result = await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => execFile(process.execPath, ['--input-type=module', '-e', source], {
    encoding: 'utf8', timeout: 3000,
  }, (error, stdout, stderr) => error ? reject(error) : resolve({ stdout, stderr })));
  assert.deepEqual(JSON.parse(result.stdout), []); assert.equal(result.stderr, '');
});


test('malformed telemetry-only state cannot stop watcher startup or business delivery', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'orch-state-recovery-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new TaskStore(dir), task = store.create({ terminal: 't1', role: 'implementation', harness: 'codex', reportPath: path.join(dir, 'report.md') });
  for (const state of [null, 'bad state', { actors: [null, { address: '/tmp/PRIVATE', dialog: 'bad' }] }]) {
    writeFileSync(path.join(dir, 'telemetry-state.json'), JSON.stringify(state), { mode: 0o600 });
    const watcher = new HcWatcher({ store, router: { reconcile: async () => {} } });
    watcher.enqueue({ taskId: task.id, source: 't1', message: 'report ready' });
    assert.equal(watcher.ack(task.id, 'hc_send_delivered').ackSource, 'hc_send_delivered');
  }
});

test('disconnected snapshots do not infer process exits; connected disappearance still does', t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'orch-process-disconnect-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const logs: string[] = [], watcher = new HcWatcher({ store: new TaskStore(dir), router: { reconcile: async () => {} },
    telemetry: { log: name => logs.push(name), count() {}, span() {} } });
  watcher.hook(makeHookRecord({ hook_event_name: 'ProcessStart' }, { HC_TERMINAL_ID: 't1', ORCH_PROCESS_INSTANCE_ID: 'process-probe' }));
  watcher.observeLiveness(); watcher.snapshot([{ address: 't1', state: 'live', labels: { role: 'implementation' }, status: { app: 'claude-code', state: 'idle' } }]);
  watcher.disconnect(); watcher.snapshot([]);
  assert.equal(logs.filter(name => name === 'orch.process.exit').length, 0);
  watcher.observeLiveness(); watcher.snapshot([]); watcher.snapshot([]);
  assert.equal(logs.filter(name => name === 'orch.process.exit').length, 1);
});

for (const evidence of ['report', 'pending']) test(`${evidence} evidence opens handoff without inventing an unobserved work round`, async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'orch-unobserved-round-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const epoch = 1_700_000_000_000; let clock = epoch;
  const logs: { name: string; attrs?: Record<string, unknown> }[] = [], spans: { name: string; start: number; end: number }[] = [], store = new TaskStore(dir, { now: () => clock });
  const watcher = new HcWatcher({ store, now: () => clock, router: { reconcile: async () => {} }, readScreen: async () => 'progress',
    telemetry: { log: (name, attrs) => logs.push({ name, attrs }), count() {}, span: (name, start, end) => spans.push({ name, start, end }) } });
  watcher.snapshot([{ address: 't1', state: 'live', labels: { role: 'implementation' }, status: { app: 'codex', state: 'working' } }]);
  const task = store.create({ terminal: 't1', role: 'implementation', harness: 'codex', reportPath: path.join(dir, 'report.md') });
  clock += 60_000; await watcher.tick();
  assert.equal(spans.length, 0); assert.equal(logs.filter(record => record.name === 'task.report_unacked.heartbeat').length, 0);
  if (evidence === 'report') {
    writeFileSync(task.reportPath, 'report'); utimesSync(task.reportPath, new Date(clock), new Date(clock));
    await watcher.tick();
  } else {
    store.update(task.id, value => { value.pendingSinceMs = clock; }); await watcher.tick();
  }
  clock += 5000; watcher.ack(task.id, 'hc_send_delivered');
  store.update(task.id, value => { value.closed = true; }); await watcher.tick(); await watcher.tick();
  assert.deepEqual(spans, [{ name: 'task.handoff', start: epoch + 60_000, end: epoch + 65_000 }]);
  const finished = logs.filter(record => record.name === 'task.finished'); assert.equal(finished.length, 1);
  assert.equal(finished[0].attrs!['task.work_ms'], 0); assert.equal(finished[0].attrs!['task.handoff_wait_ms'], 5000);
});
