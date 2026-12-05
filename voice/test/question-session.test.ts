import assert from 'node:assert/strict';
import { test } from 'node:test';
import { VoiceBridge } from '../src/bridge.mjs';
import {
  QuestionSession,
  matchOption,
  questionsHash,
  validQuestions,
  type QuestionAudioSample,
  type QuestionBinding,
  type QuestionItem,
  type QuestionNoticePayload,
  type QuestionTimerHandle,
} from '../src/question-session.ts';
import { DEFAULT_SETTINGS } from '../src/settings-schema.ts';

const questions: QuestionItem[] = [{ question: 'Which color?', header: 'Color', multiSelect: false,
  options: [{ label: 'Ocean blue', description: 'Cool' }, { label: 'Forest green', description: 'Natural' }] }];
const binding: QuestionBinding = { sessionId: 'orch-session', terminalId: 'fixture-orch', interactivePid: 42,
  toolUseId: 'toolu_question', questionsHash: questionsHash(questions) };
function clock() {
  let time = 0, seq = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    now: () => time,
    setTimer(fn: () => void, ms: number): number { timers.set(++seq, { at: time + ms, fn }); return seq; },
    clearTimer(id: QuestionTimerHandle | null | undefined): void { if (typeof id === 'number') timers.delete(id); },
    timers,
    advance(ms: number): void {
      const target = time + ms;
      for (;;) {
        const next = [...timers].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!next) break;
        timers.delete(next[0]); time = next[1].at; next[1].fn();
      }
      time = target;
    },
  };
}
function fixture() {
  const time = clock();
  const events: Array<{ content?: string }> = [];
  const requests: unknown[] = [];
  const logs: Array<Record<string, unknown>> = [];
  const bridge = new VoiceBridge({ ...time, sessionId: 'fixture-live', config: { sessionStartMs: 0 },
    sendSideband: (e: { content?: string }) => events.push(e),
    sendToOrchestrator: (r: unknown) => requests.push(r),
    log: (e: Record<string, unknown>) => logs.push(e) });
  const session: QuestionSession = bridge.questions;
  const opened = session.start(binding, questions, 75000);
  const transcript = (role: 'user' | 'assistant', text: string, start = time.now(), end = start + 100) => bridge.onSidebandEvent({
    type: `session.${role === 'user' ? 'input' : 'output'}_transcript.delta`, delta: text, start_ms: start, end_ms: end });
  const user = (text: string): void => { time.advance(1); transcript('user', text); time.advance(1500); };
  const audioActivity = (sample: QuestionAudioSample): void => (bridge.onAudioActivity as (s: QuestionAudioSample) => void)(sample);
  const readback = (): void => {
    const index = session.current!.selected!;
    transcript('assistant', `Option ${index === 0 ? 'one' : 'two'}. ${questions[0].options[index].label}. Say yes to confirm.`);
    audioActivity({ role: 'assistant', rms: 0.1, startMs: time.now(), endMs: time.now() + 500 });
    time.advance(1000);
  };
  return { bridge, session, opened, time, events, requests, logs, transcript, user, readback, audioActivity };
}

test('single question validation rejects unsupported or indistinguishable questions', () => {
  assert.equal(validQuestions(questions), true);
  for (const input of [null, [], [questions[0], questions[0]], [{ ...questions[0], multiSelect: true }],
    [{ ...questions[0], options: [] }], [{ ...questions[0], header: '' }], [{ ...questions[0], question: 'x'.repeat(1001) }],
    [{ ...questions[0], options: [{ label: 'same', description: '' }, { label: 'SAME!', description: '' }] }]]) assert.equal(validQuestions(input), false);
});

test('deterministic numbers, ordinals, labels and conservative token matching', () => {
  const cases: Array<[string, number]> = [['one', 0], ['the first one', 0], ['option 2', 1], ['second option', 1], ['Forest green', 1], ['I choose Ocean blue please', 0]];
  for (const [text, index] of cases) {
    assert.deepEqual(matchOption(text, questions[0].options), { kind: 'option', index });
  }
  assert.deepEqual(matchOption('use ocean blue color', [{ label: 'Use ocean blue', description: '' }, { label: 'Forest green', description: '' }]), { kind: 'option', index: 0 });
  for (const text of ['four', 'blue green', 'one or two', 'yes']) assert.equal(matchOption(text, questions[0].options).kind, 'ambiguous');
  for (const text of ['neither', 'other', 'skip', 'later']) assert.equal(matchOption(text, questions[0].options).kind, 'fallback');
  assert.equal(matchOption('use blue', [{ label: 'use blue now' }, { label: 'use blue later' }]).kind, 'ambiguous');
});

test('a settled choice, observed read-back audio, and separate yes return the bound label', async () => {
  const f = fixture(), waiting = f.session.wait(f.opened.qid, binding);
  f.user('second'); assert.equal(f.session.current!.phase, 'reading');
  assert.ok(f.events.at(-1)?.content?.includes('Forest green'));
  f.readback(); f.user('yes');
  const answer = await waiting;
  assert.deepEqual(answer, { ...f.opened, outcome: 'answered', answers: { 'Which color?': 'Forest green' } });
  assert.equal(f.session.active, false); assert.equal(f.requests.length, 0);
  assert.ok(!JSON.stringify(f.logs).includes('Forest green'));
  f.bridge.onSidebandEvent({ type: 'session.delegation.created', offset_ms: f.bridge.consumedThroughMs, delegation: { id: 'answer', target: 'client' } });
  f.time.advance(1000); assert.equal(f.requests.length, 0);
});

test('fragmented choice and confirmation are matched as complete turns', () => {
  const f = fixture(); f.time.advance(1);
  f.transcript('user', 'option ', 1, 50); f.time.advance(200); f.transcript('user', 'two', 1, 300);
  f.time.advance(1499); assert.equal(f.session.current!.selected, null); f.time.advance(1); assert.equal(f.session.current!.selected, 1);
  f.readback(); const start = f.time.now() + 1; f.time.advance(1); f.transcript('user', 'yes', start);
  f.time.advance(200); f.transcript('user', ' wait', start, start + 300); f.time.advance(1500);
  assert.equal(f.session.current!.result!.outcome, 'ambiguous');
});

for (const mode of ['assistant-echo', 'pre-readback', 'overlap', 'no-audio', 'no-text', 'missing-timestamps', 'silence-only', 'early-audio-onset', 'later-audio']) {
  test(`confirmation refuses ${mode}`, () => {
    const f = fixture(); f.user('two');
    if (mode !== 'no-text') f.transcript('assistant', 'Option two. Forest green. Say yes to confirm.');
    if (!['no-audio', 'missing-timestamps'].includes(mode)) f.audioActivity({ role: 'assistant', rms: mode === 'silence-only' ? 0 : .1, startMs: f.time.now(), endMs: f.time.now() + 500 });
    if (mode === 'missing-timestamps') f.audioActivity({ role: 'assistant', rms: .1 });
    const audioEnd = f.time.now() + 500; f.time.advance(1000);
    if (mode === 'assistant-echo') f.transcript('assistant', 'yes');
    else if (mode === 'pre-readback') f.transcript('user', 'yes', 1, 100);
    else if (mode === 'overlap') f.transcript('user', 'yes', audioEnd - 100, audioEnd + 200);
    else {
      if (mode === 'early-audio-onset') f.audioActivity({ role: 'user', rms: .1, startMs: audioEnd - 100, endMs: f.time.now() });
      f.transcript('user', 'yes');
      if (mode === 'later-audio') f.audioActivity({ role: 'assistant', rms: .1, startMs: f.time.now(), endMs: f.time.now() + 2000 });
    }
    f.time.advance(2000); assert.equal(f.session.current!.result, null);
    f.time.advance(75000); assert.equal(f.session.current!.result!.outcome, 'timeout');
  });
}

test('correction reads back again and requires a new post-audio confirmation', async () => {
  const f = fixture(); f.user('two'); f.readback(); f.user('no, the first one');
  assert.equal(f.session.current!.selected, 0); assert.equal(f.session.current!.audioSeen, false);
  f.readback(); f.user('yes'); assert.equal(f.session.current!.result!.answers!['Which color?'], 'Ocean blue');
});

test('a plain no asks again; the second no, ambiguity, stop and skip fall through', () => {
  const f = fixture(); f.user('two'); f.readback(); f.user('no'); assert.equal(f.session.current!.phase, 'select');
  f.user('one'); f.readback(); f.user('no'); assert.equal(f.session.current!.result!.outcome, 'declined');
  const expectedOutcomes: Array<[string, string]> = [
    ['I cannot tell', 'ambiguous'],
    ['stop', 'declined'],
    ['skip', 'declined'],
  ];
  for (const [text, expected] of expectedOutcomes) {
    const g = fixture(); g.user(text); assert.equal(g.session.current!.result!.outcome, expected);
  }
});

test('timeout, supersession, stale bindings and duplicate waits cannot deliver answers', async () => {
  const f = fixture();
  for (const patch of [{ toolUseId: 'different' }, { questionsHash: '0'.repeat(64) }, { sessionId: 'other' }, { interactivePid: 99 }]) {
    assert.equal(await f.session.wait(f.opened.qid, { ...binding, ...patch }), null);
  }
  assert.equal(await f.session.wait('q-stale', binding), null);
  const oldWait = f.session.wait(f.opened.qid, binding);
  assert.equal(await f.session.wait(f.opened.qid, binding), null);
  const next = f.session.start({ ...binding, toolUseId: 'toolu_new' }, questions, 75000);
  assert.equal((await oldWait)!.outcome, 'superseded'); assert.equal(await f.session.wait(f.opened.qid, binding), null);
  const newWait = f.session.wait(next.qid, { ...binding, toolUseId: 'toolu_new' });
  f.time.advance(74999); assert.equal(f.session.current!.result, null); f.time.advance(1);
  assert.equal((await newWait)!.outcome, 'timeout');
});

test('close, disable, disconnect and cancelled queued read-backs release waiters', async () => {
  const cases: Array<['close' | 'disable' | 'disconnect', string]> = [
    ['close', 'closed'],
    ['disable', 'disabled'],
    ['disconnect', 'disconnected'],
  ];
  for (const [mode, expected] of cases) {
    const f = fixture(), controller = new AbortController();
    const waiting = f.session.wait(f.opened.qid, binding, controller.signal);
    if (mode === 'close') f.bridge.onSidebandEvent({ type: 'session.closed' });
    if (mode === 'disable') f.bridge.onSettingsReload(DEFAULT_SETTINGS);
    if (mode === 'disconnect') controller.abort();
    assert.equal((await waiting)!.outcome, expected);
    assert.equal(f.session.active, false);
  }
  const f = fixture(), controller = new AbortController(); controller.abort();
  assert.equal((await f.session.wait(f.opened.qid, binding, controller.signal))!.outcome, 'disconnected');
  const time = clock(), notices: QuestionNoticePayload[] = [];
  const session = new QuestionSession({ ...time, floor: {}, sessionStartMs: 0,
    enqueueNotice: n => { notices.push(n); return true; }, dropNotice() {}, log() {} });
  session.start(binding, questions, 75000); session.readBack(session.current!, 0); session.cancel('closed');
  notices.at(-1)!.onEmit(); assert.equal(session.current!.result!.outcome, 'closed');
});

test('unavailable notice delivery falls through; duplicate and invalid transcripts stay inert', () => {
  const time = clock();
  const session = new QuestionSession({ ...time, floor: {}, sessionStartMs: 0, enqueueNotice: () => false, dropNotice() {}, log() {} });
  session.start(binding, questions, 75000); assert.equal(session.current!.result!.outcome, 'unavailable');
  const f = fixture();
  const promptsBefore = f.events.length;
  assert.equal(f.session.active, true);
  assert.equal(f.session.onTranscript({ type: 'unrelated' }), false);
  assert.equal(f.session.onTranscript({ type: 'session.input_transcript.delta', delta: '   ' }), false);
  f.session.onAudio({ role: 'user' });
  assert.equal(f.session.active, true);
  assert.equal(f.session.current!.phase, 'select');
  assert.equal(f.session.current!.selected, null);
  assert.equal(f.session.current!.turn, null);
  assert.equal(f.session.current!.result, null);
  assert.equal(f.session.userAudioStartMs, Infinity);
  assert.equal(f.events.length, promptsBefore);
  const e = { type: 'session.input_transcript.delta', event_id: 'same', delta: 'two', start_ms: 1, end_ms: 2 };
  f.bridge.onSidebandEvent(e); f.bridge.onSidebandEvent(e); f.time.advance(1500);
  assert.equal(f.session.current!.selected, 1);

  const deferredTime = clock();
  let speaking = true;
  const deferredSession = new QuestionSession({
    ...deferredTime,
    floor: { inputMuted: true, isUserSpeaking: () => speaking, userHoldOffMs: 800 },
    sessionStartMs: 0,
    enqueueNotice: n => { n.onEmit?.(); return true; },
    dropNotice() {},
    log() {},
  });
  deferredSession.start(binding, questions, 75000);
  deferredSession.onAudio({ role: 'user', rms: 0.5, startMs: 1010 });
  assert.equal(deferredSession.userAudioStartMs, Infinity);
  deferredSession.onTranscript({ type: 'session.input_transcript.delta', delta: 'two', start_ms: 1010, end_ms: 1020 });
  deferredTime.advance(800);
  assert.equal(deferredSession.current!.selected, null);
  speaking = false;
  deferredTime.advance(800);
  assert.equal(deferredSession.current!.selected, 1);
});
