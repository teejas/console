import assert from 'node:assert/strict';
import { test } from 'node:test';
import { initialPttState, micState, transitionPtt } from '../src/ptt.ts';
import type { PttEvent, PttState } from '../src/types.d.ts';

const settings = { holdDelayMs: 180, doubleTapMs: 300, maxHoldMs: 60000 };
const step = (state: PttState, type: PttEvent['type'], now: number, extra: { muted?: boolean } = {}): PttState =>
  transitionPtt(state, { type, now, ...extra } as PttEvent, settings);

test('hold activates at its configured threshold and release mutes immediately; repeats do not extend it', () => {
  let state = initialPttState();
  state = step(state, 'down', 0);
  assert.equal(micState(state).muted, true);
  assert.equal(step(state, 'down', 100), state);
  state = step(state, 'tick', 179); assert.equal(micState(state).muted, true);
  state = step(state, 'tick', 180); assert.deepEqual(micState(state), { muted: false, pttActive: true, latched: false });
  state = step(state, 'up', 1000); assert.deepEqual(micState(state), { muted: true, pttActive: false, latched: false });
  assert.equal(step(state, 'up', 1001), state);
});

test('two clean taps latch on, release stays live, and another double-tap latches off', () => {
  let state = initialPttState();
  for (const [type, now] of [['down', 0], ['up', 30], ['down', 150], ['up', 180]] as const) state = step(state, type, now);
  assert.deepEqual(micState(state), { muted: false, pttActive: false, latched: true });
  state = step(state, 'tick', 1000); assert.equal(state.latched, true);
  for (const [type, now] of [['down', 2000], ['up', 2030], ['down', 2150], ['up', 2180]] as const) state = step(state, type, now);
  assert.equal(micState(state).muted, true); assert.equal(state.latched, false);
});

test('tap timeout and long holds do not latch; thresholds are configurable', () => {
  let state = initialPttState();
  for (const [type, now] of [['down', 0], ['up', 30], ['down', 400], ['up', 450]] as const) state = step(state, type, now);
  assert.equal(state.latched, false);
  state = step(state, 'down', 1000); state = step(state, 'up', 2000);
  assert.equal(state.lastTapAt, null);
  state = transitionPtt(initialPttState(), { type: 'down', now: 0 }, { ...settings, holdDelayMs: 0 });
  assert.equal(state.active, true);
});

test('a chord cancels pending activation and both tap recognition and reactivation until release', () => {
  let state = step(initialPttState(), 'down', 0);
  state = step(state, 'cancel', 40);
  state = step(state, 'tick', 500); assert.equal(micState(state).muted, true);
  state = step(state, 'down', 600); assert.equal(state.blocked, true);
  state = step(state, 'up', 700); assert.equal(state.lastTapAt, null);
  state = step(state, 'down', 750); state = step(state, 'up', 780);
  assert.equal(state.latched, false);
});

test('a late chord immediately mutes an active hold and clears an existing latch', () => {
  let state = step(step(initialPttState(), 'down', 0), 'tick', 200);
  state = step(state, 'cancel', 250); assert.equal(micState(state).muted, true);
  state = step(initialPttState(), 'toggle-latch', 0, { muted: true });
  state = step(state, 'cancel', 100); assert.equal(micState(state).muted, true);
});

test('maximum hold auto-releases once and cannot unmute again until physical release', () => {
  let state = step(initialPttState(), 'down', 0);
  state = step(state, 'tick', 60000); assert.equal(micState(state).muted, true); assert.equal(state.blocked, true);
  assert.equal(step(state, 'tick', 60001), state);
  state = step(state, 'up', 60010); state = step(state, 'down', 61000); state = step(state, 'tick', 61180);
  assert.equal(state.active, true);
  state = step(state, 'reset', 62000); assert.deepEqual(state, initialPttState());
});

test('two activated holds cannot accidentally latch, even if their releases are close together', () => {
  let state = initialPttState();
  for (const [type, now] of [['down', 0], ['tick', 180], ['up', 200], ['down', 220], ['tick', 400], ['up', 420]] as const) state = step(state, type, now);
  assert.equal(state.latched, false); assert.equal(micState(state).muted, true);
  for (const [type, now] of [['down', 1000], ['up', 1200], ['down', 1220], ['up', 1420]] as const) state = step(state, type, now);
  assert.equal(state.latched, false);
});

test('release enforces maximum hold even when a timer was delayed by sleep or a busy loop', () => {
  let state = step(initialPttState(), 'toggle-latch', 0, { muted: true });
  state = step(state, 'down', 0); state = step(state, 'up', 60000);
  assert.equal(micState(state).muted, true); assert.equal(state.latched, false);
});
