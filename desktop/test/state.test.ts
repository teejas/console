import assert from 'node:assert/strict';
import { test } from 'node:test';
import { initialState, shortcutWarning, transition, trayState, validReport } from '../src/state.ts';
import { createShutdown } from '../src/shutdown.ts';
import type { TimerHandle, VoicePhase, VoiceStateEvent } from '../src/types.d.ts';

const report = (phase: VoicePhase, muted: boolean): VoiceStateEvent => ({ type: 'report', value: { phase, muted, pttActive: false } });

test('mute commands follow connection state and tray follows actual reported mic state', () => {
  let state = initialState;
  assert.equal(trayState(state), 'Disconnected');
  assert.deepEqual(transition(state, { type: 'toggle-mute' }).commands, []);
  state = transition(state, report('connecting', false)).state;
  assert.equal(trayState(state), 'Disconnected');
  state = transition(state, report('connected', false)).state;
  assert.equal(trayState(state), 'Live Mic');
  const toggled = transition(state, { type: 'toggle-mute' });
  assert.deepEqual(toggled.commands, ['toggle-mute']);
  assert.equal(toggled.state, state);
  state = transition(state, report('connected', true)).state;
  assert.equal(trayState(state), 'Muted');
  assert.deepEqual(transition(state, { type: 'disconnect' }).commands, ['disconnect']);
  state = transition(state, report('closing', true)).state;
  assert.equal(trayState(state), 'Disconnected');
  assert.deepEqual(transition(state, { type: 'toggle-mute' }).commands, []);
  state = transition(state, { type: 'unavailable' }).state;
  assert.equal(state.phase, 'idle'); assert.equal(state.muted, true);
});

test('reports reject incoherent PTT state, malformed state and unexpected fields', () => {
  for (const value of [null, [], { phase: 'connected', muted: true, pttActive: true },
    { phase: 'unknown', muted: false, pttActive: false }, { phase: 'connected', muted: 0, pttActive: false },
    { phase: 'idle', muted: false, pttActive: false, extra: true }]) {
    assert.ok(!validReport(value));
    assert.equal(transition(initialState, { type: 'report', value }).state, initialState);
  }
});

test('shortcut registration failure is visible and quit suppresses subsequent mic commands', () => {
  let state = transition(initialState, { type: 'shortcut', registered: false }).state;
  assert.match(shortcutWarning(state, 'Control+Alt+M'), /unavailable.*Control\+Alt\+M/);
  state = transition(state, { type: 'shortcut', registered: true }).state;
  assert.equal(shortcutWarning(state, 'Control+Alt+M'), '');
  state = transition(state, report('connected', false)).state;
  const quit = transition(state, { type: 'quit' });
  assert.deepEqual(quit.commands, ['disconnect']);
  assert.equal(quit.state.quitting, true);
  assert.deepEqual(transition(quit.state, { type: 'toggle-mute' }).commands, []);
  assert.deepEqual(transition(initialState, { type: 'quit' }).commands, []);
});

test('shutdown waits for acknowledgement, deduplicates repeated quit and clears its timer', async () => {
  let acknowledge!: (value: boolean) => void;
  let timeout!: () => void;
  let cleared: TimerHandle;
  let calls = 0;
  const quit = createShutdown({
    disconnect: () => { calls++; return new Promise<boolean>(resolve => { acknowledge = resolve; }); },
    setTimer: fn => { timeout = fn; return 7; },
    clearTimer: id => { cleared = id; },
  });
  const first = quit();
  assert.equal(first, quit());
  await Promise.resolve();
  assert.equal(calls, 1); assert.equal(typeof timeout, 'function'); assert.equal(cleared, undefined);
  acknowledge(true);
  assert.equal(await first, true); assert.equal(cleared, 7);
});

test('shutdown timeout, disconnect failure and missing closure never claim confirmation', async () => {
  let timeout!: () => void;
  const quit = createShutdown({ disconnect: () => new Promise(() => {}), setTimer: fn => { timeout = fn; return undefined; }, clearTimer: () => {} });
  const closing = quit(); timeout();
  assert.equal(await closing, false);
  for (const disconnect of [() => false, () => { throw new Error('fake failure'); }, () => Promise.reject(new Error('fake failure'))]) {
    assert.equal(await createShutdown({ disconnect })(), false);
  }
});

test('PTT and latch display follow actual mic reports and manual intent is narrowly allowlisted', () => {
  const connected = transition(initialState, report('connected', true)).state;
  const active = transition(connected, { type: 'report', value: { phase: 'connected', muted: false, pttActive: true } }).state;
  assert.equal(trayState(active), 'Live Mic');
  assert.equal(trayState({ ...active, pttActive: false, latched: true }), 'Latched');
  assert.equal(trayState({ ...active, latched: true, muted: true }), 'Muted');
  const intent = { phase: 'connected', muted: true, pttActive: false, userAction: 'toggle-mute' };
  assert.deepEqual(transition(connected, { type: 'report', value: intent }).commands, ['toggle-mute']);
  assert.ok(!validReport({ ...intent, userAction: 'open-file' }));
});
