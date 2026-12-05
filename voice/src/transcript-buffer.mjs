import { DEFAULT_SETTINGS } from './settings-schema.ts';
import { answerTokens } from './answer-tokens.ts';
import { canonicalCanvasCommand } from './canvas-context.ts';

export const DEFAULT_FUTURE_MARGIN_MS = 120_000;

function appendText(turn, segment) {
  if (turn.lastStartMs !== segment.startMs && turn.text && segment.text
      && !/\s$/.test(turn.text) && !/^\s/.test(segment.text)) turn.text += ' ';
  turn.text += segment.text;
  turn.lastStartMs = segment.startMs;
}

function segmentText(segments) {
  const turn = { text: '', lastStartMs: null };
  for (const segment of segments) appendText(turn, segment);
  return turn.text;
}

export class TranscriptBuffer {
  #segments = [];
  #seenIds = new Set();
  #seq = 0;
  #latestMs = null;
  #newestUser = { startMs: null, endMs: null };
  #canvasTainted = false;

  constructor({ maxWindowMs = DEFAULT_SETTINGS.transcriptWindowMs, maxTimestampMs = 3_600_000, now = Date.now,
    sessionStartMs = now(), futureMarginMs = DEFAULT_FUTURE_MARGIN_MS } = {}) {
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

  /**
   * @param {{ type?: string, event_id?: string, delta?: string, start_ms?: number, end_ms?: number }} event
   * @param {{ source?: 'narration' | null }} [options]
   */
  push(event, { source = null } = {}) {
    const elapsedMs = Math.max(0, this.now() - this.sessionStartMs);
    const ceilingMs = Math.min(this.maxTimestampMs, elapsedMs + this.futureMarginMs);
    const reject = reason => ({ accepted: false, reason,
      endMs: Number.isFinite(event?.end_ms) ? event.end_ms : null, elapsedMs, ceilingMs });
    const role = event?.type === 'session.input_transcript.delta' ? 'user'
      : event?.type === 'session.output_transcript.delta' ? 'assistant' : null;
    if (!role || typeof event.delta !== 'string' || !Number.isFinite(event.start_ms)
        || !Number.isFinite(event.end_ms) || event.start_ms < 0 || event.end_ms < event.start_ms) return reject('invalid');
    // Compare with session elapsed time, never with a potentially bad event.
    if (event.end_ms > ceilingMs) return reject('ceiling');
    const id = event.event_id;
    if (typeof id === 'string' && id) {
      if (this.#seenIds.has(id)) return reject('duplicate');
      this.#seenIds.add(id);
      if (this.#seenIds.size > 2000) this.#seenIds.delete(this.#seenIds.values().next().value);
    }
    // Use the greatest event timestamp, so late arrivals cannot rewind retention.
    this.#latestMs = Math.max(this.#latestMs ?? event.end_ms, event.end_ms);
    const cutoff = this.#latestMs - this.maxWindowMs;
    this.#segments = this.#segments.filter(segment => segment.endMs >= cutoff);
    if (event.end_ms < cutoff) return reject('expired');
    this.#segments.push({ role, text: event.delta, startMs: event.start_ms, endMs: event.end_ms, seq: this.#seq++,
      source: role === 'assistant' && source === 'narration' ? 'narration' : null });
    if (role === 'user' && (this.#newestUser.endMs === null || event.end_ms >= this.#newestUser.endMs)) {
      this.#newestUser = { startMs: event.start_ms, endMs: event.end_ms };
    }
    return { accepted: true };
  }

  assembleForDelegation(offsetMs, { lookbackMs = Infinity, afterMs = -Infinity, includeUserTurns = false,
    maxWindowMs = this.maxWindowMs } = {}) {
    if (!Number.isFinite(offsetMs) || (lookbackMs !== Infinity && !Number.isFinite(lookbackMs)) || lookbackMs < 0
        || (afterMs !== -Infinity && !Number.isFinite(afterMs))) {
      throw new RangeError('Invalid transcript assembly window');
    }
    const segments = this.#segments
      .filter(segment => segment.startMs <= offsetMs + 2000
        && segment.endMs >= (this.#latestMs ?? offsetMs) - maxWindowMs)
      .sort((a, b) => a.startMs - b.startMs || a.seq - b.seq);
    const turns = [];
    const lastByRole = new Map();
    for (const segment of segments) {
      const previous = lastByRole.get(segment.role);
      // Same-start adjacent deltas share an utterance. Per-delta timestamps can
      // continue unfinished speech across a backchannel within 1.5 s; a larger
      // gap or completed sentence with a new start begins a fresh turn. M4b-5
      // must confirm this heuristic against captured transcript timestamps.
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
    // Find turns before applying the consumed boundary, so a late tail brings
    // its complete user turn with it. A delivered boundary replaces look-back;
    // the first request defaults to the whole retained buffer.
    const isNew = segment => segment.startMs > afterMs
      && (Number.isFinite(afterMs) || segment.startMs >= offsetMs - lookbackMs);
    const candidates = turns.filter(turn => turn.role === 'user' && turn.segments.some(isNew));
    const echoed = new Set();
    const canonicalCommands = new Map();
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
    // Drop the whole utterance, never an echoed prefix with an actionable tail.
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
    // Classification uses only new speech; rewound context must not conceal a
    // withdrawal or turn filler into a repeated request.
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
