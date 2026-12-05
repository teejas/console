import { createHash, randomUUID } from 'node:crypto';
import { redactSecrets } from './secret-redaction.mjs';

export const QUESTION_MAX_WINDOW_MS = 75_000;
export const questionsHash = questions => createHash('sha256').update(JSON.stringify(questions)).digest('hex');
const normalized = text => text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const readbackNormalized = text => normalized(text).replace(/\b(one|two|three|four)\b/g, word => String(['one', 'two', 'three', 'four'].indexOf(word) + 1));
const spoken = text => redactSecrets(text).replace(/\s+/g, ' ').trim();
const sameBinding = (a, b) => ['sessionId', 'terminalId', 'interactivePid', 'toolUseId', 'questionsHash'].every(key => a[key] === b[key]);

export function validQuestions(questions) {
  if (!Array.isArray(questions) || questions.length !== 1) return false;
  const q = questions[0];
  if (!q || typeof q.question !== 'string' || !q.question.trim() || q.question.length > 1000
      || typeof q.header !== 'string' || !q.header.trim() || q.header.length > 12
      || (q.multiSelect !== undefined && q.multiSelect !== false)
      || !Array.isArray(q.options) || q.options.length < 2 || q.options.length > 4) return false;
  if (!q.options.every(o => o && typeof o.label === 'string' && o.label.trim() && o.label.length <= 80
      && typeof o.description === 'string' && o.description.length <= 1000)) return false;
  // A redacted or normalized collision cannot be distinguished in the read-back.
  const labels = q.options.map(o => normalized(spoken(o.label)));
  return labels.every(Boolean) && new Set(labels).size === q.options.length;
}

export function matchOption(text, options) {
  let value = normalized(text);
  if (/\b(?:neither|other|skip|later|stop|cancel)\b/.test(value)) return { kind: 'fallback' };
  value = value.replace(/^(?:i would like|i want|i choose|choose|pick|the) /, '').replace(/ please$/, '');
  const ordinal = value.match(/^(?:option |number |the )?(one|two|three|four|first|second|third|fourth|1|2|3|4)(?: one| option)?$/);
  if (ordinal) {
    const index = ['one two three four', 'first second third fourth', '1 2 3 4']
      .map(words => words.split(' ').indexOf(ordinal[1])).find(i => i >= 0);
    return index < options.length ? { kind: 'option', index } : { kind: 'ambiguous' };
  }
  const exact = options.flatMap((o, index) => normalized(o.label) === value ? [index] : []);
  if (exact.length === 1) return { kind: 'option', index: exact[0] };
  const tokens = new Set(value.split(' ').filter(Boolean));
  const scores = options.map((o, index) => {
    const label = new Set(normalized(o.label).split(' '));
    const overlap = [...label].filter(token => tokens.has(token)).length;
    return { index, score: overlap / Math.max(label.size, tokens.size) };
  }).sort((a, b) => b.score - a.score);
  return scores[0].score >= 0.75 && scores[0].score >= 2 * scores[1].score
    ? { kind: 'option', index: scores[0].index } : { kind: 'ambiguous' };
}

// One question per live voice session. Input and audio timestamps share the
// session clock. No model output, HTTP answer body, or permission event selects.
export class QuestionSession {
  /** @param {Record<string, any>} options */
  constructor({ now, setTimer, clearTimer, floor, sessionStartMs, enqueueNotice, dropNotice, log }) {
    this.now = now; this.setTimer = setTimer; this.clearTimer = clearTimer; this.floor = floor;
    this.sessionStartMs = sessionStartMs; this.enqueueNotice = enqueueNotice; this.dropNotice = dropNotice; this.log = log;
    /** @type {any} */
    this.current = null;
    this.userAudioStartMs = Infinity;
  }

  start(binding, questions, windowMs) {
    this.cancel('superseded');
    const qid = `q-${randomUUID()}`;
    const q = { ...binding, qid, questions, createdAtMs: this.now(), phase: 'prompt_queued', result: null,
      waiters: new Set(), noCount: 0, selected: null, turn: null, timer: null, turnTimer: null,
      output: '', outputLastStart: null, textEndMs: null, audioEndMs: null, audioSeen: false, emittedAtMs: null };
    this.current = q; this.userAudioStartMs = Infinity;
    q.timer = this.setTimer(() => this.finish(q, 'timeout'), Math.min(windowMs, QUESTION_MAX_WINDOW_MS));
    const question = questions[0];
    this.say(q, `I have a question. ${spoken(question.header)}. ${spoken(question.question)} `
      + question.options.map((o, i) => `Option ${i + 1}: ${spoken(o.label)}.`).join(' '));
    return { qid, toolUseId: q.toolUseId, questionsHash: q.questionsHash };
  }

  say(q, content, readback = false) {
    this.dropNotice(q.qid);
    if (!this.enqueueNotice({ key: q.qid, content, priority: 'urgent', onEmit: () => {
      if (this.current !== q || q.result) return;
      if (!readback && q.phase === 'prompt_queued') { q.phase = 'select'; q.selectionStartMs = this.now() - this.sessionStartMs; }
      if (readback) {
        q.phase = 'reading'; q.emittedAtMs = this.now();
        q.output = ''; q.outputLastStart = null; q.textEndMs = null; q.audioEndMs = null; q.audioSeen = false;
      }
    } })) this.finish(q, 'unavailable');
  }

  readBack(q, index) {
    q.selected = index; q.phase = 'queued';
    q.expected = readbackNormalized(`Option ${index + 1}. ${spoken(q.questions[0].options[index].label)}. Say yes to confirm.`);
    this.say(q, `Read this choice verbatim: Option ${index + 1}. ${spoken(q.questions[0].options[index].label)}. Say yes to confirm.`, true);
  }

  onAudio(sample) {
    const q = this.current;
    if (!q || q.result) return;
    if (sample.role === 'user' && !this.floor.inputMuted
        && (sample.active === true || sample.rms >= this.floor.userRmsThreshold)) {
      const start = Number.isFinite(sample.startMs) ? sample.startMs : this.now() - this.sessionStartMs;
      this.userAudioStartMs = Math.min(this.userAudioStartMs, start);
      if (q.turn) { q.turn.startMs = Math.min(q.turn.startMs, start); this.scheduleTurn(q); }
    }
    if (sample.role !== 'assistant' || q.phase !== 'reading') return;
    // Without a timestamped audio frame after emission, transcript text alone
    // can never open confirmation. Require audio through the read-back's end.
    if (Number.isFinite(sample.startMs) && Number.isFinite(sample.endMs)
        && sample.startMs >= q.emittedAtMs - this.sessionStartMs && sample.endMs >= sample.startMs) {
      q.audioSeen ||= sample.active === true || sample.rms >= this.floor.assistantRmsThreshold;
      q.audioEndMs = Math.max(q.audioEndMs ?? -Infinity, sample.endMs);
    }
  }

  onTranscript(event) {
    const q = this.current;
    if (!q || q.result) return false;
    if (event.type === 'session.output_transcript.delta') {
      if (q.phase === 'reading' && event.start_ms >= q.emittedAtMs - this.sessionStartMs) {
        if (q.outputLastStart !== event.start_ms && q.output && !/\s$/.test(q.output) && !/^\s/.test(event.delta)) q.output += ' ';
        q.output = (q.output + event.delta).slice(-2000); q.outputLastStart = event.start_ms;
        if (readbackNormalized(q.output).includes(q.expected)) q.textEndMs = event.end_ms;
      }
      return false;
    }
    if (event.type !== 'session.input_transcript.delta' || !event.delta.trim()) return false;
    const startMs = Math.min(event.start_ms, this.userAudioStartMs);
    if (!q.turn) q.turn = { startMs, endMs: event.end_ms, text: '', lastStartMs: event.start_ms, phase: q.phase };
    if (q.turn.lastStartMs !== event.start_ms && q.turn.text && !/\s$/.test(q.turn.text) && !/^\s/.test(event.delta)) q.turn.text += ' ';
    q.turn.text = (q.turn.text + event.delta).slice(-2000);
    q.turn.startMs = Math.min(q.turn.startMs, startMs); q.turn.endMs = Math.max(q.turn.endMs, event.end_ms);
    q.turn.lastStartMs = event.start_ms;
    this.scheduleTurn(q);
    return true;
  }

  scheduleTurn(q) {
    this.clearTimer(q.turnTimer);
    q.turnTimer = this.setTimer(() => {
      if (this.current !== q || q.result) return;
      if (this.floor.isUserSpeaking()) { this.scheduleTurn(q); return; }
      const turn = q.turn; q.turn = null; this.userAudioStartMs = Infinity;
      if (turn) this.handleTurn(q, turn);
    }, Math.max(800, this.floor.userHoldOffMs));
  }

  handleTurn(q, turn) {
    if (turn.startMs < q.createdAtMs - this.sessionStartMs) return;
    const value = normalized(turn.text);
    if (/\b(?:neither|other|skip|later|stop|cancel)\b/.test(value)) { this.finish(q, 'declined'); return; }
    if (q.phase === 'select') {
      if (turn.phase !== 'select' || turn.startMs < q.selectionStartMs) return;
      const match = matchOption(turn.text, q.questions[0].options);
      if (match.kind === 'option') this.readBack(q, match.index);
      else this.finish(q, 'ambiguous');
      return;
    }
    // Capture phase at utterance start, and re-check all later audio before
    // accepting a settled turn. A pre-read-back or overlapping yes is inert.
    const endMs = Math.max(q.audioEndMs ?? Infinity, q.textEndMs ?? Infinity);
    if (turn.phase !== 'reading' || q.phase !== 'reading' || !q.audioSeen
        || turn.startMs <= endMs || this.now() < this.sessionStartMs + endMs
        || this.floor.isAssistantSpeaking() || this.now() - this.floor.lastAssistantActivityMs < this.floor.assistantHoldOffMs) return;
    if (value === 'yes') { this.finish(q, 'answered'); return; }
    if (/^no(?: |$)/.test(value)) {
      if (++q.noCount >= 2) { this.finish(q, 'declined'); return; }
      const correction = matchOption(value.replace(/^no\s*/, ''), q.questions[0].options);
      if (correction.kind === 'option') this.readBack(q, correction.index);
      else { q.phase = 'select'; this.say(q, 'Please say the option number, or say skip for the dialog.'); }
      return;
    }
    this.finish(q, 'ambiguous');
  }

  finish(q, reason) {
    if (q.result) return;
    this.clearTimer(q.timer); this.clearTimer(q.turnTimer); this.dropNotice(q.qid);
    q.result = { qid: q.qid, toolUseId: q.toolUseId, questionsHash: q.questionsHash, outcome: reason,
      ...(reason === 'answered' ? { answers: { [q.questions[0].question]: q.questions[0].options[q.selected].label } } : {}) };
    this.log({ event: 'question.completed', qid: q.qid, requestId: q.voiceRequestId ?? null,
      outcome: reason, ...(reason !== 'answered' ? { reason } : {}), ms: this.now() - q.createdAtMs });
    for (const resolve of q.waiters) resolve(q.result);
    q.waiters.clear();
  }

  cancel(reason) { if (this.current) this.finish(this.current, reason); }
  get active() { return Boolean(this.current && !this.current.result); }

  async wait(qid, binding, signal) {
    const q = this.current;
    if (!q || q.qid !== qid || !sameBinding(q, binding) || q.claimed) return null;
    q.claimed = true;
    const abort = () => this.finish(q, 'disconnected');
    signal?.addEventListener('abort', abort, { once: true });
    try {
      if (signal?.aborted) abort();
      return q.result ?? await new Promise(resolve => q.waiters.add(resolve));
    } finally { signal?.removeEventListener('abort', abort); }
  }
}
