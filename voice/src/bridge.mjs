import { blockedNotice } from './blocked-alerts.mjs';
import { TranscriptBuffer } from './transcript-buffer.mjs';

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

function safeTranscript(text) {
  return text.toWellFormed().replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').replace(/\s+/g, ' ')
    .replace(/\[(?=voice)/gi, '(').trim();
}

function spokenReply(message, maxChars) {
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

export class VoiceBridge {
  constructor({ sessionId, sendSideband, sendToOrchestrator, writePendingRequest = () => {},
    clearPendingRequest = () => {}, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout,
    config = {}, log = () => {}, notifyBlocked }) {
    Object.assign(this, { sessionId, sendSideband, sendToOrchestrator, writePendingRequest,
      clearPendingRequest, now, setTimer, clearTimer, log, notifyBlocked });
    this.config = { transcriptGraceMs: 350, transcriptMaxGraceMs: 700, stillWorkingMs: 6000,
      requestTimeoutMs: 45_000, replyTimeoutMs: 120_000, maxCommentaryChars: 1400, ...config };
    this.transcript = new TranscriptBuffer({ now, sessionStartMs: this.config.sessionStartMs ?? now(),
      maxTimestampMs: 2 * (this.config.maxSessionMs ?? 1_800_000), futureMarginMs: this.config.transcriptFutureMarginMs });
    this.seenIds = new Set(); this.supersededIds = new Set(); this.deliveredIds = new Set();
    this.retiredReasons = new Map(); this.followUps = []; this.followUpTimer = null;
    this.seq = 0; this.pending = null; this.inFlight = null; this.closed = false;
    this.consumedThroughMs = -Infinity; this.emptyDelegations = 0; this.transcriptRejectReasons = new Set();
  }

  record(event, requestId, details = {}) {
    try { this.log({ event, sessionId: this.sessionId, requestId: requestId ?? null, ...details }); } catch {}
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

  retire(reason = 'superseded') {
    const active = this.inFlight;
    if (!active) return null;
    this.inFlight = null;
    this.clearTimer(active.stillTimer); this.clearTimer(active.timeoutTimer);
    if (reason) { this.supersededIds.add(active.requestId); this.retiredReasons.set(active.requestId, reason); }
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
      this.pending = null;
      if (!this.retire('closed')) this.clearPending();
      return;
    }
    if (['session.input_transcript.delta', 'session.output_transcript.delta'].includes(event.type)) {
      const result = this.transcript.push(event);
      if (!result.accepted && !this.transcriptRejectReasons.has(result.reason)) {
        this.transcriptRejectReasons.add(result.reason);
        this.record('transcript_rejected', this.inFlight?.requestId, { reason: result.reason,
          end_ms: result.endMs, elapsedMs: result.elapsedMs, ceilingMs: result.ceilingMs });
      }
      if (result.accepted && event.type === 'session.input_transcript.delta') this.emptyDelegations = 0;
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
    this.pending = { delegationId: event.delegation.id, offsetMs: event.offset_ms,
      createdAt: this.now(), supersedesId, protectedId, followUpTo, answerContext, afterMs: this.consumedThroughMs };
    this.supersedeForSpeech(this.pending); this.debounce(this.pending);
  }

  speech(pending) {
    return this.transcript.assembleForDelegation(pending.offsetMs, { afterMs: pending.afterMs, includeUserTurns: true });
  }

  withdrawalFrom(speech) {
    for (const text of [speech.userTexts.join(' ').trim(), speech.latestUserText.trim()]) {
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

  nextId() {
    const short = this.sessionId.replace(/[^A-Za-z0-9_-]/g, '').slice(-12) || 'session';
    return `v-${short}-${++this.seq}`;
  }

  dispatch(pending) {
    const { delegationId, offsetMs, protectedId } = pending;
    const current = this.speech(pending);
    const active = this.inFlight;
    if (current.empty) {
      this.emptyDelegations++;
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
    const transcript = this.transcript.assembleForDelegation(offsetMs);
    this.consumedThroughMs = Math.max(this.consumedThroughMs, transcript.maxEndMs ?? -Infinity);
    let followUpTo = this.protected(active) ? active.requestId : protectedId || pending.followUpTo;
    let supersedesId = pending.supersedesId;
    let promptText = safeTranscript(transcript.promptText);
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
      if (!remainder) return;
      const context = remainder === withdrawn.original ? '' : ` (full utterance: ${JSON.stringify(withdrawn.original)})`;
      promptText = safeTranscript(`User: ${remainder}${context}`);
      supersedesId = id; followUpTo = undefined; answerContext = undefined;
    }
    const ignorable = text => filler(text) && !(answerContext?.spoken && confirmation(text));
    if (!withdrawn && (this.protected(active) || protectedId) && current.userTexts.every(ignorable)) {
      if (active) this.reassure(active, delegationId, true);
      this.scheduleFollowUp(); return;
    }
    const job = { requestId: this.nextId(), delegationId, promptText, supersedesId, followUpTo, answerContext,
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
    if (active.busyReason !== reason) { this.record('busy', active.requestId, { reason }); active.busyReason = reason; }
    if (force || !active.stillWorkingSent) {
      active.stillWorkingSent = true; this.clearTimer(active.stillTimer);
      this.emit('session.commentary.append', delegationId, reason === 'own_request'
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
    }, active.sent ? this.config.replyTimeoutMs : this.config.requestTimeoutMs);
  }

  start(job) {
    const startedAtMs = this.now();
    const active = { ...job, answerContext: job.answerContext || { spoken: false },
      sessionId: this.sessionId, sentAtMs: startedAtMs, sent: false, sending: false,
      stillWorkingSent: false, controller: new AbortController() };
    this.inFlight = active; this.record('dispatch', active.requestId,
      { ...(job.followUpTo ? { followUpTo: job.followUpTo } : {}), ...(job.supersedesId ? { supersedesId: job.supersedesId } : {}) });
    try { this.writePendingRequest({ id: active.requestId, sentAtMs: active.sentAtMs }); }
    catch { this.deliveryFailed(active); return; }
    this.armTimers(active);
    const relation = job.followUpTo ? ` (Follow-up to ${job.followUpTo})` : job.supersedesId ? ` (Supersedes ${job.supersedesId})` : job.withdrawal ? ' (Supersedes prior request)' : '';
    const text = `[voice:${active.requestId}]${relation} ${job.promptText}`;
    try {
      this.observeDelivery(active, this.sendToOrchestrator({ requestId: active.requestId, text, supersedesId: job.supersedesId,
        signal: active.controller.signal, deadlineMs: startedAtMs + this.config.requestTimeoutMs,
        onProgress: event => {
          if (this.inFlight !== active || this.closed) return;
          if (event.phase === 'sending') active.sending = true;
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
      const sentAtMs = this.now();
      try { this.writePendingRequest({ id: active.requestId, sentAtMs }); active.sentAtMs = sentAtMs; }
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
      this.reassure(active, active.delegationId, false, active.followUpTo || active.sent || active.waitingOnOwnRequest ? 'own_request' : 'delivery_retry');
      if (result.completion) this.observeDelivery(active, result.completion);
    } else if (result?.status === 'sent') this.markSent(active, result.terminalState);
    else this.deliveryFailed(active);
  }

  deliveryFailed(active) {
    if (this.closed || this.inFlight !== active) return;
    this.record('delivery_failed', active.requestId); this.retire('delivery_failed');
    this.emit('session.commentary.append', active.delegationId, active.blockedKind ? blockedNotice(active.blockedKind)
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
    this.deliveredIds.add(id); this.record('hook_accepted', id); this.retire(false);
    const content = failed === true || hookEvent === 'StopFailure'
      ? 'The orchestrator hit an error handling that request — check chat for details.' : spokenReply(message, this.config.maxCommentaryChars);
    active.answerContext.spoken = true;
    this.emit('session.commentary.append', active.delegationId, content, `ans_${id}`);
    this.scheduleFollowUp();
    return { accepted: true };
  }
}
