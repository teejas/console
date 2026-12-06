import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FloorGate } from '../src/floor-gate.ts';
import { SessionIdleTimer, SessionUsage } from '../src/session-idle.ts';
import { DEFAULT_SETTINGS, SettingsValidationError, validateSettings } from '../src/settings-schema.ts';

function fixture(t: TestContext, inputMode = 'ptt') {
  let now = 1000, nextId = 0;
  const tasks = new Map<ReturnType<typeof setTimeout>, { fn: () => void; at: number }>(), closed: number[] = [];
  const floor = new FloorGate({ now: () => now });
  let settings = { ...DEFAULT_SETTINGS, idleCloseMs: 30000 }, phase = 'listening';
  const timer = new SessionIdleTimer({ startedAtMs: now, inputMode, now: () => now,
    getFloor: () => floor, getSettings: () => settings, getActivity: () => ({ phase }),
    onIdle: value => closed.push(value),
    setTimer: ((fn: () => void, ms: number) => { const id = { id: ++nextId, unref() {} } as unknown as ReturnType<typeof setTimeout>; tasks.set(id, { fn, at: now + ms }); return id; }) as typeof setTimeout,
    clearTimer: id => tasks.delete(id as ReturnType<typeof setTimeout>) });
  t.after(() => timer.stop());
  return { floor, timer, tasks, closed,
    configure: (patch: Partial<typeof settings>) => { settings = { ...settings, ...patch }; },
    phase: (value: string) => { phase = value; },
    advance(ms: number) {
      const until = now + ms;
      while (true) {
        const next = [...tasks].sort((a, b) => a[1].at - b[1].at)[0];
        if (!next || next[1].at > until) break;
        tasks.delete(next[0]); now = next[1].at; next[1].fn();
      }
      now = until;
    } };
}

test('idle timer closes once at the configured deadline and stops its one timer', t => {
  const f = fixture(t); assert.equal(f.tasks.size, 1);
  f.advance(29999); assert.deepEqual(f.closed, []);
  f.advance(1); assert.deepEqual(f.closed, [30000]); assert.equal(f.tasks.size, 0);
  f.advance(90000); assert.equal(f.closed.length, 1);
});

for (const role of ['user', 'assistant'] as const) test(`idle timer resets only on accepted ${role} speech`, t => {
  const f = fixture(t); f.advance(29000); f.floor.onAudioActivity({ role, rms: 0.1 });
  f.advance(29999); assert.equal(f.closed.length, 0);
  f.advance(1); assert.deepEqual(f.closed, [30000]);
});

for (const role of ['user', 'assistant'] as const) test(`sub-threshold ${role} frames never reset idle time`, t => {
  const f = fixture(t); f.advance(29000); f.floor.onAudioActivity({ role, rms: 0.0001 });
  f.advance(1000); assert.equal(f.closed.length, 1);
});

test('muted user audio and an empty PTT press and release never reset idle time', t => {
  const f = fixture(t); f.floor.onMuteChange(true); f.advance(28000);
  f.floor.onAudioActivity({ role: 'user', rms: 0.5 });
  f.floor.onMuteChange(false); f.advance(1000); f.floor.onMuteChange(true);
  assert.equal(f.floor.lastUserActivityMs, -Infinity);
  f.advance(1000); assert.equal(f.closed.length, 1);
});

for (const phase of ['thinking', 'reply_ready', 'waiting_for_pause', 'speaking']) test(`idle timer waits through ${phase} then closes without restarting the idle clock`, t => {
  const f = fixture(t); f.phase(phase); f.advance(60000); assert.equal(f.closed.length, 0);
  f.phase('listening'); f.advance(1000); assert.equal(f.closed.length, 1);
});

test('escalated work does not block idle close', t => {
  const f = fixture(t); f.phase('escalated'); f.advance(30000); assert.equal(f.closed.length, 1);
});

for (const inputMode of ['ptt', 'hands_free']) test(`listening uses the ${inputMode} floor hold-off`, t => {
  const f = fixture(t, inputMode);
  f.configure({ idleCloseMs: 30000, userHoldOffMs: inputMode === 'hands_free' ? 60000 : 1, pttUserHoldOffMs: inputMode === 'ptt' ? 60000 : 1 });
  f.floor.onAudioActivity({ role: 'user', rms: 0.1 });
  f.advance(59999); assert.equal(f.closed.length, 0);
  f.advance(1); assert.equal(f.closed.length, 1);
});

test('idle close reads shortened, disabled and re-enabled settings during a session', t => {
  const f = fixture(t); f.configure({ idleCloseMs: 600000 }); f.advance(40000);
  f.configure({ idleCloseMs: 0 }); f.advance(100000); assert.equal(f.closed.length, 0);
  f.configure({ idleCloseMs: 30000 }); f.advance(1000); assert.equal(f.closed.length, 1);
});

test('idle close honors a longer live timeout and stop cancels all future checks', t => {
  const f = fixture(t); f.advance(29000); f.configure({ idleCloseMs: 60000 });
  f.advance(1000); assert.equal(f.closed.length, 0); f.timer.stop(); f.timer.stop();
  f.advance(90000); assert.equal(f.tasks.size, 0); assert.equal(f.closed.length, 0);
});

test('idle timer defaults use the real clock and timer functions', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const closed: number[] = [];
  const timer = new SessionIdleTimer({ startedAtMs: 1000, inputMode: 'ptt', getFloor: () => ({ lastUserActivityMs: -Infinity, lastAssistantActivityMs: -Infinity }), getActivity: () => ({ phase: 'listening' }), getSettings: () => ({ ...DEFAULT_SETTINGS, idleCloseMs: 30000 }), onIdle: value => closed.push(value) });
  t.mock.timers.tick(30000); assert.deepEqual(closed, [30000]); timer.stop();
});

test('idle close validates zero, both bounds and the default while rejecting invalid values', () => {
  assert.equal(DEFAULT_SETTINGS.idleCloseMs, 600000);
  for (const value of [0, 30000, 600000, 1800000]) assert.equal(validateSettings({ idleCloseMs: value }).idleCloseMs, value);
  for (const value of [-1, 1, 29999, 1800001, 30000.5, '0', null, true, NaN, Infinity]) assert.throws(() => validateSettings({ idleCloseMs: value }), SettingsValidationError);
});

test('usage falls back to wall time, tracks real idle intervals and freezes at close', () => {
  let now = 1000;
  const floor = { lastUserActivityMs: -Infinity, lastAssistantActivityMs: -Infinity };
  const usage = new SessionUsage({ startedAtMs: now, now: () => now, getFloor: () => floor });
  now += 20000; assert.deepEqual(usage.snapshot(), { usage_seconds: 20, latched_seconds: 0, standby_seconds: 0, idle_seconds: 10 });
  floor.lastUserActivityMs = now; usage.sample(); now += 15000;
  assert.equal(usage.snapshot().idle_seconds, 15);
  usage.finish(); now += 10000; assert.equal(usage.snapshot().usage_seconds, 35); assert.equal(usage.snapshot().idle_seconds, 15);
});

test('usage counts latched and standby intervals once across duplicate events and mid-session reads', () => {
  let now = 0;
  const usage = new SessionUsage({ startedAtMs: now, now: () => now, getFloor: () => ({ lastUserActivityMs: -Infinity, lastAssistantActivityMs: -Infinity }) });
  usage.setMuted(true); usage.setLatched(true); now = 2000; usage.setMuted(false);
  now = 5000; usage.setPaused(true); now = 7000; usage.setPaused(true);
  now = 10000; assert.equal(usage.snapshot().latched_seconds, 8); assert.equal(usage.snapshot().standby_seconds, 5);
  usage.setMuted(true); usage.setLatched(false); usage.setPaused(false); now = 13000;
  assert.equal(usage.snapshot().latched_seconds, 8); assert.equal(usage.snapshot().standby_seconds, 5);
  usage.setLatched(true); usage.setMuted(false); now = 15000; usage.setLatched(false); now = 17000;
  assert.equal(usage.snapshot().latched_seconds, 10);
});

test('usage preserves the latest upstream cumulative total and rejects invalid totals', () => {
  let now = 0;
  const usage = new SessionUsage({ startedAtMs: now, now: () => now, getFloor: () => ({ lastUserActivityMs: -Infinity, lastAssistantActivityMs: -Infinity }) });
  now = 20000; usage.setUsageSeconds(12); now = 30000; assert.equal(usage.snapshot().usage_seconds, 12);
  usage.setUsageSeconds(15); assert.equal(usage.snapshot().usage_seconds, 15);
  for (const value of [undefined, -1, NaN, Infinity, '40']) usage.setUsageSeconds(value);
  assert.equal(usage.snapshot().usage_seconds, 15);
  usage.finish(); usage.finish(); now = 40000; assert.equal(usage.snapshot().usage_seconds, 15);
});

test('usage uses the default clock and handles a missing floor during cleanup', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const usage = new SessionUsage({ startedAtMs: 1000, getFloor: () => null });
  t.mock.timers.setTime(12000); assert.equal(usage.snapshot().idle_seconds, 1);
});

test('a cancelled timer callback cannot close a stopped session', t => {
  const f = fixture(t); const callback = [...f.tasks.values()][0].fn;
  f.timer.stop(); f.advance(60000); callback();
  assert.equal(f.closed.length, 0); assert.equal(f.tasks.size, 0);
});
