import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  BlockedAlerts,
  summarizeOrchestratorStatus,
  type ManagedExecFile,
  type ManagedTerminalRow,
  type OrchestratorStatus,
} from '../src/blocked-alerts.ts';

function fixture(initial: OrchestratorStatus & Record<string, unknown> = { state: 'blocked', kind: 'permission' }) {
  let time = 0, seq = 0, state: OrchestratorStatus = initial;
  const timers = new Map<number, { fn: () => void; at: number }>();
  const spoken: Array<{ text: string; kind: string; delegationId: string | null }> = [];
  const logs: Array<Record<string, unknown>> = [];
  const reads: Array<{ signal: AbortSignal }> = [];
  const alerts = new BlockedAlerts({
    readStatus: async options => { reads.push(options); return state; },
    speak: (text, kind, delegationId) => { spoken.push({ text, kind, delegationId }); return true; },
    log: entry => logs.push(entry),
    setTimer: (fn, ms) => { timers.set(++seq, { fn, at: time + ms }); return seq; },
    clearTimer: id => { if (typeof id === 'number') timers.delete(id); },
  });
  const advance = (ms: number): void => {
    const target = time + ms;
    while (true) {
      const next = [...timers].filter(([, value]) => value.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      timers.delete(next[0]); time = next[1].at; next[1].fn();
    }
    time = target;
  };
  return { alerts, spoken, logs, reads, advance, timers, setState: (value: OrchestratorStatus) => { state = value; } };
}
async function flush(): Promise<void> { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); }

test('blocked announces once, never repeats on a timer, and clears once', async () => {
  const f = fixture(); f.alerts.start(); await flush();
  assert.equal(f.spoken.length, 1); assert.match(f.spoken[0].text, /a permission prompt/);
  for (let i = 0; i < 10; i++) { f.advance(30000); await flush(); }
  assert.equal(f.spoken.length, 1); assert.equal(f.timers.size, 1); // status poll only.
  assert.equal(f.logs.filter(entry => entry.event === 'orchestrator.blocked_repeat').length, 0);
  f.setState({ state: 'idle' }); f.alerts.observe({ state: 'idle' }); f.alerts.observe({ state: 'done' });
  assert.equal(f.spoken.at(-1)?.text, "It's clear now.");
  assert.equal(f.logs.filter(entry => entry.event === 'orchestrator.unblocked').length, 1);
  f.alerts.stop(); f.advance(90000); await flush();
  assert.equal(f.spoken.length, 2); assert.equal(f.timers.size, 0); assert.ok(f.reads[0].signal.aborted);
});

test('each new conversational delegation gets one reminder while blocked, with replay deduplication', async () => {
  const f = fixture(); f.alerts.start(); await flush();
  f.alerts.onTurn('d1'); f.alerts.onTurn('d1'); f.alerts.onTurn('d2'); f.alerts.onTurn('d1');
  assert.equal(f.spoken.length, 3);
  assert.equal(f.spoken[1].text, "I'm still waiting on a prompt in my terminal");
  assert.deepEqual(f.spoken.slice(1).map(entry => entry.delegationId), ['d1', 'd2']);
  f.alerts.observe({ state: 'working' }); const count = f.spoken.length;
  f.alerts.onTurn('d3'); assert.equal(f.spoken.length, count);
  f.alerts.stop(); f.alerts.onTurn('d4'); assert.equal(f.spoken.length, count);
});

test('duplicate and kind-changing observations never repeat or expose dialog contents', async () => {
  const secret = 'never read this dialog body aloud';
  const f = fixture({ state: 'blocked', kind: 'question', message: secret }); f.alerts.start(); await flush();
  f.alerts.observe({ state: 'blocked', kind: 'question', contents: secret } as OrchestratorStatus);
  f.alerts.observe({ state: 'blocked', kind: 'permission', contents: secret } as OrchestratorStatus);
  assert.equal(f.spoken.length, 1); assert.match(f.spoken[0].text, /a question/);
  assert.deepEqual(f.alerts.snapshot(), { state: 'blocked', kind: 'permission' });
  assert.ok(!JSON.stringify([f.spoken, f.logs, f.alerts.snapshot()]).includes(secret));
  f.alerts.observe({ state: 'unavailable' }); assert.equal(f.spoken.length, 1); f.alerts.stop();
});

test('status projection accepts only Claude Code states and permission/question enums', () => {
  assert.deepEqual(summarizeOrchestratorStatus({ state: 'live', status: { app: 'claude-code', state: 'blocked', kind: 'question', text: 'hidden' } as { app: string; state: string; kind: string } }), { state: 'blocked', kind: 'question' });
  assert.deepEqual(summarizeOrchestratorStatus({ state: 'live', status: { app: 'claude-code', state: 'blocked', kind: 'arbitrary dialog text' } }), { state: 'blocked', kind: 'permission' });
  for (const value of [null, { state: 'finished' }, { state: 'live', status: { app: 'shell', state: 'blocked' } }]) {
    assert.deepEqual(summarizeOrchestratorStatus(value), { state: 'unavailable' });
  }
});

test('managed workers announce once per blocked episode without prompt contents or target duplicates', () => {
  const spoken: Array<{ text: string; id: string }> = [], cancelled: string[] = [];
  const a = new BlockedAlerts({ readStatus: async () => null, speak: () => {},
    speakWorker: (text, id) => { spoken.push({ text, id }); return true; }, cancelWorker: id => cancelled.push(id), excludeWorkers: () => ['target'] });
  a.running = true;
  const worker = (address: string, patch: Partial<ManagedTerminalRow> = {}): ManagedTerminalRow => ({
    address, name: 'Review task', state: 'live', labels: { role: 'implementation' },
    status: { state: 'blocked', command: 'private shell command' } as { state: string }, ...patch,
  });
  const snapshot = [worker('worker'), worker('orch'), worker('secretary'), worker('target'), worker('other', { labels: { role: 'orchestrator' } })];
  a.observeWorkers(snapshot); a.observeWorkers(snapshot); a.onTurn('d1'); a.observeWorkers(null);
  assert.deepEqual(spoken, [{ text: 'Review task is waiting on a permission prompt', id: 'worker' }]);
  a.observeWorkers([worker('worker', { status: { state: 'working' } })]); assert.deepEqual(cancelled, ['worker']);
  a.observeWorkers(snapshot); assert.equal(spoken.length, 2);
  a.observeWorkers([]); a.observeWorkers([worker('worker', { name: 'ghp_' + 'a'.repeat(30) })]);
  assert.equal(spoken.at(-1)?.text, 'A managed task is waiting on a permission prompt');
  a.stop(); a.observeWorkers([worker('new')]); assert.equal(spoken.length, 3);
});
test('managed status reader uses role filters because ls omits labels, and projects no dialog contents', async () => {
  const { readManagedTerminals } = await import('../src/blocked-alerts.ts');
  const calls: Array<readonly string[]> = [];
  const execFileImpl: ManagedExecFile = (_bin, args, options, done) => {
    calls.push(args); assert.equal(options.shell, false); assert.equal(options.timeout, 1000);
    done(null, JSON.stringify({ terminals: [{ address: 'worker', name: 'Task', state: 'live', status: { state: 'blocked', command: 'private prompt contents' } }] }));
  };
  const rows = await readManagedTerminals({ execFileImpl }); assert.equal(rows.length, 4);
  assert.deepEqual(calls.map(args => args[3]), ['role=implementation', 'role=pr-review', 'role=pr-watch', 'role=planning']);
  assert.ok(!JSON.stringify(rows).includes('private prompt contents'));
  await assert.rejects(readManagedTerminals({ execFileImpl: (_bin, _args, _opts, done) => done(new Error('private'), '') }), /managed_status_unavailable/);
  await assert.rejects(readManagedTerminals({ execFileImpl: (_bin, _args, _opts, done) => done(null, '{}') }), /managed_status_unavailable/);
});

test('BlockedAlerts exports voice.alert.poll, episode-deduped voice.alert.decision (primary + workers), and orchestrator.* mirrors', async () => {
  let time = 1000, seq = 0;
  let primaryState: OrchestratorStatus = { state: 'blocked', kind: 'permission' };
  let throwPoll = false;
  let allowSpeak = true;
  let allowWorkerSpeak = true;
  const timers = new Map<number, { fn: () => void; at: number }>();
  const otlp: Array<{ name: string; attrs: Record<string, string | number | boolean> }> = [];
  const telemetry = {
    log: (name: string, attrs: Record<string, string | number | boolean> = {}) => { otlp.push({ name, attrs }); },
  };
  const alerts = new BlockedAlerts({
    telemetry,
    sessionId: 'live_alert_otlp',
    target: 'orch',
    now: () => time,
    readStatus: async () => {
      if (throwPoll) throw new Error('hc down');
      return primaryState;
    },
    speak: () => allowSpeak,
    speakWorker: () => allowWorkerSpeak,
    excludeWorkers: () => ['orch', 'secretary'],
    setTimer: (fn, ms) => { timers.set(++seq, { fn, at: time + ms }); return seq; },
    clearTimer: id => { if (typeof id === 'number') timers.delete(id); },
  });
  const advance = (ms: number): void => {
    const target = time + ms;
    while (true) {
      const next = [...timers].filter(([, v]) => v.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      timers.delete(next[0]); time = next[1].at; next[1].fn();
    }
    time = target;
  };
  alerts.start(); await flush();
  assert.ok(otlp.some(e => e.name === 'voice.alert.poll' && e.attrs['voice.announcer_target'] === 'orch' && e.attrs['console.role'] === 'orchestrator' && e.attrs['orch.state'] === 'blocked' && e.attrs['voice.alert_decision'] === 'poll_ok'));
  assert.ok(otlp.some(e => e.name === 'orchestrator.blocked' && e.attrs['orch.dialog_kind'] === 'permission'));
  assert.ok(otlp.some(e => e.name === 'voice.alert.decision' && e.attrs['voice.alert_target_kind'] === 'primary' && e.attrs['voice.alert_decision'] === 'sent'));

  // Same state within 60 s does not spam voice.alert.poll; after 60 s emits one heartbeat poll.
  const pollsBefore = otlp.filter(e => e.name === 'voice.alert.poll').length;
  advance(3000); await flush();
  assert.equal(otlp.filter(e => e.name === 'voice.alert.poll').length, pollsBefore);
  advance(60_000); await flush();
  assert.equal(otlp.filter(e => e.name === 'voice.alert.poll').length, pollsBefore + 1);
  assert.ok(otlp.some(e => e.name === 'voice.alert.decision'
    && e.attrs['voice.alert_target_kind'] === 'primary'
    && e.attrs['voice.alert_decision'] === 'deduped'
    && e.attrs.error_class === 'already_announced'));

  // onTurn sends once, dedupes replay, and drops when speak returns false.
  alerts.onTurn('d-1');
  alerts.onTurn('d-1');
  allowSpeak = false;
  alerts.onTurn('d-2');
  allowSpeak = true;
  assert.ok(otlp.some(e => e.name === 'orchestrator.blocked_turn'));
  assert.ok(otlp.some(e => e.name === 'voice.alert.decision' && e.attrs['voice.alert_decision'] === 'deduped' && e.attrs.error_class === 'duplicate_delegation'));
  assert.ok(otlp.some(e => e.name === 'voice.alert.decision' && e.attrs['voice.alert_decision'] === 'dropped' && e.attrs.error_class === 'bridge_closed'));

  // Unblock clears primary; poll error records status_unavailable.
  primaryState = { state: 'idle' };
  advance(3000); await flush();
  assert.ok(otlp.some(e => e.name === 'orchestrator.unblocked'));
  assert.ok(otlp.some(e => e.name === 'voice.alert.decision' && e.attrs['voice.alert_target_kind'] === 'primary' && e.attrs['voice.alert_decision'] === 'cleared'));
  throwPoll = true;
  advance(3000); await flush();
  assert.ok(otlp.some(e => e.name === 'orchestrator.status_unavailable' && e.attrs.error_class === 'status_unavailable'));
  assert.ok(otlp.some(e => e.name === 'voice.alert.poll' && e.attrs['voice.alert_decision'] === 'poll_error' && e.attrs.error_class === 'status_unavailable'));

  // Workers: excluded (once per episode), sent, deduped (once per episode), dropped, cleared.
  const workerRow = (address: string, name = 'Task'): ManagedTerminalRow => ({ address, name, state: 'live', labels: { role: 'implementation' }, status: { state: 'blocked' } });
  alerts.observeWorkers([workerRow('orch', 'orch'), workerRow('w1', 'Build')]);
  alerts.observeWorkers([workerRow('orch', 'orch'), workerRow('w1', 'Build')]);
  alerts.observeWorkers([workerRow('orch', 'orch'), workerRow('w1', 'Build')]);
  assert.equal(otlp.filter(e => e.name === 'voice.alert.decision' && e.attrs['voice.alert_decision'] === 'excluded').length, 1);
  assert.equal(otlp.filter(e => e.name === 'voice.alert.decision' && e.attrs['voice.alert_target_kind'] === 'worker' && e.attrs['voice.alert_decision'] === 'sent').length, 1);
  assert.equal(otlp.filter(e => e.name === 'voice.alert.decision' && e.attrs['voice.alert_target_kind'] === 'worker' && e.attrs['voice.alert_decision'] === 'deduped').length, 1);
  allowWorkerSpeak = false;
  alerts.observeWorkers([{ ...workerRow('w1', 'Build'), status: { state: 'done' } }, workerRow('w2', 'Review')]);
  assert.ok(otlp.some(e => e.name === 'voice.alert.decision' && e.attrs['voice.alert_target_kind'] === 'worker' && e.attrs['voice.alert_decision'] === 'dropped' && e.attrs.error_class === 'speak_failed'));
  assert.ok(otlp.some(e => e.name === 'voice.alert.decision' && e.attrs['voice.alert_target_kind'] === 'worker' && e.attrs['voice.alert_decision'] === 'cleared' && e.attrs['orch.state'] === 'done'));
  alerts.stop();
});
