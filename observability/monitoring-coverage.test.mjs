import { createTelemetry } from '../voice/src/telemetry.ts';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import {
  alertsPath, checkAlertProducers, checkCompleteness, checkDowngrades, checkSchema, enumerateAll, enumerateCloudWorkerRoutes, enumerateEvents,
  enumerateExecutor, enumerateExports, enumerateVoiceRoutes, enumerateInboxStates, loadBaseManifest, manifestPath, repoRoot,
  resolveVoiceFile, run, startReceiver, verifyCovered, scenarios,
} from './monitoring-coverage.mjs';

const manifest = JSON.parse(readFileSync(path.join(repoRoot, manifestPath), 'utf8'));
const serverSrc = readFileSync(path.join(repoRoot, 'voice/src/server.mjs'), 'utf8');
const canvasSrc = readFileSync(path.join(repoRoot, 'voice/src/canvas.mjs'), 'utf8');
const executor = enumerateExecutor();

test('full run passes: schema, completeness, downgrade ratchet and covered emission', async () => {
  const result = await run();
  assert.deepEqual(result.errors, []);
  assert.equal(result.total, result.enumerated);
  assert.ok(result.covered > 0);
});

test('every voice HTTP route is enumerated with its method', () => {
  const ids = enumerateVoiceRoutes(serverSrc, canvasSrc).map(r => `${r.method} ${r.route}`).sort();
  assert.deepEqual(ids, [
    'GET /', 'GET /api/assets/events', 'GET /api/assets/version', 'GET /api/canvas',
    'GET /api/canvas/events', 'GET /api/health', 'GET /api/history', 'GET /api/inbox',
    'GET /api/session/:id/status', 'GET /api/settings', 'GET /api/todoit', 'GET /internal/canvas',
    'POST /api/canvas/:id/action', 'POST /api/canvas/open', 'POST /api/canvas/state', 'POST /api/client-event', 'POST /api/orch/message', 'POST /api/session', 'POST /api/session/:id/close', 'POST /api/session/:id/mic-state', 'POST /api/settings',
    'POST /internal/canvas/action-status', 'POST /internal/canvas/close', 'POST /internal/canvas/navigate', 'POST /internal/canvas/render', 'POST /internal/canvas/set-data', 'POST /internal/canvas/wait',
    'POST /internal/escalation-result',
    'POST /internal/hook/ack', 'POST /internal/hook/claim', 'POST /internal/hook/register', 'POST /internal/hook/state', 'POST /internal/hook/stop', 'POST /internal/notice',
    'POST /internal/question', 'POST /internal/question/:qid/wait',
  ].sort());
});

test('a new voice route without a manifest entry fails completeness', () => {
  const changed = serverSrc.replace("'/api/health': 'GET',", "'/api/health': 'GET', '/api/debug': 'GET',");
  assert.notEqual(changed, serverSrc);
  const errors = checkCompleteness(enumerateAll({ executor, sources: { 'voice/src/server.mjs': changed } }), manifest);
  assert.deepEqual(errors, ['missing manifest entry: voice.http.GET /api/debug (voice/src/server.mjs)']);
});

test('new delivery transitions, executor states and stale entries fail completeness', () => {
  const bridge = readFileSync(path.join(repoRoot, 'voice/src/bridge.mjs'), 'utf8')
    .replace("this.record('sent', active.requestId);", "this.record('sent', active.requestId); this.record('acknowledged', active.requestId);");
  const points = enumerateAll({ executor: { ...executor, states: [...executor.states, 'paused'] },
    sources: { 'voice/src/bridge.mjs': bridge } });
  const extra = { ...manifest, entries: [...manifest.entries, { ...manifest.entries[0], id: 'voice.http.GET /gone' }] };
  assert.deepEqual(checkCompleteness(points, extra).sort(), [
    'missing manifest entry: executor.state.paused (executors/contract.py)',
    'missing manifest entry: voice.delivery.acknowledged (voice/src/bridge.mjs)',
    'stale manifest entry (not found in code): voice.http.GET /gone',
  ]);
});

test('event enumeration reads ternary record() arguments', () => {
  assert.deepEqual(enumerateEvents("record(ok ? 'a.closed' : 'a.unconfirmed', id); log({ event: 'b' });"),
    ['a.closed', 'a.unconfirmed', 'b']);
  assert.ok(enumerateEvents(serverSrc).includes('session.close_unconfirmed'));
});

test('cloud worker routes are enumerated per handler method', () => {
  const src = readFileSync(path.join(repoRoot, 'cloud-worker/server.py'), 'utf8');
  assert.deepEqual(enumerateCloudWorkerRoutes(src), [{ method: 'GET', route: '/ping' }, { method: 'POST', route: '/invocations' }]);
});

test('executor states and phases come from the real Python classes', () => {
  assert.deepEqual(executor.states, ['queued', 'starting', 'running', 'blocked', 'outcome_unknown', 'succeeded', 'failed',
    'timed_out', 'rate_limited', 'cancelled']);
  assert.deepEqual(executor.phases, ['cancel', 'cleanup', 'collect', 'start', 'status', 'stream']);
});

test('covered entries fail when the code path emits nothing', async () => {
  const receiver = await startReceiver();
  try {
    const covered = manifest.entries.filter(e => e.status === 'covered');
    const silent = await verifyCovered(manifest, { env: {}, received: receiver.received, waitMs: 300 });
    assert.equal(silent.length, covered.length);
    for (const r of silent) assert.equal(r.ok, false, r.id);
    const wrong = { ...manifest, entries: covered.map(e => ({ ...e, signal: { ...e.signal, name: 'never.emitted' } })) };
    const misnamed = await verifyCovered(wrong, { env: { OTEL_EXPORTER_OTLP_ENDPOINT: receiver.endpoint },
      received: receiver.received, waitMs: 300 });
    for (const r of misnamed) assert.equal(r.ok, false, r.id);
  } finally { await receiver.close(); }
});

test('schema rejects dishonest entries', () => {
  const pending = manifest.entries.find(e => e.status === 'pending');
  const covered = manifest.entries.find(e => e.status === 'covered');
  const bad = { version: 1, entries: [
    { ...pending, id: 'a', reason: '' },
    { ...pending, id: 'b', scenario: 'telemetry-span' },
    { ...covered, id: 'c', scenario: 'no-such-scenario' },
    { ...covered, id: 'd', signal: undefined },
    { ...covered, id: 'd' },
    { ...pending, id: 'e', status: 'partial' },
    { id: 'f', component: 'c', kind: 'k', source: 's', status: 'exempt', reason: 'short' },
    { id: 'g', component: 'c', kind: 'k', source: 's', status: 'exempt', reason: 'valid long exempt reason', signal: { type: 'log', name: 'x' } },
  ] };
  assert.deepEqual(checkSchema(bad), [
    'entry "a": pending needs a reason',
    'entry "b": pending must not claim a scenario or signal; use target',
    'entry "c": covered needs a known scenario',
    'entry "d": covered needs signal {type, name}',
    'entry "d": duplicate id',
    'entry "e": status must be covered, pending, or exempt',
    'entry "f": exempt needs a reason',
    'entry "g": exempt must not claim a scenario, signal, or target',
  ]);
  assert.deepEqual(checkSchema(manifest), []);
});

test('covered-to-pending/exempt downgrades and covered removals fail unless acknowledged', () => {
  const points = enumerateAll({ executor });
  const id = manifest.entries.find(e => e.status === 'covered').id;
  const downgraded = { ...manifest, entries: manifest.entries.map(e => e.id === id
    ? { id, component: e.component, kind: e.kind, source: e.source, status: 'pending', reason: 'temporarily unwired' } : e) };
  assert.deepEqual(checkDowngrades(manifest, downgraded, points), [`downgrade covered -> pending: ${id}`]);
  const exempted = { ...manifest, entries: manifest.entries.map(e => e.id === id
    ? { id, component: e.component, kind: e.kind, source: e.source, status: 'exempt', reason: 'trying to bypass ratchet' } : e) };
  assert.deepEqual(checkDowngrades(manifest, exempted, points), [`downgrade covered -> exempt: ${id}`]);
  const removed = { ...manifest, entries: manifest.entries.filter(e => e.id !== id) };
  assert.deepEqual(checkDowngrades(manifest, removed, points), [`covered entry removed while code still exists: ${id}`]);
  const acknowledged = { ...downgraded, allowed_downgrades: [{ id, reason: 'exporter replaced; tracked separately' }] };
  assert.deepEqual(checkDowngrades(manifest, acknowledged, points), []);
  assert.deepEqual(checkDowngrades(null, downgraded, points), []);
});

test('baseline loading fails closed on bad refs and malformed manifests', () => {
  /** @param {Record<string, string | null>} files @param {string[]} commits */
  const fakeGit = (commits, files) => (/** @type {string[]} */ args) => {
    if (args[0] === 'rev-parse') { if (commits.includes(args[3].replace('^{commit}', ''))) return 'sha'; throw new Error('bad ref'); }
    const text = files[args[args.length - 1]];
    if (text == null) throw new Error('missing');
    return text;
  };
  const key = `base:${manifestPath}`;
  assert.throws(() => loadBaseManifest({ MONITORING_BASE_REF: 'no-such-ref' }, fakeGit([], {})), /does not resolve to a commit/);
  assert.throws(() => loadBaseManifest({ MONITORING_BASE_REF: 'no-such-ref-for-real' }), /does not resolve to a commit/);
  assert.throws(() => loadBaseManifest({ MONITORING_BASE_REF: 'base' }, fakeGit(['base'], { [key]: '{not json' })), /not valid JSON/);
  assert.throws(() => loadBaseManifest({ MONITORING_BASE_REF: 'base' }, fakeGit(['base'], { [key]: '{"version":2}' })), /malformed/);
  const absent = loadBaseManifest({ MONITORING_BASE_REF: 'base' }, fakeGit(['base'], {}));
  assert.equal(absent.manifest, null);
  assert.match(absent.note, /first addition/);
  const zero = loadBaseManifest({ MONITORING_BASE_REF: '0'.repeat(40) }, fakeGit([], {}));
  assert.match(zero.note, /all-zero/);
  assert.throws(() => loadBaseManifest({ MONITORING_BASE_REF: '0'.repeat(39) }, fakeGit([], {})), /does not resolve/);
  const ok = loadBaseManifest({ MONITORING_BASE_REF: 'base' }, fakeGit(['base'], { [key]: JSON.stringify(manifest) }));
  assert.equal(ok.manifest?.entries.length, manifest.entries.length);
  const unset = loadBaseManifest({}, fakeGit([], {}));
  assert.match(unset.note, /unset/);
});


test('new hook and delegated canvas routes must be declared', () => {
  const server = serverSrc.replace("'/internal/hook/claim',", "'/internal/hook/debug', '/internal/hook/claim',");
  const canvas = canvasSrc.replace("'/internal/canvas/render':", "'/internal/canvas/debug': { run: () => {} }, '/internal/canvas/render':");
  assert.notEqual(server, serverSrc);
  assert.notEqual(canvas, canvasSrc);
  const errors = checkCompleteness(enumerateAll({ executor, sources: {
    'voice/src/server.mjs': server, 'voice/src/canvas.mjs': canvas,
  } }), manifest);
  assert.deepEqual(errors.sort(), [
    'missing manifest entry: voice.http.POST /internal/canvas/debug (voice/src/canvas.mjs)',
    'missing manifest entry: voice.http.POST /internal/hook/debug (voice/src/server.mjs)',
  ]);
});

test('durable inbox states and settings events are enumerated and ratcheted', () => {
  const inbox = readFileSync(path.join(repoRoot, 'voice/src/inbox.mjs'), 'utf8');
  assert.deepEqual(enumerateInboxStates(inbox), ['acked', 'answered', 'delivered', 'expired', 'pending', 'withdrawn']);
  const settings = readFileSync(path.join(repoRoot, 'voice/src/settings.mjs'), 'utf8');
  assert.deepEqual(enumerateEvents(settings), ['settings.changed', 'settings.rejected']);
  const points = enumerateAll({ executor, sources: {
    'voice/src/inbox.mjs': `${inbox}\ninbox.transition(id, 'paused');`,
    'voice/src/settings.mjs': `${settings}\nlog({ event: 'settings.saved' });`,
  } });
  assert.deepEqual(checkCompleteness(points, manifest).sort(), [
    'missing manifest entry: voice.inbox.state.paused (voice/src/inbox.mjs)',
    'missing manifest entry: voice.settings.settings.saved (voice/src/settings.mjs)',
  ]);
});


for (const outcome of ['answered', 'delivered', 'superseded', 'failed', 'timed_out']) {
  test(`the real bridge lifecycle emits a request span with outcome ${outcome}`, async () => {
    const receiver = await startReceiver();
    const scenario = `voice-request-${outcome.replace('_', '-')}`;
    const point = manifest.entries.find(entry => entry.id === 'voice.delivery.request.finished');
    try {
      const results = await verifyCovered({ ...manifest, entries: [{ ...point, scenario,
        signal: { type: 'span', name: 'voice.request', attributes: { 'event.name': outcome } },
      }] }, { env: { OTEL_EXPORTER_OTLP_ENDPOINT: receiver.endpoint }, received: receiver.received });
      assert.deepEqual(results.map(result => result.ok), [true]);
      assert.equal(receiver.received.filter(signal => signal.type === 'span').length, 1);
    } finally { await receiver.close(); }
  });
}

test('the real Stop hook joins the request at the HTTP endpoint, and the assertion requires that join', async () => {
  const receiver = await startReceiver();
  const point = manifest.entries.find(entry => entry.id === 'voice.hook.stopVoiceReply');
  try {
    const results = await verifyCovered({ ...manifest, entries: [point] }, {
      env: { OTEL_EXPORTER_OTLP_ENDPOINT: receiver.endpoint }, received: receiver.received,
    });
    assert.deepEqual(results.map(result => result.ok), [true]);
    const wrongJoin = { ...point, signal: { ...point.signal, attributes: { 'orch.session_id': 'wrong-session' } } };
    const missing = await verifyCovered({ ...manifest, entries: [wrongJoin] }, {
      env: { OTEL_EXPORTER_OTLP_ENDPOINT: receiver.endpoint }, received: receiver.received, waitMs: 100,
    });
    assert.equal(missing[0].ok, false);
  } finally { await receiver.close(); }
});

test('the real late-reply endpoint emits a child span in the stored request trace', async () => {
  const receiver = await startReceiver();
  const point = manifest.entries.find(entry => entry.id === 'voice.session.hook_late_accepted');
  try {
    const results = await verifyCovered({ ...manifest, entries: [point] }, {
      env: { OTEL_EXPORTER_OTLP_ENDPOINT: receiver.endpoint }, received: receiver.received,
    });
    assert.equal(results[0].ok, true);
    const original = receiver.received.find(signal => signal.name === 'voice.request').record;
    const reply = receiver.received.find(signal => signal.name === 'voice.reply').record;
    assert.equal(reply.traceId, original.traceId); assert.equal(reply.parentSpanId, original.spanId);
    const transcript = receiver.received.find(signal => signal.type === 'log' && signal.name === 'voice.transcript');
    assert.equal(transcript.record.body.stringValue, 'Fake request.');
    const metadata = structuredClone(receiver.received);
    for (const signal of metadata) if (signal.type === 'log' && signal.name === 'voice.transcript') signal.record.body = { stringValue: '' };
    const wire = JSON.stringify(metadata);
    for (const text of ['Fake request.', 'Fake answer.', 'fake-monitoring-api-key', 'fake-monitoring-hook-token']) {
      assert.equal(wire.includes(text), false);
    }
  } finally { await receiver.close(); }
});


test('new literal watcher logs and counters are source-enumerated even without a registry edit', () => {
  const source = readFileSync(path.join(repoRoot, 'orch-telemetry/src/lifecycle.mjs'), 'utf8');
  const points = enumerateAll({ executor, sources: { 'orch-telemetry/src/lifecycle.mjs': source + "\nthis.log('new.orch.log'); this.effect('counter', 'new.orch.counter', {});\n" } });
  const errors = checkCompleteness(points, manifest);
  assert.ok(errors.some(error => error.includes('orch.log.new.orch.log')));
  assert.ok(errors.some(error => error.includes('orch.counter.new.orch.counter')));
});

test('grouped scenarios execute once and still fail a missing signal rather than borrowing evidence', async t => {
  const receiver = await startReceiver(); t.after(() => receiver.close()); let runs = 0;
  t.mock.method(scenarios, 'telemetry-log', async env => {
    runs++; const telemetry = createTelemetry({ env }); telemetry.log('group.proven.log'); telemetry.counter('group.proven.counter'); await telemetry.flush();
    return () => telemetry.close();
  });
  /** @param {string} id @param {'log' | 'counter'} type @param {string} name @returns {import('./monitoring-coverage.mjs').Entry} */
  const entry = (id, type, name) => ({ id, component: 'test', kind: 'test', source: 'test', status: 'covered', scenario: 'telemetry-log', signal: { type, name } });
  const entries = [entry('group.log', 'log', 'group.proven.log'), entry('group.counter', 'counter', 'group.proven.counter'),
    entry('group.missing', 'log', 'group.missing.log')];
  const results = await verifyCovered({ version: 1, entries }, { env: { OTEL_EXPORTER_OTLP_ENDPOINT: receiver.endpoint }, received: receiver.received, waitMs: 30 });
  assert.equal(runs, 1); assert.deepEqual(results.map(result => result.ok), [true, true, false]);
});

test('resolveVoiceFile prefers .ts over .mjs and respects test source overrides', () => {
  assert.equal(resolveVoiceFile('voice/src/server'), 'voice/src/server.mjs');
  assert.equal(resolveVoiceFile('voice/src/server', { 'voice/src/server.ts': '// ts' }), 'voice/src/server.ts');
  assert.equal(resolveVoiceFile('voice/src/server', { 'voice/src/server.mjs': '// mjs' }), 'voice/src/server.mjs');
});

test('enumerators handle TypeScript syntax without false positives from type declarations', () => {
  const inboxTs = `
export type InboxState = 'pending' | 'phantom_type';
export interface InboxEntry {
  id: string;
  state: 'phantom_interface';
}
type InlineState = { state: 'phantom_inline' };
export function init(): InboxEntry {
  const entry = { state: 'pending' as const };
  store.transition(id, 'acked');
  return entry;
}
`;
  assert.deepEqual(enumerateInboxStates(inboxTs), ['acked', 'pending']);

  const eventsTs = `
export interface LogRow {
  event: 'phantom.interface';
}
type EventRow = { event: 'phantom.type' };
function emit(ok: boolean, id: string): void {
  this.record(ok ? 'real.closed' : 'real.failed' as const, id);
  log({ event: 'real.logged' });
}
`;
  assert.deepEqual(enumerateEvents(eventsTs), ['real.closed', 'real.failed', 'real.logged']);

  const hooksTs = `
export interface HookInput { session_id: string; }
export type HookResult = boolean;
export function alphaHook(input: HookInput): boolean;
export function alphaHook(input: HookInput): boolean { return true; }
export async function betaHook<T>(input: T): Promise<void> {}
`;
  assert.deepEqual(enumerateExports(hooksTs), ['alphaHook', 'betaHook']);
});

test('checkAlertProducers enforces single-query alerts, live producer events, allowlisted columns, and local-only defaults', () => {
  const alerts = JSON.parse(readFileSync(path.join(repoRoot, alertsPath), 'utf8'));
  const enabledNames = ['voice_session_unconfirmed_or_long', 'voice_routing_target_changed', 'voice_routing_target_wrong', 'voice_announcer_target_wrong', 'voice_announcer_poll_unavailable', 'voice_announcer_notice_dropped', 'voice_telemetry_export_gap', 'voice_escalation_latency_high'];
  assert.deepEqual(alerts.filter(alert => alert.enabled).map(alert => alert.name).sort(), [...enabledNames].sort());
  const reviewed = alerts.map(alert => ({ ...alert, enabled: enabledNames.includes(alert.name), destinations: [] }));
  assert.deepEqual(checkAlertProducers(reviewed, manifest), []);
  assert.ok(checkAlertProducers(reviewed.filter(alert => alert.name !== enabledNames[0]), manifest).some(error => error.includes('missing enabled alert')));
  assert.ok(checkAlertProducers(reviewed.map(alert => alert.name === enabledNames[0] ? { ...alert, enabled: false } : alert), manifest).some(error => error.includes('enabled: true')));
  assert.ok(checkAlertProducers(reviewed.map(alert => alert.name === 'daily_estimated_voice_spend' ? { ...alert, enabled: true } : alert), manifest).some(error => error.includes('enabled: false')));

  const baseAlert = alerts[0];
  assert.ok(checkAlertProducers([{ ...baseAlert, name: 'daily_estimated_voice_spend', enabled: true }], manifest).some(e => e.includes('enabled: false')));
  assert.ok(checkAlertProducers([{ ...baseAlert, destinations: ['https://hooks.example.com'] }], manifest).some(e => e.includes('destinations must be empty')));
  assert.ok(checkAlertProducers([{ ...baseAlert, query_condition: { ...baseAlert.query_condition, sql: "SELECT * FROM console WHERE event_name = 'server.start'" } }], manifest).some(e => e.includes('SELECT *')));
  assert.ok(checkAlertProducers([{ ...baseAlert, query_condition: { ...baseAlert.query_condition, sql: "SELECT event_name FROM console WHERE event_name = 'server.start' UNION ALL SELECT event_name FROM console WHERE event_name = 'server.stop'" } }], manifest).some(e => e.includes('UNION')));
  assert.ok(checkAlertProducers([{ ...baseAlert, query_condition: { ...baseAlert.query_condition, sql: "SELECT event_name FROM console WHERE event_name = 'pr_sweep.finished'" } }], manifest).some(e => e.includes('unwired event_name "pr_sweep.finished"')));
  assert.ok(checkAlertProducers([{ ...baseAlert, query_condition: { ...baseAlert.query_condition, sql: "SELECT secret_prompt_text FROM console WHERE event_name = 'server.start'" } }], manifest).some(e => e.includes('un-allowlisted SQL column "secret_prompt_text"')));
});

test('poller alerts reject every notification destination, including the old placeholder', () => {
  const alerts = JSON.parse(readFileSync(path.join(repoRoot, alertsPath), 'utf8'));
  for (const destinations of [['REPLACE_WITH_LOCAL_DESTINATION'], ['console_local_notice'], ['http://127.0.0.1:4791/internal/notice'], ['https://external.invalid'], null]) {
    assert.ok(checkAlertProducers(alerts.map(alert => ({ ...alert, destinations })), manifest).some(error => error.includes('destinations must be empty')));
  }
});
