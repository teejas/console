import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FloorGate, pcm16Rms } from '../src/floor-gate.mjs';

function pcm16SineBase64(amplitude, samples = 240) {
  const buf = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    const value = Math.round(Math.sin((2 * Math.PI * i) / 24) * amplitude * 32767);
    buf.writeInt16LE(value, i * 2);
  }
  return buf.toString('base64');
}

function pcm16SilenceBase64(samples = 240) {
  return Buffer.alloc(samples * 2).toString('base64');
}

test('pcm16Rms distinguishes silence from speech sine waves and fails safe on malformed input', () => {
  assert.equal(pcm16Rms(pcm16SilenceBase64()), 0);
  const loud = pcm16Rms(pcm16SineBase64(0.2));
  assert.ok(loud > 0.13 && loud < 0.15, `expected ~0.141 RMS, got ${loud}`);
  const quiet = pcm16Rms(pcm16SineBase64(0.005));
  assert.ok(quiet > 0.003 && quiet < 0.005);
  // Single-byte base64 (not enough for one 16-bit sample) and malformed inputs fail safe to 0.
  for (const bad of [null, undefined, 123, '', 'ab', 'fake audio', 'not!base64==', Buffer.from([1]).toString('base64')]) {
    assert.equal(pcm16Rms(bad), 0);
  }
});

test('user audio RMS triggers 1500 ms hold-off and resists single quiet frame flapping', () => {
  let time = 1000;
  const gate = new FloorGate({ now: () => time });
  assert.equal(gate.isIdle(), true);
  assert.equal(gate.msUntilIdle(), 0);

  // Quiet noise below threshold does not mark floor busy.
  const quiet = gate.onAudioActivity({ role: 'user', rms: 0.005 });
  assert.deepEqual(quiet, { role: 'user', active: false, changed: false });
  assert.equal(gate.isIdle(), true);

  // Speech frame above threshold marks floor busy and hangs across a brief quiet gap.
  const speech = gate.onAudioActivity({ role: 'user', rms: 0.05 });
  assert.deepEqual(speech, { role: 'user', active: true, changed: true });
  assert.equal(gate.isUserSpeaking(), true);
  assert.equal(gate.isIdle(), false);
  assert.equal(gate.msUntilIdle(), 1500);

  time += 50;
  const gap = gate.onAudioActivity({ role: 'user', rms: 0.001 });
  assert.equal(gap.active, true);
  assert.equal(gap.changed, false);
  assert.equal(gate.msUntilIdle(), 1450);

  time += 1449; // 1499 ms since last loud frame.
  assert.equal(gate.isUserSpeaking(), false);
  assert.equal(gate.isIdle(), false);
  assert.equal(gate.msUntilIdle(), 1);

  time += 1; // 1500 ms since last loud frame.
  assert.equal(gate.isIdle(), true);
  assert.equal(gate.msUntilIdle(), 0);
});

test('muted PTT ignores pre-mute reflected user audio and uses shorter 500 ms hold-off', () => {
  let time = 1000;
  let pending = false;
  const gate = new FloorGate({ now: () => time, hasPendingDelegation: () => pending });

  // User speaks while unmuted, then releases PTT (muted) at t = 1100.
  gate.onAudioActivity({ role: 'user', rms: 0.08 });
  time = 1100;
  gate.onMuteChange(true);
  assert.equal(gate.isUserSpeaking(), false);
  assert.equal(gate.msUntilIdle(), 500);

  // Reflected pre-mute user audio arriving after mute is ignored.
  time = 1200;
  const ignored = gate.onAudioActivity({ role: 'user', rms: 0.3 });
  assert.deepEqual(ignored, { role: 'user', active: false, changed: false });
  assert.equal(gate.msUntilIdle(), 400);

  // Pending delegation blocks idle even while muted and silent.
  pending = true;
  assert.equal(gate.msUntilIdle(), Infinity);
  assert.equal(gate.isIdle(), false);
  pending = false;

  time = 1599;
  assert.equal(gate.isIdle(), false);
  assert.equal(gate.msUntilIdle(), 1);
  time = 1600;
  assert.equal(gate.isIdle(), true);

  // Unmuting restores the longer hands-free hold-off and tracks audio again.
  gate.onMuteChange(false);
  gate.onAudioActivity({ role: 'user', rms: 0.05 });
  assert.equal(gate.msUntilIdle(), 1500);
});

test('assistant audio and transcript activity enforce 800 ms hold-off', () => {
  let time = 2000;
  const gate = new FloorGate({ now: () => time });

  const loud = gate.onAudioActivity({ role: 'assistant', rms: 0.02 });
  assert.deepEqual(loud, { role: 'assistant', active: true, changed: true });
  assert.equal(gate.isAssistantSpeaking(), true);
  assert.equal(gate.msUntilIdle(), 800);

  time += 799;
  assert.equal(gate.isIdle(), false);
  assert.equal(gate.msUntilIdle(), 1);
  time += 1;
  assert.equal(gate.isIdle(), true);

  // Transcript deltas also hold off assistant and user independently.
  assert.equal(gate.onTranscript({ role: 'assistant', text: '   ' }), false);
  assert.equal(gate.onTranscript({ role: 'assistant', text: 'Hello.' }), true);
  assert.equal(gate.msUntilIdle(), 800);
  assert.equal(gate.onTranscript({ role: 'user', text: 'Wait' }), true);
  assert.equal(gate.msUntilIdle(), 1500);
  assert.equal(gate.onTranscript({ role: 'other', text: 'ignored' }), false);
});

test('explicit boolean audio activity, noteAssistantActivity, invalid inputs, and live config updates', () => {
  let time = 5000;
  const gate = new FloorGate({ now: () => time });

  assert.deepEqual(gate.onAudioActivity(), { role: null, active: false, changed: false });
  assert.deepEqual(gate.onAudioActivity({ role: 'user' }), { role: 'user', active: false, changed: false });

  assert.deepEqual(gate.onAudioActivity({ role: 'user', active: true }), { role: 'user', active: true, changed: true });
  assert.equal(gate.msUntilIdle(), Infinity);
  assert.deepEqual(gate.onAudioActivity({ role: 'user', active: false }), { role: 'user', active: false, changed: true });
  assert.equal(gate.msUntilIdle(), 1500);

  assert.deepEqual(gate.onAudioActivity({ role: 'assistant', active: true }), { role: 'assistant', active: true, changed: true });
  assert.equal(gate.msUntilIdle(), Infinity);
  assert.deepEqual(gate.onAudioActivity({ role: 'assistant', active: false }), { role: 'assistant', active: false, changed: true });

  time += 2000;
  assert.equal(gate.isIdle(), true);
  gate.noteAssistantActivity(time);
  assert.equal(gate.msUntilIdle(), 800);

  gate.updateConfig({ userHoldOffMs: 900, pttUserHoldOffMs: 300, assistantHoldOffMs: 400, userRmsThreshold: 0.05, assistantRmsThreshold: 0.03 });
  assert.equal(gate.msUntilIdle(), 400);
  time += 400;
  assert.equal(gate.isIdle(), true);
  // Below updated user RMS threshold (0.05) is now treated as quiet.
  assert.equal(gate.onAudioActivity({ role: 'user', rms: 0.03 }).active, false);
  assert.equal(gate.onAudioActivity({ role: 'user', rms: 0.06 }).active, true);
  assert.equal(gate.msUntilIdle(), 900);
});

test('blockReason attributes the limiting activity without changing idle timing', () => {
  let time = 1000, pending = false;
  const gate = new FloorGate({ now: () => time, hasPendingDelegation: () => pending });
  assert.equal(gate.blockReason(), 'idle');
  gate.onAudioActivity({ role: 'user', rms: 0.1 });
  assert.equal(gate.blockReason(), 'user_audio');
  time += 30;
  gate.onTranscript({ role: 'user', text: 'Synthetic trailing words.' });
  assert.equal(gate.blockReason(), 'user_transcript');
  pending = true; assert.equal(gate.blockReason(), 'pending_delegation'); pending = false;
  gate.onMuteChange(true);
  gate.onTranscript({ role: 'assistant', text: 'Synthetic response.' });
  assert.equal(gate.blockReason(), 'assistant_transcript');
  gate.onAudioActivity({ role: 'assistant', active: true });
  assert.equal(gate.blockReason(), 'assistant_audio');
  time += 5000; assert.equal(gate.blockReason(), 'assistant_audio');
  gate.onAudioActivity({ role: 'assistant', active: false });
  time += 800; assert.equal(gate.blockReason(), 'idle'); assert.equal(gate.msUntilIdle(), 0);
});
