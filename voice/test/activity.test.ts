import type { ActivityBridge } from '../src/activity.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sessionActivity } from '../src/activity.ts';

function fixture() {
  let reason: ReturnType<ActivityBridge['floor']['blockReason']> = 'idle', user = false, assistant = false;
  const bridge: ActivityBridge = { closed: false, replyOutbox: [], drainingReply: null, inFlight: null, pending: null, followUps: [],
    floor: { blockReason: () => reason, isUserSpeaking: () => user, isAssistantSpeaking: () => assistant } };
  return { bridge, setReason: (value: typeof reason) => { reason = value; }, setUser: (value: boolean) => { user = value; }, setAssistant: (value: boolean) => { assistant = value; } };
}

test('activity reports real request/queue/floor states using only enums and numbers', () => {
  const f = fixture(), entries = [{ id: 'v-work', state: 'answered', transcript: 'PRIVATE_TEXT' }], sent = new Map();
  assert.deepEqual(sessionActivity(f.bridge, entries, sent, 10_000), { phase: 'listening', elapsedMs: 0, floorState: 'idle', activeEscalations: 0 });
  f.bridge.inFlight = { startedAtMs: 6000 };
  assert.equal(sessionActivity(f.bridge, entries, sent, 10_000).elapsedMs, 4000);
  assert.equal(sessionActivity(f.bridge, entries, sent, 10_000).phase, 'thinking');
  f.bridge.inFlight = null; sent.set('v-work', 7000);
  assert.deepEqual(sessionActivity(f.bridge, entries, sent, 10_000), { phase: 'escalated', elapsedMs: 3000, floorState: 'idle', activeEscalations: 1 });
  f.bridge.replyOutbox.push({ kind: 'reply', queuedAtMs: 9000 }); f.setReason('user_transcript');
  const waiting = sessionActivity(f.bridge, entries, sent, 10_000);
  assert.equal(waiting.phase, 'waiting_for_pause'); assert.equal(waiting.elapsedMs, 1000);
  assert.ok(!JSON.stringify(waiting).includes('PRIVATE_TEXT'));
  assert.deepEqual(Object.keys(waiting).sort(), ['activeEscalations', 'elapsedMs', 'floorState', 'phase']);
});

test('intent and completed updates are not active escalations; requested speech is not proof of audio playback', () => {
  const f = fixture(), rows: (Parameters<typeof sessionActivity>[1][number] & { escalationIntended?: boolean })[] = [{ id: 'v-intended', state: 'answered', escalationIntended: true }];
  assert.equal(sessionActivity(f.bridge, rows, new Map(), 1000).activeEscalations, 0);
  rows[0].updates = [{ replyText: 'PRIVATE_RESULT' }];
  assert.equal(sessionActivity(f.bridge, rows, new Map([['v-intended', 0]]), 1000).activeEscalations, 0);
  f.bridge.drainingReply = { queuedAtMs: 0, emittedAtMs: 800 };
  assert.equal(sessionActivity(f.bridge, [], new Map(), 1000).phase, 'reply_ready');
  f.setAssistant(true); assert.equal(sessionActivity(f.bridge, [], new Map(), 1000).phase, 'speaking');
  f.setUser(true); assert.equal(sessionActivity(f.bridge, [], new Map(), 1000).phase, 'listening');
  f.bridge.closed = true;
  assert.deepEqual(sessionActivity(f.bridge, rows, new Map([['v-intended', 0]]), 1000), { phase: 'closed', elapsedMs: 0, floorState: 'idle', activeEscalations: 0 });
});
