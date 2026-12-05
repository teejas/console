import { createHash, randomUUID } from 'node:crypto';
import { redactSecrets } from './secret-redaction.ts';

export interface QuestionOption {
  label: string;
  description?: string;
}

export interface QuestionItem {
  question: string;
  header: string;
  multiSelect?: boolean;
  options: QuestionOption[];
}

export interface QuestionBinding {
  sessionId: string;
  terminalId: string;
  interactivePid: number;
  toolUseId: string;
  questionsHash: string;
  voiceRequestId?: string | null;
}

export type QuestionMatch =
  | { kind: 'option'; index: number }
  | { kind: 'fallback' }
  | { kind: 'ambiguous' };

export type QuestionPhase = 'prompt_queued' | 'select' | 'queued' | 'reading';

export interface QuestionResult {
  qid: string;
  toolUseId: string;
  questionsHash: string;
  outcome: string;
  answers?: Record<string, string>;
}

export interface QuestionTurn {
  startMs: number;
  endMs: number;
  text: string;
  lastStartMs: number;
  phase: QuestionPhase;
}

export type QuestionTimerHandle = ReturnType<typeof setTimeout> | number;

export interface ActiveQuestion extends QuestionBinding {
  qid: string;
  questions: QuestionItem[];
  createdAtMs: number;
  phase: QuestionPhase;
  selectionStartMs?: number;
  expected?: string;
  claimed?: boolean;
  result: QuestionResult | null;
  waiters: Set<(result: QuestionResult) => void>;
  noCount: number;
  selected: number | null;
  turn: QuestionTurn | null;
  timer: QuestionTimerHandle | null;
  turnTimer: QuestionTimerHandle | null;
  output: string;
  outputLastStart: number | null;
  textEndMs: number | null;
  audioEndMs: number | null;
  audioSeen: boolean;
  emittedAtMs: number | null;
}

export interface QuestionAudioSample {
  role?: 'user' | 'assistant';
  active?: boolean;
  rms?: number;
  startMs?: number;
  endMs?: number;
}

export interface QuestionTranscriptEvent {
  type: string;
  start_ms?: number;
  end_ms?: number;
  delta?: string;
}

export interface QuestionFloorLike {
  inputMuted?: boolean;
  userRmsThreshold?: number;
  assistantRmsThreshold?: number;
  userHoldOffMs?: number;
  assistantHoldOffMs?: number;
  lastAssistantActivityMs?: number;
  isUserSpeaking?: () => boolean;
  isAssistantSpeaking?: () => boolean;
}

export interface QuestionNoticePayload {
  key: string;
  content: string;
  priority: 'urgent' | 'normal';
  onEmit: () => void;
}

export interface QuestionSessionOptions {
  now: () => number;
  setTimer: (fn: () => void, ms: number) => QuestionTimerHandle;
  clearTimer: (id: QuestionTimerHandle | null | undefined) => void;
  floor: QuestionFloorLike;
  sessionStartMs: number;
  enqueueNotice: (notice: QuestionNoticePayload) => boolean;
  dropNotice: (key: string) => void;
  log: (entry: Record<string, unknown>) => void;
}

export const QUESTION_MAX_WINDOW_MS = 75_000;
export const questionsHash = (questions: unknown): string => createHash('sha256').update(JSON.stringify(questions)).digest('hex');
const normalized = (text: string): string => text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const readbackNormalized = (text: string): string => normalized(text).replace(/\b(one|two|three|four)\b/g, word => String(['one', 'two', 'three', 'four'].indexOf(word) + 1));
const spoken = (text: string): string => redactSecrets(text).replace(/\s+/g, ' ').trim();
const sameBinding = (a: QuestionBinding, b: QuestionBinding): boolean =>
  (['sessionId', 'terminalId', 'interactivePid', 'toolUseId', 'questionsHash'] as const).every(key => a[key] === b[key]);

export function validQuestions(questions: unknown): questions is [QuestionItem] {
  if (!Array.isArray(questions) || questions.length !== 1) return false;
  const q = questions[0] as Partial<QuestionItem> | null | undefined;
  if (!q || typeof q.question !== 'string' || !q.question.trim() || q.question.length > 1000
      || typeof q.header !== 'string' || !q.header.trim() || q.header.length > 12
      || (q.multiSelect !== undefined && q.multiSelect !== false)
      || !Array.isArray(q.options) || q.options.length < 2 || q.options.length > 4) return false;
  if (!q.options.every((o: unknown) => {
    const opt = o as Partial<QuestionOption> | null | undefined;
    return Boolean(opt && typeof opt.label === 'string' && opt.label.trim() && opt.label.length <= 80
      && typeof opt.description === 'string' && opt.description.length <= 1000);
  })) return false;
  // A redacted or normalized collision cannot be distinguished in the read-back.
  const labels = q.options.map(o => normalized(spoken(o.label)));
  return labels.every(Boolean) && new Set(labels).size === q.options.length;
}

export function matchOption(text: string, options: readonly QuestionOption[]): QuestionMatch {
  let value = normalized(text);
  if (/\b(?:neither|other|skip|later|stop|cancel)\b/.test(value)) return { kind: 'fallback' };
  value = value.replace(/^(?:i would like|i want|i choose|choose|pick|the) /, '').replace(/ please$/, '');
  const ordinal = value.match(/^(?:option |number |the )?(one|two|three|four|first|second|third|fourth|1|2|3|4)(?: one| option)?$/);
  if (ordinal) {
    const index = ['one two three four', 'first second third fourth', '1 2 3 4']
      .map(words => words.split(' ').indexOf(ordinal[1])).find(i => i >= 0) ?? -1;
    return index >= 0 && index < options.length ? { kind: 'option', index } : { kind: 'ambiguous' };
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
  now: () => number;
  setTimer: (fn: () => void, ms: number) => QuestionTimerHandle;
  clearTimer: (id: QuestionTimerHandle | null | undefined) => void;
  floor: QuestionFloorLike;
  sessionStartMs: number;
  enqueueNotice: (notice: QuestionNoticePayload) => boolean;
  dropNotice: (key: string) => void;
  log: (entry: Record<string, unknown>) => void;
  current: ActiveQuestion | null;
  userAudioStartMs: number;

  constructor({ now, setTimer, clearTimer, floor, sessionStartMs, enqueueNotice, dropNotice, log }: QuestionSessionOptions) {
    this.now = now; this.setTimer = setTimer; this.clearTimer = clearTimer; this.floor = floor;
    this.sessionStartMs = sessionStartMs; this.enqueueNotice = enqueueNotice; this.dropNotice = dropNotice; this.log = log;
    this.current = null;
    this.userAudioStartMs = Infinity;
  }

  start(binding: QuestionBinding, questions: QuestionItem[], windowMs: number): { qid: string; toolUseId: string; questionsHash: string } {
    this.cancel('superseded');
    const qid = `q-${randomUUID()}`;
    const q: ActiveQuestion = { ...binding, qid, questions, createdAtMs: this.now(), phase: 'prompt_queued', result: null,
      waiters: new Set(), noCount: 0, selected: null, turn: null, timer: null, turnTimer: null,
      output: '', outputLastStart: null, textEndMs: null, audioEndMs: null, audioSeen: false, emittedAtMs: null };
    this.current = q; this.userAudioStartMs = Infinity;
    q.timer = this.setTimer(() => this.finish(q, 'timeout'), Math.min(windowMs, QUESTION_MAX_WINDOW_MS));
    const question = questions[0];
    this.say(q, `I have a question. ${spoken(question.header)}. ${spoken(question.question)} `
      + question.options.map((o, i) => `Option ${i + 1}: ${spoken(o.label)}.`).join(' '));
    return { qid, toolUseId: q.toolUseId, questionsHash: q.questionsHash };
  }

  say(q: ActiveQuestion, content: string, readback = false): void {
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

  readBack(q: ActiveQuestion, index: number): void {
    q.selected = index; q.phase = 'queued';
    q.expected = readbackNormalized(`Option ${index + 1}. ${spoken(q.questions[0].options[index].label)}. Say yes to confirm.`);
    this.say(q, `Read this choice verbatim: Option ${index + 1}. ${spoken(q.questions[0].options[index].label)}. Say yes to confirm.`, true);
  }

  onAudio(sample: QuestionAudioSample): void {
    const q = this.current;
    if (!q || q.result) return;
    if (sample.role === 'user' && !this.floor.inputMuted
        && (sample.active === true || (sample.rms ?? 0) >= (this.floor.userRmsThreshold ?? 0))) {
      const start = Number.isFinite(sample.startMs) ? sample.startMs! : this.now() - this.sessionStartMs;
      this.userAudioStartMs = Math.min(this.userAudioStartMs, start);
      if (q.turn) { q.turn.startMs = Math.min(q.turn.startMs, start); this.scheduleTurn(q); }
    }
    if (sample.role !== 'assistant' || q.phase !== 'reading') return;
    // Without a timestamped audio frame after emission, transcript text alone
    // can never open confirmation. Require audio through the read-back's end.
    if (Number.isFinite(sample.startMs) && Number.isFinite(sample.endMs)
        && sample.startMs! >= (q.emittedAtMs ?? 0) - this.sessionStartMs && sample.endMs! >= sample.startMs!) {
      q.audioSeen ||= sample.active === true || (sample.rms ?? 0) >= (this.floor.assistantRmsThreshold ?? 0);
      q.audioEndMs = Math.max(q.audioEndMs ?? -Infinity, sample.endMs!);
    }
  }

  onTranscript(event: QuestionTranscriptEvent): boolean {
    const q = this.current;
    if (!q || q.result) return false;
    const startMsEvent = event.start_ms ?? 0;
    const endMsEvent = event.end_ms ?? 0;
    const delta = event.delta ?? '';
    if (event.type === 'session.output_transcript.delta') {
      if (q.phase === 'reading' && startMsEvent >= (q.emittedAtMs ?? 0) - this.sessionStartMs) {
        if (q.outputLastStart !== startMsEvent && q.output && !/\s$/.test(q.output) && !/^\s/.test(delta)) q.output += ' ';
        q.output = (q.output + delta).slice(-2000); q.outputLastStart = startMsEvent;
        if (q.expected && readbackNormalized(q.output).includes(q.expected)) q.textEndMs = endMsEvent;
      }
      return false;
    }
    if (event.type !== 'session.input_transcript.delta' || !delta.trim()) return false;
    const startMs = Math.min(startMsEvent, this.userAudioStartMs);
    if (!q.turn) q.turn = { startMs, endMs: endMsEvent, text: '', lastStartMs: startMsEvent, phase: q.phase };
    if (q.turn.lastStartMs !== startMsEvent && q.turn.text && !/\s$/.test(q.turn.text) && !/^\s/.test(delta)) q.turn.text += ' ';
    q.turn.text = (q.turn.text + delta).slice(-2000);
    q.turn.startMs = Math.min(q.turn.startMs, startMs); q.turn.endMs = Math.max(q.turn.endMs, endMsEvent);
    q.turn.lastStartMs = startMsEvent;
    this.scheduleTurn(q);
    return true;
  }

  scheduleTurn(q: ActiveQuestion): void {
    this.clearTimer(q.turnTimer);
    q.turnTimer = this.setTimer(() => {
      if (this.current !== q || q.result) return;
      if (this.floor.isUserSpeaking?.()) { this.scheduleTurn(q); return; }
      const turn = q.turn; q.turn = null; this.userAudioStartMs = Infinity;
      if (turn) this.handleTurn(q, turn);
    }, Math.max(800, this.floor.userHoldOffMs ?? 0));
  }

  handleTurn(q: ActiveQuestion, turn: QuestionTurn): void {
    if (turn.startMs < q.createdAtMs - this.sessionStartMs) return;
    const value = normalized(turn.text);
    if (/\b(?:neither|other|skip|later|stop|cancel)\b/.test(value)) { this.finish(q, 'declined'); return; }
    if (q.phase === 'select') {
      if (turn.phase !== 'select' || turn.startMs < (q.selectionStartMs ?? 0)) return;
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
        || this.floor.isAssistantSpeaking?.() || this.now() - (this.floor.lastAssistantActivityMs ?? -Infinity) < (this.floor.assistantHoldOffMs ?? 0)) return;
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

  finish(q: ActiveQuestion, reason: string): void {
    if (q.result) return;
    this.clearTimer(q.timer); this.clearTimer(q.turnTimer); this.dropNotice(q.qid);
    q.result = { qid: q.qid, toolUseId: q.toolUseId, questionsHash: q.questionsHash, outcome: reason,
      ...(reason === 'answered' && q.selected !== null ? { answers: { [q.questions[0].question]: q.questions[0].options[q.selected].label } } : {}) };
    this.log({ event: 'question.completed', qid: q.qid, requestId: q.voiceRequestId ?? null,
      outcome: reason, ...(reason !== 'answered' ? { reason } : {}), ms: this.now() - q.createdAtMs });
    for (const resolve of q.waiters) resolve(q.result);
    q.waiters.clear();
  }

  cancel(reason: string): void { if (this.current) this.finish(this.current, reason); }
  get active(): boolean { return Boolean(this.current && !this.current.result); }

  async wait(qid: string, binding: QuestionBinding, signal?: AbortSignal): Promise<QuestionResult | null> {
    const q = this.current;
    if (!q || q.qid !== qid || !sameBinding(q, binding) || q.claimed) return null;
    q.claimed = true;
    const abort = (): void => this.finish(q, 'disconnected');
    signal?.addEventListener('abort', abort, { once: true });
    try {
      if (signal?.aborted) abort();
      return q.result ?? await new Promise<QuestionResult>(resolve => { q.waiters.add(resolve); });
    } finally { signal?.removeEventListener('abort', abort); }
  }
}
