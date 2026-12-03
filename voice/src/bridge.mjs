import { randomUUID } from 'node:crypto';
import { blockedNotice } from './blocked-alerts.mjs';
import { TranscriptBuffer } from './transcript-buffer.mjs';
import { DEFAULT_SETTINGS } from './settings-schema.mjs';

const withdrawal = /^(?:(?:actually|okay|ok|oh)[,\s]+)*(?:never\s*mind(?:\s+that)?|cancel\s+that|forget\s+it|scratch\s+that)\b(.*)$/is;
const clippedSuffix = ' Check chat for the full details.';

function plainWithdrawal(text) {
  let remaining = text;
  while (remaining) {
    const match = remaining.match(withdrawal);
    if (!match) return false;
    const tail = match[1].trim();
    if (/^[.!?…\s-]*$/.test(tail)) return true;
    const repeated = /^[,.]\s*(.*)$/s.exec(tail);
    if (!repeated) return false;
    remaining = repeated[1].trim();
  }
  return true;
}

function replyWeight(text) {
  let weight = 0;
  for (const char of text) weight += char.codePointAt(0) <= 0x7f ? 0.5 : Buffer.byteLength(char);
  return weight;
}

function safeTranscript(turns, maxChars = DEFAULT_SETTINGS.transcriptCapChars) {
  let prompt = '', hasUser = false;
  for (let i = turns.length - 1; i >= 0; i--) {
    const prefix = `${turns[i].role === 'user' ? 'User' : 'Assistant'}: `;
    const text = turns[i].text.toWellFormed().replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').replace(/\s+/g, ' ')
      .replace(/\[(?=voice)/gi, '(').trim();
    const turn = prefix + text;
    if (turn.length + (prompt ? prompt.length + 1 : 0) > maxChars) {
      if (!prompt) {
        const truncatedPrefix = prefix + '(truncated) ';
        // A tail slice can begin with the second half of a surrogate pair.
        const tail = text.slice(-(maxChars - truncatedPrefix.length)).replace(/^[\uDC00-\uDFFF]/u, '');
        prompt = truncatedPrefix + tail; hasUser = turns[i].role === 'user';
      }
      break;
    }
    prompt = turn + (prompt ? ` ${prompt}` : '');
    hasUser ||= turns[i].role === 'user';
  }
  // Assistant context must not crowd the latest user request out of the cap.
  const latestUser = turns.findLastIndex(turn => turn.role === 'user');
  if (!hasUser && latestUser >= 0) return safeTranscript(turns.slice(0, latestUser + 1), maxChars);
  return prompt;
}

export function spokenReply(message, maxChars = 1400) {
  message = typeof message === 'string' ? message.split(/\r?\n\s*\r?\n|(?:^|\r?\n)\s*---(?:\s|$)/)[0] : message;
  const text = (typeof message === 'string' ? message : '').toWellFormed()
    .replace(/```[^\n]*\n?([\s\S]*?)```/g, '$1')
    .replace(/!?\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/(^|\n)\s*(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)/g, ' ')
    .replace(/[*`~]/g, '').replace(/__([^_]+)__/g, '$1')
    .replace(/\s+/g, ' ').trim() || 'The orchestrator left the details in chat.';
  // Requested dependency-free estimate: ASCII chars / 2 + non-ASCII bytes.
  // Leave headroom below 500 tokens while retaining ordinary spoken replies.
  if (text.length <= maxChars && replyWeight(text) <= 480) return text;
  const suffix = clippedSuffix.slice(0, maxChars);
  let prefix = '', weight = 0;
  for (const char of text) {
    const size = replyWeight(char);
    if (prefix.length + char.length > maxChars - suffix.length || weight + size > 480 - replyWeight(suffix)) break;
    prefix += char; weight += size;
  }
  const space = prefix.lastIndexOf(' ');
  if (space > prefix.length / 2) prefix = prefix.slice(0, space);
  return prefix.trimEnd() + suffix;
}

function normalizedWords(text) {
  return text.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
}

function confirmation(text) {
  return /(?:^|\s)(?:yes|yep|okay|ok|go ahead)(?:\s|$)/.test(normalizedWords(text));
}

function filler(text) {
  const words = normalizedWords(text);
  return !words || /^(?:(?:hello|hi|hey|go ahead|okay|ok|yes|yep|alright|all right|thanks|thank you|you there|are you there|still there)\s*)+$/.test(words);
}

const stopWords = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'been', 'but', 'by', 'd', 'for', 'from',
  'got', 'had', 'has', 'have', 'he', 'her', 'here', 'his', 'i', 'if', 'in', 'is',
  'it', 'its', 'just', 'll', 'm', 'me', 'my', 'of', 'on', 'or', 'our', 're', 's',
  'she', 'so', 't', 'that', 'the', 'their', 'them', 'there', 'they', 'this', 'to',
  'up', 'us', 've', 'was', 'we', 'were', 'what', 'when', 'will', 'with', 'you', 'your',
]);

function answerTokens(text) {
  const words = normalizedWords(text).split(' ').filter(Boolean);
  if (!words.length) return [];
  const content = [...new Set(words.filter(word => word.length > 1 && !stopWords.has(word)))];
  return content.length ? content : [...new Set(words)];
}

export function matchSpokenAnswer(answerText, outputText) {
  const tokens = answerTokens(answerText);
  if (!tokens.length) return null;
  const outputWords = new Set(normalizedWords(outputText).split(' ').filter(Boolean));
  if (!outputWords.size) return null;
  const matched = tokens.filter(token => outputWords.has(token));
  const required = tokens.length <= 2 ? tokens.length : Math.min(5, Math.ceil(tokens.length * 0.5));
  return matched.length >= required ? matched : null;
}

function consumeMatchedWords(text, matched) {
  let result = text;
  for (const word of matched) {
    result = result.replace(new RegExp(`(?<![\\p{L}\\p{N}])${word}(?![\\p{L}\\p{N}])`, 'iu'), ' ');
  }
  return result;
}

export class VoiceBridge {
  constructor({ sessionId, sendSideband, sendToOrchestrator, writePendingRequest = () => {},
    clearPendingRequest = () => {}, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout,
    config = {}, getSettings, log = () => {}, notifyBlocked, createRequest, retireRequest, answerRequest,
    markAnswerSpoken, isOrchestratorBlocked, telemetry, requestAttributes = (_id) => ({}) }) {
    Object.assign(this, { sessionId, sendSideband, sendToOrchestrator, writePendingRequest,
      clearPendingRequest, setTimer, clearTimer, log, notifyBlocked, createRequest, retireRequest,
      answerRequest, markAnswerSpoken, isOrchestratorBlocked, getSettings });
    this.now = now; this.telemetry = telemetry; this.requestAttributes = requestAttributes;
    this.config = { transcriptGraceMs: 350, transcriptMaxGraceMs: 700, stillWorkingMs: 6000,
      ...DEFAULT_SETTINGS, maxCommentaryChars: 1400, maxAnswerRetries: 2, ...config };
    this.config.answerRetryMs ??= this.config.transcriptGraceMs;
    this.config.answerRetryMaxMs ??= Math.max(this.config.transcriptMaxGraceMs, this.config.answerRetryMs);
    this.transcript = new TranscriptBuffer({ now, sessionStartMs: this.config.sessionStartMs ?? now(),
      maxWindowMs: this.snapshotSettings().transcriptWindowMs,
      maxTimestampMs: 2 * (this.config.maxSessionMs ?? 1_800_000), futureMarginMs: this.config.transcriptFutureMarginMs });
    this.transcriptWindowMs = this.transcript.maxWindowMs;
    this.seenIds = new Set(); this.supersededIds = new Set(); this.deliveredIds = new Set();
    this.retiredReasons = new Map(); this.followUps = []; this.followUpTimer = null;
    this.unspokenAnswers = [];
    this.seq = 0; this.pending = null; this.inFlight = null; this.closed = false;
    this.consumedThroughMs = -Infinity; this.emptyDelegations = 0; this.transcriptRejectReasons = new Set();
  }

  onSettingsReload(settings) {
    this.transcriptWindowMs = settings.transcriptWindowMs;
    this.updateTranscriptRetention();
  }

  updateTranscriptRetention() {
    const busy = this.pending || this.inFlight || this.followUps.length || this.followUpTimer !== null;
    // Keep queued snapshots usable. Shrinking is deferred until the next idle
    // transcript push, which is the point at which retention can prune data.
    const windowMs = busy ? Math.max(this.transcript.maxWindowMs, this.transcriptWindowMs) : this.transcriptWindowMs;
    if (windowMs !== this.transcript.maxWindowMs) this.transcript.maxWindowMs = windowMs;
  }

  snapshotSettings() {
    const values = this.getSettings?.() ?? this.config;
    return Object.freeze(Object.fromEntries(Object.keys(DEFAULT_SETTINGS).map(key => [key, values[key]])));
  }

  record(event, requestId, details = {}) {
    const span = this.inFlight && this.inFlight.requestId === requestId ? this.inFlight.span : null;
    try { this.log({ event, sessionId: this.sessionId, requestId: requestId ?? null,
      ...(span ? { trace_id: span.traceId, span_id: span.spanId, correlation_id: requestId } : {}), ...details }); } catch {}
  }

  emit(type, delegationId, content, eventId) {
    if (this.closed) return;
    const event = { type, delegation_id: delegationId, content };
    if (eventId) event.event_id = eventId;
    try {
      const result = this.sendSideband(event);
      if (result?.catch) result.catch(() => this.record('sideband_send_failed'));
    } catch { this.record('sideband_send_failed'); }
  }

  clearPending() {
    try { this.clearPendingRequest(); } catch { this.record('pending_clear_failed'); }
  }

  protected(active = this.inFlight) { return Boolean(active && (active.sent || active.sending)); }

  endRequestSpan(active, outcome) {
    if (!active?.span || active.spanEnded) return;
    active.spanEnded = true;
    const duration_ms = Math.max(0, this.now() - active.startedAtMs);
    active.span.end({ ...this.requestAttributes(active.requestId), 'event.name': outcome, duration_ms });
    this.record('request.finished', active.requestId, { outcome, duration_ms });
  }

  retire(reason = 'superseded', outcome) {
    const active = this.inFlight;
    if (!active) return null;
    this.endRequestSpan(active, outcome ?? (reason === 'timeout' ? 'timed_out'
      : reason === 'closed' ? active.sent ? 'delivered' : 'failed'
        : reason === 'delivery_failed' || reason === 'session_changed' ? 'failed'
          : reason ? 'superseded' : 'answered'));
    this.inFlight = null;
    this.clearTimer(active.stillTimer); this.clearTimer(active.timeoutTimer);
    if (reason) { this.supersededIds.add(active.requestId); this.retiredReasons.set(active.requestId, reason); }
    this.retireRequest?.(active.requestId, reason);
    active.controller.abort(); this.clearPending();
    return active;
  }

  onSidebandEvent(event) {
    if (this.closed || !event || typeof event.type !== 'string'
        || ['session.input_audio.append', 'session.output_audio.delta'].includes(event.type)) return;
    if (!['session.input_transcript.delta', 'session.output_transcript.delta'].includes(event.type)
        && typeof event.event_id === 'string' && event.event_id) {
      if (this.seenIds.has(event.event_id)) return;
      this.seenIds.add(event.event_id);
      if (this.seenIds.size > 2000) this.seenIds.delete(this.seenIds.values().next().value);
    }
    if (event.type === 'session.closed') {
      this.closed = true;
      if (this.pending) this.clearTimer(this.pending.timer);
      this.clearTimer(this.followUpTimer); this.followUps = [];
      for (const item of this.unspokenAnswers) this.clearTimer(item.retryTimer);
      this.unspokenAnswers = [];
      this.pending = null;
      if (!this.retire('closed')) this.clearPending();
      return;
    }
    if (['session.input_transcript.delta', 'session.output_transcript.delta'].includes(event.type)) {
      this.updateTranscriptRetention();
      const result = this.transcript.push(event);
      if (!result.accepted && !this.transcriptRejectReasons.has(result.reason)) {
        this.transcriptRejectReasons.add(result.reason);
        this.record('transcript_rejected', this.inFlight?.requestId, { reason: result.reason,
          end_ms: result.endMs, elapsedMs: result.elapsedMs, ceilingMs: result.ceilingMs });
      }
      if (result.accepted && event.type === 'session.input_transcript.delta') {
        this.emptyDelegations = 0;
        if (event.delta.trim()) this.onUserSpeechDuringAnswer();
      }
      if (result.accepted && event.type === 'session.output_transcript.delta') {
        this.observeOutputTranscript(event);
      }
      if (result.accepted && event.type === 'session.input_transcript.delta' && this.pending
          && event.start_ms <= this.pending.offsetMs + 500) {
        this.supersedeForSpeech(this.pending); this.debounce(this.pending);
      }
      return;
    }
    if (event.type !== 'session.delegation.created' || event.delegation?.target !== 'client'
        || typeof event.delegation.id !== 'string' || !event.delegation.id || !Number.isFinite(event.offset_ms)) return;
    this.record('delegation_received', this.inFlight?.requestId, { offsetMs: event.offset_ms,
      delegationId: /^[A-Za-z0-9_-]{1,128}$/.test(event.delegation.id) ? event.delegation.id : null });
    const supersedesId = this.pending?.supersedesId;
    const protectedId = this.protected() ? this.inFlight.requestId : this.pending?.protectedId || this.followUps[0]?.followUpTo;
    const followUpTo = this.inFlight?.followUpTo || this.pending?.followUpTo;
    const answerContext = this.inFlight?.answerContext || this.pending?.answerContext || this.followUps[0]?.answerContext;
    if (this.pending) this.clearTimer(this.pending.timer);
    const settings = this.snapshotSettings();
    this.pending = { settings, delegationId: event.delegation.id, offsetMs: event.offset_ms,
      createdAt: this.now(), supersedesId, protectedId, followUpTo, answerContext, afterMs: this.consumedThroughMs };
    this.supersedeForSpeech(this.pending); this.debounce(this.pending);
  }

  speech(pending) {
    return this.transcript.assembleForDelegation(pending.offsetMs,
      { afterMs: Math.max(pending.afterMs, this.consumedThroughMs), includeUserTurns: true, maxWindowMs: pending.settings?.transcriptWindowMs });
  }

  withdrawalFrom(speech) {
    for (const text of [speech.newUserTexts.join(' ').trim(), (speech.newUserTexts.at(-1) ?? '').trim()]) {
      const match = text.match(withdrawal);
      if (!match) continue;
      const tail = match[1].trim();
      // Without a comma or period, the trailing words may name the thing to
      // cancel. Forward the complete instruction, never turn it into an action.
      const remainder = plainWithdrawal(text) ? '' : /^[,.]\s*(.*)$/s.exec(tail)?.[1] ?? text;
      return { remainder, original: text };
    }
    return null;
  }

  supersedeForSpeech(pending) {
    if (!this.speech(pending).empty && this.inFlight && !this.protected()) {
      pending.supersedesId = this.inFlight.requestId; this.retire();
    }
  }

  debounce(pending) {
    this.clearTimer(pending.timer);
    const due = Math.min(this.now() + this.config.transcriptGraceMs, pending.createdAt + this.config.transcriptMaxGraceMs);
    pending.timer = this.setTimer(() => {
      if (this.closed || this.pending !== pending) return;
      this.pending = null; this.dispatch(pending);
    }, Math.max(0, due - this.now()));
  }

  nextId() { return `v-${randomUUID()}`; }

  dispatch(pending) {
    const { delegationId, offsetMs, protectedId, settings } = pending;
    const current = this.speech(pending);
    const active = this.inFlight;
    if (current.empty) {
      this.emptyDelegations++;
      this.telemetry?.counter('empty_transcript');
      const newest = this.transcript.newestUserTiming();
      this.record('empty_transcript', active?.requestId, { offsetMs,
        afterMs: Number.isFinite(pending.afterMs) ? pending.afterMs : null,
        newestUserStartMs: newest.startMs, newestUserEndMs: newest.endMs,
        consecutiveEmpty: this.emptyDelegations });
      if (this.emptyDelegations >= 3) {
        if (this.emptyDelegations === 3) {
          this.record('transcript_stalled', active?.requestId, { reason: 'no_new_user_delta' });
          this.emit('session.commentary.append', delegationId, "Your transcript isn't reaching the bridge. Please disconnect and reconnect.");
        }
        if (active?.deferredReply) { const reply = active.deferredReply; delete active.deferredReply; this.onHookReply(reply); }
        this.scheduleFollowUp(); return;
      }
      if (this.protected(active)) this.reassure(active, delegationId, true);
      else if (active?.deferredReply) { const reply = active.deferredReply; delete active.deferredReply; this.onHookReply(reply); }
      else if (!protectedId) this.emit('session.commentary.append', delegationId, "I didn't catch that clearly — could you repeat your request?");
      this.scheduleFollowUp(); return;
    }
    this.emptyDelegations = 0;
    const transcript = current;
    let followUpTo = this.protected(active) ? active.requestId : protectedId || pending.followUpTo;
    let supersedesId = pending.supersedesId;
    let promptText = safeTranscript(transcript.promptTurns, settings.transcriptCapChars);
    let answerContext = active?.answerContext || pending.answerContext;
    const withdrawn = this.withdrawalFrom(current);
    if (withdrawn) {
      const id = active?.requestId || this.followUps[0]?.requestId || protectedId;
      this.retire('withdrawn');
      for (const job of this.followUps) { this.supersededIds.add(job.requestId); this.retiredReasons.set(job.requestId, 'withdrawn'); }
      this.followUps = []; this.clearTimer(this.followUpTimer); this.followUpTimer = null;
      this.record('withdrawn', id);
      this.emit('session.thinking.append', delegationId, 'User withdrew the previous request; ignore earlier lookup.');
      const remainder = withdrawn.remainder.trim();
      if (!remainder) {
        this.consumedThroughMs = Math.max(this.consumedThroughMs, current.maxEndMs);
        return;
      }
      const context = remainder === withdrawn.original ? '' : ` (full utterance: ${JSON.stringify(withdrawn.original)})`;
      promptText = safeTranscript([{ role: 'user', text: `${remainder}${context}` }], settings.transcriptCapChars);
      supersedesId = id; followUpTo = undefined; answerContext = undefined;
    }
    const ignorable = text => filler(text) && !(answerContext?.spoken && confirmation(text));
    if (!withdrawn && (this.protected(active) || protectedId) && current.newUserTexts.every(ignorable)) {
      if (active) this.reassure(active, delegationId, true);
      this.scheduleFollowUp(); return;
    }
    const job = { settings, requestId: this.nextId(), delegationId, promptText, supersedesId, followUpTo, answerContext,
      offsetMs, afterMs: Math.max(pending.afterMs, this.consumedThroughMs), transcriptEndMs: transcript.maxEndMs,
      transcriptTiming: { segmentCount: transcript.segmentCount, firstSegmentStartMs: transcript.firstSegmentStartMs,
        lastSegmentEndMs: transcript.lastSegmentEndMs },
      withdrawal: Boolean(withdrawn), waitingOnOwnRequest: Boolean(withdrawn && supersedesId) };
    if (!withdrawn && (this.protected(active) || this.followUps.length)) {
      const replaced = this.followUps.pop();
      if (replaced) { this.supersededIds.add(replaced.requestId); this.retiredReasons.set(replaced.requestId, 'superseded'); }
      this.followUps.push(job); this.record('follow_up_queued', job.requestId,
        { followUpTo, ...(replaced ? { supersedesId: replaced.requestId } : {}) });
      if (active) this.reassure(active, delegationId, true);
      if (active?.deferredReply) { const reply = active.deferredReply; delete active.deferredReply; this.onHookReply(reply); }
      this.scheduleFollowUp(); return;
    }
    if (this.inFlight) { job.supersedesId = this.inFlight.requestId; this.retire(); }
    this.start(job);
  }

  scheduleFollowUp() {
    if (this.closed || this.inFlight || this.pending || !this.followUps.length || this.followUpTimer !== null) return;
    // Queue the accepted answer on the voice channel before dispatching more work.
    this.followUpTimer = this.setTimer(() => {
      this.followUpTimer = null;
      if (!this.closed && !this.inFlight && !this.pending && this.followUps.length) this.start(this.followUps.shift());
    }, 0);
  }

  reassure(active, delegationId = active.delegationId, force = false, reason = 'own_request') {
    if (this.isOrchestratorBlocked?.()) return;
    if (active.busyReason !== reason) { this.record('busy', active.requestId, { reason }); active.busyReason = reason; }
    if (force || !active.stillWorkingSent) {
      active.stillWorkingSent = true; this.clearTimer(active.stillTimer);
      this.emit('session.commentary.append', delegationId, reason === 'delivery_unconfirmed'
        ? 'Still trying to confirm your request.' : reason === 'own_request'
          ? 'Still working on your last request.' : 'Sending your request — one moment.');
    }
  }

  armTimers(active) {
    this.clearTimer(active.stillTimer); this.clearTimer(active.timeoutTimer);
    active.stillTimer = this.setTimer(() => {
      if (this.inFlight === active && !active.stillWorkingSent) this.reassure(active);
    }, this.config.stillWorkingMs);
    active.timeoutTimer = this.setTimer(() => {
      if (this.inFlight !== active) return;
      this.record('timeout', active.requestId); this.retire('timeout');
      this.emit('session.commentary.append', active.delegationId, "The orchestrator is still working — I'll leave the full answer in chat.");
      this.scheduleFollowUp();
    }, active.sent ? active.answerTimeoutMs : active.queueTimeoutMs);
  }

  start(job) {
    job = { ...job, settings: job.settings ?? this.snapshotSettings() };
    // A queued follow-up may have been assembled before its parent was sent.
    // Rebase it on confirmed delivery, retaining the parent text if delivery failed.
    if (!job.withdrawal && job.afterMs < this.consumedThroughMs) {
      const transcript = this.speech(job);
      if (transcript.empty) { this.scheduleFollowUp(); return; }
      job = { ...job, afterMs: this.consumedThroughMs, promptText: safeTranscript(transcript.promptTurns, job.settings.transcriptCapChars),
        transcriptEndMs: transcript.maxEndMs,
        transcriptTiming: { segmentCount: transcript.segmentCount, firstSegmentStartMs: transcript.firstSegmentStartMs,
          lastSegmentEndMs: transcript.lastSegmentEndMs } };
    }
    const startedAtMs = this.now();
    const span = this.telemetry?.startSpan('voice.request', {
      attributes: { 'voice.request_id': job.requestId, correlation_id: job.requestId },
    });
    const context = span ? { traceparent: span.traceparent, correlation_id: job.requestId } : {};
    const active = { ...job, answerContext: job.answerContext || { spoken: false },
      sessionId: this.sessionId, startedAtMs, span, context,
      answerTimeoutMs: job.settings.answerTimeoutMs,
      queueTimeoutMs: job.settings.pendingTtlMs,
      sentAtMs: startedAtMs, sent: false, sending: false,
      stillWorkingSent: false, controller: new AbortController() };
    this.inFlight = active; this.record('dispatch', active.requestId,
      { ...job.transcriptTiming, ...(job.followUpTo ? { followUpTo: job.followUpTo } : {}),
        ...(job.supersedesId ? { supersedesId: job.supersedesId } : {}) });
    try {
      this.createRequest?.({ id: active.requestId, sessionId: this.sessionId, transcript: job.promptText,
        supersedesId: job.supersedesId, followUpTo: job.followUpTo, settings: active.settings, ...context });
      this.writePendingRequest({ id: active.requestId, sentAtMs: active.sentAtMs, ...context });
    }
    catch { this.deliveryFailed(active); return; }
    this.armTimers(active);
    const relation = job.followUpTo ? ` (Follow-up to ${job.followUpTo})` : job.supersedesId ? ` (Supersedes ${job.supersedesId})` : job.withdrawal ? ' (Supersedes prior request)' : '';
    const text = `[voice:${active.requestId}]${relation} ${job.promptText}`;
    try {
      this.observeDelivery(active, this.sendToOrchestrator({ requestId: active.requestId, text, supersedesId: job.supersedesId,
        signal: active.controller.signal, deadlineMs: startedAtMs + active.queueTimeoutMs, settings: active.settings,
        onProgress: event => {
          if (this.inFlight !== active || this.closed) return;
          if (event.phase === 'sending') active.sending = true;
          if (event.phase === 'unconfirmed') {
            active.sending = true;
            this.reassure(active, active.delegationId, false, 'delivery_unconfirmed');
          }
          if (event.phase === 'busy') active.sending = false;
          if (event.phase === 'blocked') this.markBlocked(active, event.kind);
          if (event.phase === 'sent') this.markSent(active, event.terminalState);
        } }));
    } catch { this.deliveryFailed(active); }
  }

  markSent(active, terminalState) {
    if (this.closed || this.inFlight !== active) return;
    if (!active.sent) {
      active.sent = true; active.sending = false; active.stillWorkingSent = false;
      // Unsent jobs never consume speech, so supersede/failure keeps their text available.
      this.consumedThroughMs = Math.max(this.consumedThroughMs, active.transcriptEndMs ?? -Infinity);
      const sentAtMs = this.now();
      try { this.writePendingRequest({ id: active.requestId, sentAtMs, ...active.context }); active.sentAtMs = sentAtMs; }
      catch { this.record('pending_write_failed', active.requestId); }
      this.record('sent', active.requestId); this.armTimers(active);
    }
    if (terminalState === 'working' && !active.workingReceiptSent) {
      active.workingReceiptSent = true; active.stillWorkingSent = true; this.clearTimer(active.stillTimer);
      this.emit('session.commentary.append', active.delegationId, "Got it, I'll answer when I finish what I'm doing.");
    }
  }

  markBlocked(active, kind) {
    if (this.inFlight !== active || this.closed) return;
    kind = kind === 'question' ? 'question' : 'permission';
    active.sending = false; active.stillWorkingSent = true; this.clearTimer(active.stillTimer);
    if (active.blockedKind === kind) return;
    active.blockedKind = kind; this.record('blocked', active.requestId, { kind });
    if (this.notifyBlocked) this.notifyBlocked(kind);
    else this.emit('session.commentary.append', active.delegationId, blockedNotice(kind));
  }

  observeDelivery(active, result) {
    if (result?.then) { result.then(value => this.observeDelivery(active, value), () => this.deliveryFailed(active)); return; }
    if (this.closed || this.inFlight !== active) return;
    if (result?.status === 'blocked') {
      this.markBlocked(active, result.kind);
      if (result.completion) this.observeDelivery(active, result.completion);
    } else if (result?.status === 'busy') {
      active.sending = false;
      if (result.terminalState === 'working' && !active.workingReceiptSent) {
        active.workingReceiptSent = true; active.stillWorkingSent = true; this.clearTimer(active.stillTimer);
        this.emit('session.commentary.append', active.delegationId, "Got it, I'll answer when I finish what I'm doing.");
      } else if (result.terminalState !== 'working') {
        this.reassure(active, active.delegationId, false, active.followUpTo || active.sent || active.waitingOnOwnRequest ? 'own_request' : 'delivery_retry');
      }
      if (result.completion) this.observeDelivery(active, result.completion);
    } else if (result?.status === 'sent') this.markSent(active, result.terminalState);
    else this.deliveryFailed(active, result?.reason);
  }

  deliveryFailed(active, reason = 'delivery_failed') {
    if (this.closed || this.inFlight !== active) return;
    this.record('delivery_failed', active.requestId, { reason }); this.retire('delivery_failed');
    if (active.blockedKind && this.notifyBlocked) this.notifyBlocked(active.blockedKind);
    else this.emit('session.commentary.append', active.delegationId, active.blockedKind ? blockedNotice(active.blockedKind)
      : reason === 'send_timeout' ? "I couldn't confirm it reached your orchestrator. Check the terminal."
        : "I couldn't reach your orchestrator right now. Check the terminal.");
    this.scheduleFollowUp();
  }

  onHookReply({ id, message, hookEvent, failed } = {}) {
    const active = this.inFlight;
    const reason = this.closed ? 'closed' : this.retiredReasons.get(id) || (this.deliveredIds.has(id) ? 'duplicate'
      : !active ? 'no_in_flight' : active.requestId !== id ? 'id_mismatch' : null);
    if (reason) {
      this.record('hook_rejected', this.retiredReasons.has(id) || this.deliveredIds.has(id) ? id : active?.requestId, { reason });
      return { accepted: false };
    }
    this.markSent(active); // A matching reply is itself proof the request reached orch.
    const withdrawing = this.pending && this.withdrawalFrom(this.speech(this.pending));
    if (withdrawing) {
      if (active.deferredReply) { this.record('hook_rejected', id, { reason: 'duplicate_held' }); return { accepted: false }; }
      active.deferredReply = { id, message, hookEvent, failed }; return { accepted: true, deferred: true };
    }
    if (this.pending) this.pending.protectedId = active.requestId;
    this.deliveredIds.add(id); this.record('hook_accepted', id);
    this.retire(false, failed === true || hookEvent === 'StopFailure' ? 'failed' : 'answered');
    const content = failed === true || hookEvent === 'StopFailure'
      ? 'The orchestrator hit an error handling that request — check chat for details.' : spokenReply(message, this.config.maxCommentaryChars);
    this.answerRequest?.({ id, message, spokenText: content, failed: failed === true || hookEvent === 'StopFailure' });
    active.answerContext.spoken = true;
    this.trackSpokenAnswer({ id, spokenText: content });
    this.emit('session.commentary.append', active.delegationId, content, `ans_${id}`);
    this.scheduleFollowUp();
    return { accepted: true };
  }

  trackSpokenAnswer({ id, spokenText } = {}) {
    if (this.closed || !id || typeof spokenText !== 'string' || !spokenText.trim()) return;
    if (this.unspokenAnswers.some(item => item.id === id)) return;
    if (this.unspokenAnswers.length >= 20) {
      const dropped = this.unspokenAnswers.shift();
      this.clearTimer(dropped.retryTimer);
    }
    this.unspokenAnswers.push({ id, spokenText, output: '', lastStartMs: null, retries: 0, retryTimer: null, retryStartMs: null });
  }

  onUserSpeechDuringAnswer() {
    if (this.closed || !this.unspokenAnswers.length) return;
    for (const item of this.unspokenAnswers) {
      if (item.retries >= this.config.maxAnswerRetries) continue;
      if (item.retryStartMs === null) item.retryStartMs = this.now();
      this.clearTimer(item.retryTimer);
      const due = Math.min(this.now() + this.config.answerRetryMs, item.retryStartMs + this.config.answerRetryMaxMs);
      item.retryTimer = this.setTimer(() => {
        item.retryTimer = null;
        item.retryStartMs = null;
        if (this.closed || !this.unspokenAnswers.includes(item) || item.retries >= this.config.maxAnswerRetries) return;
        item.retries++;
        this.record('answer_resent', item.id, { attempt: item.retries });
        this.emit('session.instructions.append', null, `Immediately tell the caller: ${item.spokenText}`,
          `ans_retry_${item.id}_${item.retries}`);
      }, Math.max(0, due - this.now()));
    }
  }

  observeOutputTranscript(event) {
    if (this.closed || !this.unspokenAnswers.length) return;
    for (const item of this.unspokenAnswers) {
      const sameStart = item.lastStartMs === event.start_ms;
      if (!sameStart && item.output && event.delta && !/\s$/.test(item.output) && !/^\s/.test(event.delta)) {
        item.output += ' ';
      }
      item.output = (item.output + event.delta).slice(-4000);
      item.lastStartMs = event.start_ms;
    }
    for (let i = 0; i < this.unspokenAnswers.length; ) {
      const item = this.unspokenAnswers[i];
      const matched = matchSpokenAnswer(item.spokenText, item.output);
      if (!matched) { i++; continue; }
      this.clearTimer(item.retryTimer);
      this.unspokenAnswers.splice(i, 1);
      this.markAnswerSpoken?.(item.id);
      this.record('answer_spoken', item.id);
      for (let j = i; j < this.unspokenAnswers.length; j++) {
        this.unspokenAnswers[j].output = consumeMatchedWords(this.unspokenAnswers[j].output, matched);
      }
    }
  }
}
