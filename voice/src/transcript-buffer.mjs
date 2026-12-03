export const DEFAULT_FUTURE_MARGIN_MS = 120_000;

export class TranscriptBuffer {
  #segments = [];
  #seenIds = new Set();
  #seq = 0;
  #latestMs = null;
  #newestUser = { startMs: null, endMs: null };

  constructor({ maxWindowMs = 120_000, maxTimestampMs = 3_600_000, now = Date.now,
    sessionStartMs = now(), futureMarginMs = DEFAULT_FUTURE_MARGIN_MS } = {}) {
    if (!Number.isFinite(maxWindowMs) || maxWindowMs < 0) throw new RangeError('Invalid transcript window');
    if (!Number.isFinite(maxTimestampMs) || maxTimestampMs < 0) throw new RangeError('Invalid transcript timestamp limit');
    if (!Number.isFinite(futureMarginMs) || futureMarginMs < 0) throw new RangeError('Invalid transcript future margin');
    this.maxWindowMs = maxWindowMs;
    this.maxTimestampMs = maxTimestampMs;
    this.now = now; this.sessionStartMs = sessionStartMs; this.futureMarginMs = futureMarginMs;
  }

  newestUserTiming() { return { ...this.#newestUser }; }

  push(event) {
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
    this.#segments.push({ role, text: event.delta, startMs: event.start_ms, endMs: event.end_ms, seq: this.#seq++ });
    if (role === 'user' && (this.#newestUser.endMs === null || event.end_ms >= this.#newestUser.endMs)) {
      this.#newestUser = { startMs: event.start_ms, endMs: event.end_ms };
    }
    return { accepted: true };
  }

  assembleForDelegation(offsetMs, { lookbackMs = 30_000, afterMs = -Infinity, includeUserTurns = false } = {}) {
    if (!Number.isFinite(offsetMs) || !Number.isFinite(lookbackMs) || lookbackMs < 0
        || (afterMs !== -Infinity && !Number.isFinite(afterMs))) {
      throw new RangeError('Invalid transcript assembly window');
    }
    const segments = this.#segments
      .filter(segment => segment.startMs > afterMs && segment.startMs >= offsetMs - lookbackMs && segment.startMs <= offsetMs + 2000)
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
        if (!sameTimestamp && previous.text && segment.text
            && !/\s$/.test(previous.text) && !/^\s/.test(segment.text)) previous.text += ' ';
        previous.text += segment.text; previous.endMs = Math.max(previous.endMs, segment.endMs);
        previous.lastStartMs = segment.startMs;
      } else {
        const turn = { ...segment, lastStartMs: segment.startMs };
        turns.push(turn); lastByRole.set(segment.role, turn);
      }
    }
    // Keep all speech after the consumed boundary, even if it could be a late
    // tail. Re-answering a complete question is safer than dropping a new one.
    const dialogue = turns;
    const userTurns = dialogue.filter(turn => turn.role === 'user');
    const latestUserText = userTurns.at(-1)?.text ?? '';
    return {
      empty: !latestUserText.trim(),
      latestUserText,
      promptText: dialogue.map(turn => `${turn.role === 'user' ? 'User' : 'Assistant'}: ${turn.text}`).join('\n'),
      maxEndMs: userTurns.length ? userTurns.reduce((max, turn) => Math.max(max, turn.endMs), 0) : null,
      ...(includeUserTurns ? { userTexts: userTurns.map(turn => turn.text) } : {}),
    };
  }
}
