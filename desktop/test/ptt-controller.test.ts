import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPttController } from '../src/ptt-controller.ts';
import type { PttMicState } from '../src/types.d.ts';

interface FakeTimerEntry {
  fn: () => void;
  ms: number;
}

test('controller schedules activation/max hold and cancels every timer on release or reset', () => {
  let clock = 0, connected = true, sequence = 0;
  const timers = new Map<number, FakeTimerEntry>(), applied: PttMicState[] = [];
  const controller = createPttController({ settings: { holdDelayMs: 180, doubleTapMs: 300, maxHoldMs: 1000 },
    isConnected: () => connected, now: () => clock,
    applyMicState: value => { applied.push(value); },
    setTimer: (fn, ms) => { timers.set(++sequence, { fn, ms }); return sequence; }, clearTimer: id => { if (typeof id === 'number') timers.delete(id); } });
  controller.handle('down');
  assert.equal(timers.get(1)!.ms, 180); assert.equal(applied.at(-1)!.muted, true);
  clock = 180; timers.get(1)!.fn();
  assert.equal(timers.size, 1); assert.equal(timers.get(2)!.ms, 820);
  assert.equal(applied.at(-1)!.muted, false);
  clock = 1000; timers.get(2)!.fn();
  assert.equal(applied.at(-1)!.muted, true); assert.equal(timers.size, 0);
  controller.handle('up'); controller.handle('down');
  assert.equal(timers.size, 1);
  controller.handle('up'); assert.equal(timers.size, 0);
  controller.handle('down'); controller.reset(); assert.equal(timers.size, 0);
  connected = false; controller.handle('down'); assert.equal(timers.size, 0);
});

test('manual toggle and reset are fail-closed and snapshots cannot mutate the controller', () => {
  let clock = 0;
  let sequence = 0;
  const timers = new Map<number, FakeTimerEntry>();
  const applied: PttMicState[] = [];
  const controller = createPttController({
    settings: { holdDelayMs: 180, doubleTapMs: 300, maxHoldMs: 1000 },
    isConnected: () => true,
    now: () => clock,
    applyMicState: value => { applied.push(value); },
    setTimer: (fn, ms) => { timers.set(++sequence, { fn, ms }); return sequence; },
    clearTimer: id => { if (typeof id === 'number') timers.delete(id); },
  });
  controller.toggle(true);
  assert.equal(applied.at(-1)!.latched, true);
  assert.equal(applied.at(-1)!.muted, false);
  const snapshot = controller.snapshot();
  snapshot.latched = false;
  assert.equal(controller.snapshot().latched, true);
  controller.toggle(false);
  assert.equal(applied.at(-1)!.muted, true);
  assert.equal(applied.at(-1)!.latched, false);

  controller.toggle(true);
  assert.equal(applied.at(-1)!.muted, false);
  assert.equal(applied.at(-1)!.latched, true);
  const countBeforeLatchReset = applied.length;
  controller.reset();
  assert.equal(applied.length, countBeforeLatchReset + 1);
  assert.equal(applied.at(-1)!.muted, true);
  assert.equal(applied.at(-1)!.latched, false);
  assert.equal(controller.snapshot().latched, false);

  controller.handle('down');
  clock = 180;
  timers.get(1)!.fn();
  assert.equal(applied.at(-1)!.muted, false);
  assert.equal(applied.at(-1)!.pttActive, true);
  const countBeforeHoldReset = applied.length;
  controller.reset();
  assert.equal(applied.length, countBeforeHoldReset + 1);
  assert.equal(applied.at(-1)!.muted, true);
  assert.equal(applied.at(-1)!.pttActive, false);
  assert.equal(controller.snapshot().held, false);
  assert.equal(controller.snapshot().active, false);
  assert.equal(timers.size, 0);
});


test('a timer firing before a fractional deadline rearms without opening or stranding the mic', () => {
  let clock = 0.25, sequence = 0;
  const timers = new Map<number, FakeTimerEntry>(), applied: PttMicState[] = [];
  const controller = createPttController({ settings: { holdDelayMs: 180, doubleTapMs: 300, maxHoldMs: 1000 },
    isConnected: () => true, now: () => clock, applyMicState: value => { applied.push(value); },
    setTimer: (fn, ms) => { timers.set(++sequence, { fn, ms }); return sequence; }, clearTimer: id => { if (typeof id === 'number') timers.delete(id); } });
  controller.handle('down');
  clock = 179.9; timers.get(1)!.fn();
  assert.equal(applied.at(-1)!.muted, true); assert.equal(timers.get(2)!.ms, 1);
  clock = 180.25; timers.get(2)!.fn(); assert.equal(applied.at(-1)!.muted, false);
  clock = 1000; timers.get(3)!.fn(); assert.equal(timers.get(4)!.ms, 1);
  clock = 1000.25; timers.get(4)!.fn(); assert.equal(applied.at(-1)!.muted, true);
  assert.equal(timers.size, 0);
});

test('holding Option past holdDelayMs while disconnected triggers a hint, while quick releases and chords do not', () => {
  let connected = false, sequence = 0, hints = 0;
  const timers = new Map<number, FakeTimerEntry>();
  const fire = (id: number) => { const entry = timers.get(id)!; timers.delete(id); entry.fn(); };
  const controller = createPttController({ settings: { holdDelayMs: 180, doubleTapMs: 300, maxHoldMs: 1000 },
    isConnected: () => connected, applyMicState() {}, onDisconnectedHold: () => { hints++; },
    setTimer: (fn, ms) => { timers.set(++sequence, { fn, ms }); return sequence; }, clearTimer: id => { if (typeof id === 'number') timers.delete(id); } });

  controller.handle('down');
  assert.equal(timers.size, 1); assert.equal(timers.get(1)!.ms, 180);
  controller.handle('up');
  assert.equal(timers.size, 0); assert.equal(hints, 0);

  controller.handle('down');
  controller.handle('cancel');
  assert.equal(timers.size, 0); assert.equal(hints, 0);

  controller.handle('down');
  controller.reset();
  assert.equal(timers.size, 0); assert.equal(hints, 0);

  controller.handle('down');
  fire(4);
  assert.equal(hints, 1); assert.equal(timers.size, 0);

  controller.handle('down');
  connected = true;
  fire(5);
  assert.equal(hints, 1);
});
