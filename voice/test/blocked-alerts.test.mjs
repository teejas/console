import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BlockedAlerts, summarizeOrchestratorStatus } from '../src/blocked-alerts.mjs';

function fixture(initial = { state: 'blocked', kind: 'permission' }) {
  let time = 0, seq = 0, state = initial;
  const timers = new Map(), spoken = [], logs = [], reads = [];
  const alerts = new BlockedAlerts({ readStatus: async options => { reads.push(options); return state; },
    speak: (text, kind) => { spoken.push({ text, kind }); return true; }, log: entry => logs.push(entry),
    now: () => time, setTimer: (fn, ms) => { timers.set(++seq, { fn, at: time + ms }); return seq; },
    clearTimer: id => timers.delete(id),
  });
  const advance = ms => {
    const target = time + ms;
    while (true) {
      const next = [...timers].filter(([, value]) => value.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      timers.delete(next[0]); time = next[1].at; next[1].fn();
    }
    time = target;
  };
  return { alerts, spoken, logs, reads, advance, timers, setState: value => { state = value; } };
}
async function flush() { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); }

test('blocked is announced immediately, repeated every 30 seconds, and cleared once', async () => {
  const f = fixture(); f.alerts.start(); await flush();
  assert.equal(f.spoken.length, 1); assert.match(f.spoken[0].text, /a permission prompt/);
  f.advance(29999); await flush(); assert.equal(f.spoken.length, 1);
  f.advance(1); await flush(); assert.equal(f.spoken.length, 2);
  f.alerts.observe({ state: 'idle' }); f.alerts.observe({ state: 'done' });
  assert.equal(f.spoken.at(-1).text, "Thanks, it's clear now");
  assert.equal(f.logs.filter(event => event.event === 'orchestrator.blocked').length, 1);
  assert.equal(f.logs.filter(event => event.event === 'orchestrator.unblocked').length, 1);
  f.alerts.stop(); const count = f.spoken.length; f.advance(90000); await flush();
  assert.equal(f.spoken.length, count); assert.equal(f.timers.size, 0);
  assert.ok(f.reads[0].signal.aborted);
});

test('question notices and snapshots never include dialog contents, and duplicate observations do not speak twice', async () => {
  const secret = 'never read this dialog body aloud';
  const f = fixture({ state: 'blocked', kind: 'question', message: secret }); f.alerts.start(); await flush();
  f.alerts.observe({ state: 'blocked', kind: 'question', contents: secret }, { notify: true });
  assert.equal(f.spoken.length, 1); assert.match(f.spoken[0].text, /a question/);
  assert.deepEqual(f.alerts.snapshot(), { state: 'blocked', kind: 'question' });
  assert.ok(!JSON.stringify([f.spoken, f.logs, f.alerts.snapshot()]).includes(secret));
  f.alerts.observe({ state: 'unavailable' }); assert.equal(f.spoken.length, 1);
  f.alerts.stop();
});

test('status projection accepts only Claude Code states and permission/question enums', () => {
  assert.deepEqual(summarizeOrchestratorStatus({ state: 'live', status: { app: 'claude-code', state: 'blocked', kind: 'question', text: 'hidden' } }), { state: 'blocked', kind: 'question' });
  assert.deepEqual(summarizeOrchestratorStatus({ state: 'live', status: { app: 'claude-code', state: 'blocked', kind: 'arbitrary dialog text' } }), { state: 'blocked', kind: 'permission' });
  for (const value of [null, { state: 'finished' }, { state: 'live', status: { app: 'shell', state: 'blocked' } }]) {
    assert.deepEqual(summarizeOrchestratorStatus(value), { state: 'unavailable' });
  }
});
