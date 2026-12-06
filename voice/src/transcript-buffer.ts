import { DEFAULT_SETTINGS } from './settings-schema.ts';
import { answerTokens } from './answer-tokens.ts';
import { canonicalCanvasCommand } from './canvas-context.ts';

export interface TranscriptBufferOptions {
  maxWindowMs?: number;
  maxTimestampMs?: number;
  now?: () => number;
  sessionStartMs?: number;
  futureMarginMs?: number;
}

export interface TranscriptPushResult {
  accepted: boolean;
  reason?: string;
  endMs?: number | null;
  elapsedMs?: number;
  ceilingMs?: number;
}

export interface TranscriptEvent {
  type?: string;
  event_id?: string;
  delta?: unknown;
  start_ms?: number;
  end_ms?: number;
}

interface TranscriptSegment {
  role: 'user' | 'assistant';
  text: string;
  startMs: number;
  endMs: number;
  seq: number;
  source: 'narration' | null;
}

interface TranscriptTurn extends TranscriptSegment {
  lastStartMs: number | null;
  segments: TranscriptSegment[];
}

interface UserTurnGroup {
  startMs: number;
  endMs: number;
  maxSeq: number;
  segments: TranscriptSegment[];
}

export const DEFAULT_FUTURE_MARGIN_MS = 120_000;

function appendText(turn: { text: string; lastStartMs: number | null }, segment: Pick<TranscriptSegment, 'text' | 'startMs'>) {
  if (turn.lastStartMs !== segment.startMs && turn.text && segment.text
      && !/\s$/.test(turn.text) && !/^\s/.test(segment.text)) turn.text += ' ';
  turn.text += segment.text;
  turn.lastStartMs = segment.startMs;
}

function segmentText(segments: readonly TranscriptSegment[]) {
  const turn: { text: string; lastStartMs: number | null } = { text: '', lastStartMs: null };
  for (const segment of segments) appendText(turn, segment);
  return turn.text;
}

export class TranscriptBuffer {
  declare maxWindowMs: number;
  declare maxTimestampMs: number;
  declare now: () => number;
  declare sessionStartMs: number;
  declare futureMarginMs: number;
  #segments: TranscriptSegment[] = [];
  #seenIds = new Set<string>();
  #seq = 0;
  #latestMs: number | null = null;
  #newestUser: { startMs: number | null; endMs: number | null } = { startMs: null, endMs: null };
  #canvasTainted = false;

  constructor({ maxWindowMs = DEFAULT_SETTINGS.transcriptWindowMs, maxTimestampMs = 3_600_000, now = Date.now,
    sessionStartMs = now(), futureMarginMs = DEFAULT_FUTURE_MARGIN_MS }: TranscriptBufferOptions = {}) {
    if (!Number.isFinite(maxWindowMs) || maxWindowMs < 0) throw new RangeError('Invalid transcript window');
    if (!Number.isFinite(maxTimestampMs) || maxTimestampMs < 0) throw new RangeError('Invalid transcript timestamp limit');
    if (!Number.isFinite(futureMarginMs) || futureMarginMs < 0) throw new RangeError('Invalid transcript future margin');
    this.maxWindowMs = maxWindowMs;
    this.maxTimestampMs = maxTimestampMs;
    this.now = now; this.sessionStartMs = sessionStartMs; this.futureMarginMs = futureMarginMs;
  }

  newestUserTiming() { return { ...this.#newestUser }; }
  get canvasTainted() { return this.#canvasTainted; }
  markCanvasTainted() { this.#canvasTainted = true; }

  removeSegments(seqs: Iterable<number>) {
    const removed = new Set(seqs);
    this.#segments = this.#segments.filter(segment => !removed.has(segment.seq));
  }

  unhandledUserTurn({ afterSeq = -1, afterMs = -Infinity, gapMs = 1500 } = {}) {
    const segments = this.#segments
      .filter(segment => segment.role === 'user' && segment.source !== 'narration'
        && segment.seq > afterSeq && segment.startMs > afterMs)
      .sort((a, b) => a.startMs - b.startMs || a.seq - b.seq);
    if (!segments.length) return null;
    const groups: UserTurnGroup[] = [];
    for (const segment of segments) {
      const current = groups.at(-1);
      if (current && segment.startMs - current.endMs <= gapMs) {
        current.segments.push(segment);
        current.endMs = Math.max(current.endMs, segment.endMs);
        current.maxSeq = Math.max(current.maxSeq, segment.seq);
      } else {
        groups.push({ startMs: segment.startMs, endMs: segment.endMs, maxSeq: segment.seq, segments: [segment] });
      }
    }
    for (let i = groups.length - 1; i >= 0; i--) {
      const group = groups[i];
      const text = segmentText(group.segments);
      if (text.trim()) {
        return { text, startMs: group.startMs, endMs: group.endMs, maxSeq: group.maxSeq,
          seqs: group.segments.map(segment => segment.seq) };
      }
    }
    return null;
  }

  push(event: TranscriptEvent | null | undefined, { source = null }: { source?: 'narration' | null } = {}): TranscriptPushResult {
    const elapsedMs = Math.max(0, this.now() - this.sessionStartMs);
    const ceilingMs = Math.min(this.maxTimestampMs, elapsedMs + this.futureMarginMs);
    const reject = (reason: string) => ({ accepted: false, reason,
      endMs: Number.isFinite(event?.end_ms) ? event!.end_ms : null, elapsedMs, ceilingMs });
    const role = event?.type === 'session.input_transcript.delta' ? 'user'
      : event?.type === 'session.output_transcript.delta' ? 'assistant' : null;
    if (!role || typeof event!.delta !== 'string' || !Number.isFinite(event!.start_ms)
        || !Number.isFinite(event!.end_ms) || event!.start_ms! < 0 || event!.end_ms! < event!.start_ms!) return reject('invalid');
    if (event!.end_ms! > ceilingMs) return reject('ceiling');
    const id = event!.event_id;
    if (typeof id === 'string' && id) {
      if (this.#seenIds.has(id)) return reject('duplicate');
      this.#seenIds.add(id);
      if (this.#seenIds.size > 2000) this.#seenIds.delete(this.#seenIds.values().next().value!);
    }
    this.#latestMs = Math.max(this.#latestMs ?? event!.end_ms!, event!.end_ms!);
    const cutoff = this.#latestMs - this.maxWindowMs;
    this.#segments = this.#segments.filter(segment => segment.endMs >= cutoff);
    if (event!.end_ms! < cutoff) return reject('expired');
    this.#segments.push({ role, text: event!.delta, startMs: event!.start_ms!, endMs: event!.end_ms!, seq: this.#seq++,
      source: role === 'assistant' && source === 'narration' ? 'narration' : null });
    if (role === 'user' && (this.#newestUser.endMs === null || event!.end_ms! >= this.#newestUser.endMs)) {
      this.#newestUser = { startMs: event!.start_ms!, endMs: event!.end_ms! };
    }
    return { accepted: true };
  }

  assembleForDelegation(offsetMs: number, { lookbackMs = Infinity, afterMs = -Infinity, includeUserTurns = false,
    maxWindowMs = this.maxWindowMs }: { lookbackMs?: number; afterMs?: number | null; includeUserTurns?: boolean; maxWindowMs?: number } = {}) {
    if (!Number.isFinite(offsetMs) || (lookbackMs !== Infinity && !Number.isFinite(lookbackMs)) || lookbackMs < 0
        || (afterMs !== -Infinity && !Number.isFinite(afterMs))) {
      throw new RangeError('Invalid transcript assembly window');
    }
    const segments = this.#segments
      .filter(segment => segment.startMs <= offsetMs + 2000
        && segment.endMs >= (this.#latestMs ?? offsetMs) - maxWindowMs)
      .sort((a, b) => a.startMs - b.startMs || a.seq - b.seq);
    const turns: TranscriptTurn[] = [];
    const lastByRole = new Map<TranscriptSegment['role'], TranscriptTurn>();
    for (const segment of segments) {
      const previous = lastByRole.get(segment.role);
      const sameTimestamp = previous?.lastStartMs === segment.startMs;
      const sameStart = previous === turns.at(-1) && sameTimestamp;
      if (previous && segment.startMs - previous.endMs <= 1500
          && (sameStart || !/[.!?]\s*$/.test(previous.text))) {
        appendText(previous, segment); previous.endMs = Math.max(previous.endMs, segment.endMs);
        previous.segments.push(segment);
      } else {
        const turn = { ...segment, lastStartMs: segment.startMs, segments: [segment] };
        turns.push(turn); lastByRole.set(segment.role, turn);
      }
    }
    const isNew = (segment: TranscriptSegment) => segment.startMs > afterMs!
      && (Number.isFinite(afterMs) || segment.startMs >= offsetMs - lookbackMs);
    const candidates = turns.filter(turn => turn.role === 'user' && turn.segments.some(isNew));
    const echoed = new Set<TranscriptTurn>();
    const canonicalCommands = new Map<TranscriptTurn, string>();
    if (this.canvasTainted) {
      for (const turn of candidates) {
        const command = canonicalCanvasCommand(turn.text);
        if (command !== null) { canonicalCommands.set(turn, command); continue; }
        const narration = segments.filter(out => out.source === 'narration' && turn.segments.some(input =>
          input.endMs >= out.startMs - 200 && input.startMs <= out.endMs + 3000));
        const tokens = answerTokens(turn.text), outputTokens = new Set(answerTokens(segmentText(narration)));
        if (tokens.length && tokens.filter(token => outputTokens.has(token)).length / tokens.length >= 0.5) echoed.add(turn);
      }
    }
    const userTurns = candidates.filter(turn => !echoed.has(turn));
    const firstUser = userTurns[0];
    const selectedUserTurns = new Set(userTurns);
    const dialogue = !firstUser ? [] : turns.flatMap(turn => {
      if (turn.role === 'user') {
        if (!selectedUserTurns.has(turn)) return [];
        const command = canonicalCommands.get(turn);
        return [command !== undefined ? { ...turn, text: command } : turn];
      }
      if (this.canvasTainted) return [];
      const selected = turn.segments.filter(segment => isNew(segment)
        && (segment.startMs > firstUser.startMs || (segment.startMs === firstUser.startMs && segment.seq > firstUser.seq)));
      return selected.length ? [{ ...turn, ...selected[0], text: segmentText(selected), segments: selected }] : [];
    }).sort((a, b) => a.startMs - b.startMs || a.seq - b.seq);
    const selected = dialogue.flatMap(turn => turn.segments).sort((a, b) => a.endMs - b.endMs);
    const promptTurns = dialogue.map(turn => ({ role: turn.role, text: turn.text }));
    const newUserTexts = userTurns.map(turn => canonicalCommands.get(turn) ?? segmentText(turn.segments.filter(isNew)));
    const latestUserTurn = userTurns.at(-1);
    const latestUserText = latestUserTurn ? (canonicalCommands.get(latestUserTurn) ?? latestUserTurn.text) : '';
    return {
      empty: !newUserTexts.at(-1)?.trim(),
      latestUserText,
      promptText: dialogue.map(turn => `${turn.role === 'user' ? 'User' : 'Assistant'}: ${turn.text}`).join('\n'),
      maxEndMs: userTurns.length ? userTurns.reduce((max, turn) => Math.max(max, turn.endMs), 0) : null,
      segmentCount: selected.length,
      firstSegmentStartMs: dialogue[0]?.startMs ?? null,
      lastSegmentEndMs: selected.at(-1)?.endMs ?? null,
      ...(this.canvasTainted ? { echoOnly: echoed.size > 0 && !newUserTexts.at(-1)?.trim(),
        echoDroppedSeqs: [...echoed].flatMap(turn => turn.segments.map(segment => segment.seq)),
        echoEndMs: echoed.size ? Math.max(...[...echoed].map(turn => turn.endMs)) : null } : {}),
      ...(includeUserTurns ? { userTexts: userTurns.map(turn => canonicalCommands.get(turn) ?? turn.text), newUserTexts, promptTurns } : {}),
    };
  }
}
