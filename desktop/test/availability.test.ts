import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAvailabilityCheck } from '../src/availability.ts';

test('two server failures close the renderer before switching offline, with no overlapping checks', async () => {
  const actions: string[] = [];
  let finish!: (value: boolean) => void;
  const poll = createAvailabilityCheck({ shouldCheck: () => true,
    check: async () => { actions.push('check'); throw new Error('fake offline'); },
    disconnect: () => { actions.push('disconnect'); return new Promise<boolean>(resolve => { finish = resolve; }); },
    offline: async () => { actions.push('offline'); } });
  await poll();
  assert.deepEqual(actions, ['check']);
  const second = poll();
  await Promise.resolve(); await Promise.resolve();
  await poll();
  assert.deepEqual(actions, ['check', 'check', 'disconnect']);
  finish(false); await second;
  assert.deepEqual(actions, ['check', 'check', 'disconnect', 'offline']);
});

test('recovery resets failures and shutdown or navigation cancels an obsolete offline transition', async () => {
  let active = true, healthy = false, offline = 0, checks = 0;
  const poll = createAvailabilityCheck({ shouldCheck: () => active, check: async () => { checks++; return healthy; },
    disconnect: async () => { active = false; }, offline: async () => { offline++; } });
  await poll(); healthy = true; await poll(); healthy = false; await poll();
  assert.equal(active, true);
  await poll();
  assert.equal(active, false); assert.equal(offline, 0);
  await poll(); assert.equal(checks, 4);
});
