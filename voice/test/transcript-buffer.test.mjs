import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TranscriptBuffer } from '../src/transcript-buffer.mjs';

function bufferAtSessionTime(options = {}) {
  return new TranscriptBuffer({ now: () => 300_000, sessionStartMs: 0, ...options });
}

function push(buffer, event) { return buffer.push(event).accepted; }

function delta(role, text, startMs, endMs = startMs, id) {
  return { type: `session.${role === 'user' ? 'input' : 'output'}_transcript.delta`,
    delta: text, start_ms: startMs, end_ms: endMs, event_id: id };
}

test('concatenates deltas verbatim, preserving spaces, punctuation and newlines', () => {
  const buffer = bufferAtSessionTime();
  for (const text of ['  Hello', ' there,\n', 'world! ']) push(buffer, delta('user', text, 100));
  assert.deepEqual(buffer.assembleForDelegation(100), {
    empty: false, latestUserText: '  Hello there,\nworld! ', promptText: 'User:   Hello there,\nworld! ', maxEndMs: 100,
    segmentCount: 3, firstSegmentStartMs: 100, lastSegmentEndMs: 100,
  });
});

test('assembles chronological dialogue context and extracts the latest user request', () => {
  const buffer = bufferAtSessionTime();
  push(buffer, delta('assistant', 'Alpha and Beta.', 200));
  push(buffer, delta('user', 'Which tasks?', 100));
  push(buffer, delta('user', 'Put Beta first.', 300));
  assert.deepEqual(buffer.assembleForDelegation(300), {
    empty: false, latestUserText: 'Put Beta first.',
    promptText: 'User: Which tasks?\nAssistant: Alpha and Beta.\nUser: Put Beta first.',
    maxEndMs: 300,
    segmentCount: 3, firstSegmentStartMs: 100, lastSegmentEndMs: 300,
  });
});

test('replayed event IDs are ignored across both transcript roles', () => {
  const buffer = bufferAtSessionTime();
  const input = delta('user', 'Hello.', 100, 120, 'input-1');
  const output = delta('assistant', 'Hi.', 110, 130, 'output-1');
  assert.equal(push(buffer, input), true); assert.equal(push(buffer, output), true);
  assert.equal(push(buffer, input), false); assert.equal(push(buffer, output), false);
  assert.equal(push(buffer, delta('assistant', 'Do not duplicate.', 120, 130, 'input-1')), false);
  assert.equal(buffer.assembleForDelegation(130).promptText, 'User: Hello.\nAssistant: Hi.');
});

test('events without IDs remain independent rather than being deduplicated by timestamp or text', () => {
  const buffer = bufferAtSessionTime();
  push(buffer, delta('user', 'yes ', 100)); push(buffer, delta('user', 'yes ', 100));
  assert.equal(buffer.assembleForDelegation(100).latestUserText, 'yes yes ');
});

test('equal start times preserve insertion sequence across speakers', () => {
  const buffer = bufferAtSessionTime();
  push(buffer, delta('user', 'First.', 100));
  push(buffer, delta('assistant', 'Acknowledged.', 100));
  push(buffer, delta('user', 'Latest.', 100));
  assert.equal(buffer.assembleForDelegation(100).promptText, 'User: First.\nAssistant: Acknowledged.\nUser: Latest.');
  assert.equal(buffer.assembleForDelegation(100).latestUserText, 'Latest.');
});

test('overlapping input/output deltas stay in separate dialogue lines', () => {
  const buffer = bufferAtSessionTime();
  push(buffer, delta('user', 'Tell me ', 100, 300));
  push(buffer, delta('assistant', 'Sure', 150, 350));
  push(buffer, delta('user', 'more.', 100, 400));
  push(buffer, delta('assistant', '.', 150, 450));
  assert.deepEqual(buffer.assembleForDelegation(400), {
    empty: false, latestUserText: 'Tell me more.', promptText: 'User: Tell me more.\nAssistant: Sure.', maxEndMs: 400,
    segmentCount: 4, firstSegmentStartMs: 100, lastSegmentEndMs: 450,
  });
});

test('late, out-of-order trailing deltas are included when assembly is retried after the grace window', () => {
  const buffer = bufferAtSessionTime();
  push(buffer, delta('user', 'What is ', 100, 200, 'question-start'));
  assert.equal(buffer.assembleForDelegation(200).latestUserText, 'What is ');
  push(buffer, delta('user', 'task?', 250, 450, 'question-end'));
  push(buffer, delta('user', 'the next ', 200, 300, 'question-middle'));
  assert.equal(buffer.assembleForDelegation(200).latestUserText, 'What is the next task?');
});

test('the first request uses the whole buffer up to the inclusive trailing allowance', () => {
  const buffer = bufferAtSessionTime();
  push(buffer, delta('user', 'Old context.', 1000));
  push(buffer, delta('user', 'Earlier question.', 70_000));
  push(buffer, delta('assistant', 'Earlier answer.', 70_001));
  push(buffer, delta('user', 'Current request.', 100_000));
  push(buffer, delta('assistant', 'Current acknowledgement.', 102_000));
  push(buffer, delta('user', 'too far ahead', 102_001));
  const result = buffer.assembleForDelegation(100_000);
  assert.equal(result.promptText, 'User: Old context.\nUser: Earlier question.\nAssistant: Earlier answer.\nUser: Current request.\nAssistant: Current acknowledgement.');
  assert.equal(result.latestUserText, 'Current request.');
  assert.equal(buffer.assembleForDelegation(100_000, { lookbackMs: 500 }).promptText,
    'User: Current request.\nAssistant: Current acknowledgement.');
});

test('empty, assistant-only and whitespace-only latest user speech report empty', () => {
  const buffer = bufferAtSessionTime();
  assert.deepEqual(buffer.assembleForDelegation(0), { empty: true, latestUserText: '', promptText: '', maxEndMs: null,
    segmentCount: 0, firstSegmentStartMs: null, lastSegmentEndMs: null });
  push(buffer, delta('assistant', 'Hello.', 100));
  assert.equal(buffer.assembleForDelegation(100).empty, true);
  push(buffer, delta('user', 'Earlier request.', 200));
  push(buffer, delta('assistant', 'Earlier reply.', 300));
  push(buffer, delta('user', ' \n\t', 400));
  const result = buffer.assembleForDelegation(400);
  assert.equal(result.empty, true); assert.equal(result.latestUserText, ' \n\t');
});

test('prunes beyond the default 600-second horizon without letting late arrivals rewind it', () => {
  const buffer = bufferAtSessionTime({ now: () => 700_000 });
  push(buffer, delta('user', 'expired', 0, 1));
  push(buffer, delta('user', 'Boundary question.', 2, 2));
  push(buffer, delta('assistant', 'Recent context.', 599_999, 600_000));
  push(buffer, delta('user', 'Current request.', 600_001, 600_002));
  assert.equal(push(buffer, delta('user', 'late expired replay', 0, 1)), false);
  push(buffer, delta('assistant', 'Late context.', 599_998, 600_000));
  assert.equal(buffer.assembleForDelegation(600_002).promptText,
    'User: Boundary question.\nAssistant: Late context.\nAssistant: Recent context.\nUser: Current request.');
});

test('separate user questions without assistant speech remain separate turns', () => {
  const buffer = bufferAtSessionTime();
  push(buffer, delta('user', 'What is on my queue?', 1000, 1400));
  push(buffer, delta('user', 'And what is blocked?', 1600, 2100));
  assert.deepEqual(buffer.assembleForDelegation(2100), {
    empty: false, latestUserText: 'And what is blocked?',
    promptText: 'User: What is on my queue?\nUser: And what is blocked?',
    maxEndMs: 2100,
    segmentCount: 2, firstSegmentStartMs: 1000, lastSegmentEndMs: 2100,
  });
  push(buffer, delta('user', 'An unfinished old clause', 3000));
  push(buffer, delta('user', 'A new request', 6000));
  assert.equal(buffer.assembleForDelegation(6000).latestUserText, 'A new request');
});

test('per-delta starts and an assistant backchannel preserve the complete unfinished user turn', () => {
  const buffer = bufferAtSessionTime();
  push(buffer, delta('user', 'Move task alpha ', 1000, 1400));
  push(buffer, delta('assistant', 'mm-hmm', 1500, 1700));
  push(buffer, delta('user', 'to rank one.', 1800, 2200));
  assert.deepEqual(buffer.assembleForDelegation(2200), {
    empty: false, latestUserText: 'Move task alpha to rank one.',
    promptText: 'User: Move task alpha to rank one.\nAssistant: mm-hmm',
    maxEndMs: 2200,
    segmentCount: 3, firstSegmentStartMs: 1000, lastSegmentEndMs: 2200,
  });
});

test('one outlier timestamp cannot advance retention or prevent later valid pushes', () => {
  const buffer = bufferAtSessionTime();
  push(buffer, delta('user', 'Valid context.', 0, 0));
  assert.equal(push(buffer, delta('user', 'bad end', 100, 1e12, 'bad-id')), false);
  assert.equal(push(buffer, delta('user', 'bad jump', 1e12, 1e12, 'bad-jump')), false);
  assert.equal(push(buffer, delta('user', 'Valid request.', 200, 300, 'bad-id')), true);
  assert.equal(buffer.assembleForDelegation(300).latestUserText, 'Valid request.');
  const empty = bufferAtSessionTime();
  assert.equal(push(empty, delta('user', 'bad initial duration', 0, 1e12)), false);
  assert.equal(push(empty, delta('user', 'Valid first speech.', 100, 200)), true);
});

test('conflicting text on a duplicate event_id never replaces the first accepted delta', () => {
  const buffer = bufferAtSessionTime();
  assert.equal(push(buffer, delta('user', 'First wins.', 100, 200, 'same-id')), true);
  assert.equal(push(buffer, delta('user', 'Conflicting replacement.', 100, 200, 'same-id')), false);
  assert.equal(buffer.assembleForDelegation(200).latestUserText, 'First wins.');
});

test('afterMs isolates new speech strictly after a consumed transcript boundary', () => {
  const buffer = bufferAtSessionTime();
  push(buffer, delta('user', 'What is next?', 1000));
  push(buffer, delta('user', ' Never mind.', 1100));
  assert.equal(buffer.assembleForDelegation(1100, { afterMs: 1000 }).latestUserText, ' Never mind.');
  assert.equal(buffer.assembleForDelegation(1000, { afterMs: 1000, lookbackMs: 0 }).latestUserText, ' Never mind.');
});

test('custom retention windows prune expired segments but keep the boundary', () => {
  const buffer = bufferAtSessionTime({ maxWindowMs: 100 });
  push(buffer, delta('user', 'expired', 0, 0));
  push(buffer, delta('assistant', 'boundary', 1, 1));
  push(buffer, delta('user', 'latest', 101, 101));
  assert.equal(buffer.assembleForDelegation(101).promptText, 'User: latest');
  assert.equal(push(buffer, delta('user', 'at the boundary', 1, 1)), true);
  assert.equal(push(buffer, delta('user', 'expired replay', 0, 0)), false);
});

test('deduplication retains the last 2000 IDs and evicts older IDs', () => {
  const buffer = bufferAtSessionTime();
  push(buffer, delta('user', 'A', 0, 0, 'old-id'));
  for (let i = 1; i <= 2000; i++) push(buffer, delta('user', '', i, i, `new-${i}`));
  assert.equal(push(buffer, delta('user', 'B', 2001, 2001, 'old-id')), true);
  assert.equal(push(buffer, delta('user', 'C', 2002, 2002, 'old-id')), false);
  assert.equal(buffer.assembleForDelegation(2002).latestUserText, 'A B');
});

test('unrelated or malformed events are ignored and do not consume transcript event IDs', () => {
  const buffer = bufferAtSessionTime();
  for (const event of [null, {}, { type: 'session.output_audio.delta', delta: 'audio', start_ms: 0, end_ms: 1 },
    { ...delta('user', 'bad', 0), delta: null }, delta('user', 'bad', -1),
    delta('user', 'bad', NaN), delta('user', 'bad', 2, 1), delta('user', 'bad', 0, Infinity)]) {
    assert.equal(push(buffer, event), false);
  }
  assert.deepEqual(buffer.assembleForDelegation(0), { empty: true, latestUserText: '', promptText: '', maxEndMs: null,
    segmentCount: 0, firstSegmentStartMs: null, lastSegmentEndMs: null });
  assert.equal(push(buffer, { ...delta('user', 'bad', 0, 0, 'valid-later'), delta: null }), false);
  assert.equal(push(buffer, delta('user', 'Valid.', 0, 0, 'valid-later')), true);
  assert.equal(buffer.assembleForDelegation(0).latestUserText, 'Valid.');
});

test('speech after a long pause stays available within the retention window', () => {
  const buffer = bufferAtSessionTime();
  assert.equal(push(buffer, delta('user', 'Before the pause.', 0, 1000)), true);
  assert.equal(push(buffer, delta('user', 'After a long pause.', 151_000, 151_000)), true);
  assert.equal(push(buffer, delta('user', 'Still working.', 160_000, 160_000)), true);
  const result = buffer.assembleForDelegation(160_000);
  assert.equal(result.latestUserText, 'Still working.');
  assert.ok(result.promptText.includes('Before the pause.'));
});

test('a two-minute pause is allowed within the ten-minute retention window', () => {
  const buffer = bufferAtSessionTime();
  push(buffer, delta('user', 'First question.', 0, 1000));
  assert.equal(push(buffer, delta('user', 'Second question.', 121_000, 122_000)), true);
  assert.equal(buffer.assembleForDelegation(122_000).latestUserText, 'Second question.');
});

test('an outlier as the very first event cannot poison later real transcript timestamps', () => {
  const buffer = bufferAtSessionTime();
  assert.equal(push(buffer, delta('user', 'Outlier.', 1e12, 1e12, 'outlier')), false);
  assert.equal(push(buffer, delta('user', 'Real speech.', 200, 200, 'real')), true);
  assert.equal(buffer.assembleForDelegation(200).latestUserText, 'Real speech.');
  assert.equal(buffer.assembleForDelegation(200).maxEndMs, 200);
});

test('joining changing start times inserts a missing space but preserves supplied whitespace', () => {
  const buffer = bufferAtSessionTime();
  push(buffer, delta('user', 'check the queue', 1000, 1300));
  push(buffer, delta('user', 'also my calendar', 1500, 1800));
  push(buffer, delta('user', ' and workers', 1900, 2200));
  assert.equal(buffer.assembleForDelegation(2200).latestUserText, 'check the queue also my calendar and workers');
  const sameStart = bufferAtSessionTime();
  push(sameStart, delta('user', 'check ', 1000));
  push(sameStart, delta('user', 'calen', 1500));
  push(sameStart, delta('user', 'dar', 1500));
  assert.equal(sameStart.assembleForDelegation(1500).latestUserText, 'check calendar');
});

test('assembly reports the maximum end time of selected user speech only', () => {
  const buffer = bufferAtSessionTime();
  push(buffer, delta('user', 'Current.', 1000, 1700));
  push(buffer, delta('assistant', 'Backchannel.', 1500, 2300));
  push(buffer, delta('user', 'Outside the assembly window.', 5000, 6000));
  assert.equal(buffer.assembleForDelegation(1800).maxEndMs, 1700);
});

test('first-event outliers below the absolute ceiling cannot poison the session clock', () => {
  let elapsed = 0;
  const buffer = new TranscriptBuffer({ now: () => elapsed, sessionStartMs: 0 });
  assert.equal(push(buffer, delta('user', 'Outlier.', 500_000, 500_000)), false);
  assert.equal(push(buffer, delta('user', 'Real speech.', 200, 200)), true);
  assert.equal(push(buffer, delta('user', 'Still real.', 5000, 5000)), true);
  assert.equal(buffer.assembleForDelegation(5000).latestUserText, 'Still real.');
  elapsed = 151_000;
  assert.equal(push(buffer, delta('user', 'After a real long pause.', 151_000, 151_000)), true);
  assert.equal(buffer.assembleForDelegation(151_000).latestUserText, 'After a real long pause.');
});

test('post-dispatch speech is retained even when it looks like a continuation', () => {
  const buffer = bufferAtSessionTime();
  push(buffer, delta('user', 'What is the top item', 1000, 1700));
  push(buffer, delta('user', ' in my queue?', 1850, 2300));
  assert.equal(buffer.assembleForDelegation(9000, { afterMs: 1700 }).empty, false);
  assert.equal(buffer.assembleForDelegation(9000, { afterMs: 1700 }).latestUserText, 'What is the top item in my queue?');
  push(buffer, delta('user', 'actually the second task', 3000, 4200));
  assert.equal(buffer.assembleForDelegation(4300, { afterMs: 1700 }).latestUserText, 'actually the second task');
});


test('push reports ceiling diagnostics without transcript text, with a configurable generous margin', () => {
  const buffer = new TranscriptBuffer({ now: () => 1000, sessionStartMs: 0, futureMarginMs: 10000 });
  const rejected = buffer.push(delta('user', 'private transcript text', 12000, 13000, 'later'));
  assert.deepEqual(rejected, { accepted: false, reason: 'ceiling', endMs: 13000, elapsedMs: 1000, ceilingMs: 11000 });
  assert.ok(!JSON.stringify(rejected).includes('private transcript text'));
  const generous = new TranscriptBuffer({ now: () => 1000, sessionStartMs: 0 });
  assert.equal(generous.futureMarginMs, 120000);
  assert.equal(generous.push(delta('user', 'Ahead of wall time.', 12000, 13000)).accepted, true);
  for (const futureMarginMs of [-1, Infinity, NaN]) assert.throws(() => new TranscriptBuffer({ futureMarginMs }));
});

test('push distinguishes malformed, duplicate and expired events and exposes newest user timing only', () => {
  const buffer = new TranscriptBuffer({ now: () => 300000, sessionStartMs: 0, maxWindowMs: 100 });
  assert.equal(buffer.push(null).reason, 'invalid');
  assert.equal(buffer.push(delta('user', 'First.', 0, 0, 'one')).accepted, true);
  assert.equal(buffer.push(delta('user', 'Replay.', 0, 0, 'one')).reason, 'duplicate');
  assert.equal(buffer.push(delta('user', 'Latest.', 200, 220)).accepted, true);
  assert.equal(buffer.push(delta('user', 'Too old.', 0, 0)).reason, 'expired');
  assert.deepEqual(buffer.newestUserTiming(), { startMs: 200, endMs: 220 });
});

test('a finite consumed boundary replaces lookback and includes a complete 60-second turn', () => {
  const buffer = bufferAtSessionTime();
  push(buffer, delta('user', 'Delivered request.', 1000, 1500));
  push(buffer, delta('assistant', 'Old answer.', 2000, 3000));
  const words = Array.from({ length: 60 }, (_, i) => i === 0 ? 'Beginning' : `word${i}`);
  for (const [i, word] of words.entries()) push(buffer, delta('user', word, 10_000 + i * 1000, 11_000 + i * 1000));
  push(buffer, delta('assistant', 'New acknowledgement.', 70_001, 70_100));
  push(buffer, delta('user', 'Outside the trailing allowance.', 72_001));
  const result = buffer.assembleForDelegation(70_000, { afterMs: 1500, lookbackMs: 0 });
  assert.equal(result.promptText, `User: ${words.join(' ')}\nAssistant: New acknowledgement.`);
  assert.equal(result.segmentCount, 61);
  assert.equal(result.firstSegmentStartMs, 10_000);
  assert.equal(result.lastSegmentEndMs, 70_100);
  assert.equal(result.maxEndMs, 70_000);
});

test('a consumed cutoff inside a user turn rewinds to its beginning, including across a backchannel', () => {
  const buffer = bufferAtSessionTime();
  push(buffer, delta('user', 'Earlier delivered question.', 100));
  push(buffer, delta('assistant', 'Old answer.', 200));
  push(buffer, delta('user', 'Move task alpha', 5000, 5400));
  push(buffer, delta('assistant', 'mm-hmm', 5500, 5700));
  push(buffer, delta('user', 'to rank one.', 5800, 6200));
  const result = buffer.assembleForDelegation(6200, { afterMs: 5400, includeUserTurns: true });
  assert.equal(result.promptText, 'User: Move task alpha to rank one.\nAssistant: mm-hmm');
  assert.deepEqual(result.userTexts, ['Move task alpha to rank one.']);
  assert.deepEqual(result.newUserTexts, ['to rank one.']);
  assert.equal(result.firstSegmentStartMs, 5000);
  assert.equal(result.segmentCount, 3);
  assert.equal(buffer.assembleForDelegation(6200, { afterMs: result.maxEndMs }).empty, true);
});

test('leading assistant segments are dropped without losing later deltas from that assistant turn', () => {
  const buffer = bufferAtSessionTime();
  push(buffer, delta('assistant', 'Old acknowledgement', 1000, 1200));
  push(buffer, delta('user', 'New question?', 1300, 1500));
  push(buffer, delta('assistant', 'New acknowledgement.', 1600, 1800));
  assert.equal(buffer.assembleForDelegation(1800, { afterMs: 900 }).promptText,
    'User: New question?\nAssistant: New acknowledgement.');
});

test('an explicit lookback cutoff also preserves whole user turns', () => {
  const buffer = bufferAtSessionTime();
  push(buffer, delta('user', 'Beginning', 1000, 1900));
  push(buffer, delta('user', 'and end.', 2000, 2900));
  assert.equal(buffer.assembleForDelegation(2900, { lookbackMs: 1000 }).promptText, 'User: Beginning and end.');
});

test('timing bounds include overlapping segments whose end times are out of start order', () => {
  const buffer = bufferAtSessionTime();
  push(buffer, delta('user', 'Question?', 1000, 5000));
  push(buffer, delta('assistant', 'Acknowledgement.', 2000, 3000));
  const result = buffer.assembleForDelegation(3000);
  assert.equal(result.firstSegmentStartMs, 1000);
  assert.equal(result.lastSegmentEndMs, 5000);
});

test('unhandledUserTurn preserves punctuation-separated speech within 1500 ms, ignores narration and supports removeSegments', () => {
  const buffer = bufferAtSessionTime();
  buffer.markCanvasTainted();
  push(buffer, { ...delta('assistant', 'Next', 500, 700), event_id: 'narr-1' });
  buffer.push({ type: 'session.output_transcript.delta', delta: 'Next', start_ms: 800, end_ms: 900 }, { source: 'narration' });
  assert.equal(buffer.unhandledUserTurn(), null);
  push(buffer, delta('user', "What's on this page?", 1000, 1400));
  push(buffer, delta('user', ' Next.', 1900, 2200));
  assert.deepEqual(buffer.unhandledUserTurn(), {
    text: "What's on this page? Next.",
    startMs: 1000,
    endMs: 2200,
    seqs: [2, 3],
    maxSeq: 3,
  });
  push(buffer, delta('user', 'Next.', 5000, 5200));
  push(buffer, delta('assistant', 'On it.', 5300, 5400));
  push(buffer, delta('user', ' Actually no, stay.', 5600, 6200));
  assert.deepEqual(buffer.unhandledUserTurn({ afterSeq: 3 }), {
    text: 'Next. Actually no, stay.',
    startMs: 5000,
    endMs: 6200,
    seqs: [4, 6],
    maxSeq: 6,
  });
  push(buffer, { ...delta('user', 'next ', 9000, 9100), event_id: 'cmd-a' });
  push(buffer, { ...delta('user', 'page', 9000, 9300), event_id: 'cmd-b' });
  const cmdTurn = buffer.unhandledUserTurn({ afterSeq: 3 });
  assert.deepEqual(cmdTurn, { text: 'next page', startMs: 9000, endMs: 9300, seqs: [7, 8], maxSeq: 8 });
  buffer.removeSegments(cmdTurn.seqs);
  assert.equal(buffer.unhandledUserTurn({ afterSeq: 6 }), null);
  assert.equal(push(buffer, { ...delta('user', 'next ', 9000, 9100), event_id: 'cmd-a' }), false);
});
