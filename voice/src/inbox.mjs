import { randomBytes } from 'node:crypto';
import { closeSync, constants, fchmodSync, fstatSync, openSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { loadPrivateFile } from './config.mjs';
import { ensureStateDirectory, writePrivateText } from './private-state.ts';
import { DEFAULT_SETTINGS } from './settings-schema.ts';
import { canvasContextMetadata } from './canvas-context.ts';

export const RETENTION_MS = 86_400_000;
export const PENDING_TTL_MS = DEFAULT_SETTINGS.pendingTtlMs;
export const DELIVERED_TTL_MS = 1_800_000;
const liveStates = new Set(['pending', 'delivered', 'acked']);
const unsurfacedExcludedReplyStates = new Set(['spoken', 'withdrawn', 'superseded', 'stale', 'surfaced_silent', 'text_only']);
const validPromptId = value => typeof value === 'string' && value.length > 0 && value.length <= 256;

export function effectiveState(entry, now = Date.now(), { pendingTtlMs = PENDING_TTL_MS,
  deliveredTtlMs = DELIVERED_TTL_MS } = {}) {
  if (!entry) return 'unknown';
  if (!liveStates.has(entry.state)) return entry.state;
  const timestamp = entry.state === 'pending' ? entry.createdAtMs : entry.deliveredAtMs ?? entry.createdAtMs;
  const ttl = entry.state === 'pending' ? entry.settings?.pendingTtlMs ?? pendingTtlMs : deliveredTtlMs;
  return !Number.isFinite(timestamp) || timestamp > now || now - timestamp >= ttl ? 'expired' : entry.state;
}

export function readInbox(stateDir) {
  ensureStateDirectory(stateDir, { create: false });
  const file = path.join(stateDir, 'inbox.jsonl');
  const content = loadPrivateFile(file, { exactMode: 0o600, requireOwner: true });
  const entries = new Map();
  const lines = content.split('\n');
  // Appends always end in a newline. An interrupted last write is discarded.
  lines.pop();
  for (const line of lines) {
    if (!line) continue;
    const event = JSON.parse(line);
    if (event.op === 'create') entries.set(event.id, { ...event, kind: event.kind === 'typed' ? 'typed' : 'voice' });
    else if (event.op === 'transition' && entries.has(event.id)) Object.assign(entries.get(event.id), event);
    else throw new Error('Invalid inbox event');
  }
  return entries;
}

export function sameSession(entry, identity) {
  return Boolean(identity?.sessionId && entry.orchSessionId === identity.sessionId
    && entry.terminalId === identity.terminalId);
}

export class VoiceInbox {
  constructor({ stateDir, now = Date.now, pendingTtlMs = PENDING_TTL_MS, deliveredTtlMs = DELIVERED_TTL_MS, escalationUpdateTtlMs = 14_400_000, telemetry = null, initialize = true }) {
    this.stateDir = stateDir;
    this.now = now;
    this.pendingTtlMs = pendingTtlMs;
    this.deliveredTtlMs = deliveredTtlMs; this.escalationUpdateTtlMs = escalationUpdateTtlMs;
    this.telemetry = telemetry;
    ensureStateDirectory(stateDir);
    this.file = path.join(stateDir, 'inbox.jsonl');
    this.flag = path.join(stateDir, 'pending.flag');
    this.typedFlag = path.join(stateDir, 'typed-live.flag');
    this.bootId = randomBytes(8).toString('hex');
    this.changeSeq = 0;
    this.entryChangeSeq = new Map();
    this.entries = new Map(); this.sequence = 0;
    if (initialize) this.initialize();
  }

  initialize() {
    const { stateDir } = this;
    try { this.entries = readInbox(stateDir); }
    catch (error) {
      // Only a genuinely absent file starts an empty inbox; unsafe files fail closed.
      try { const fd = openSync(this.file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); closeSync(fd); }
      catch { throw error; }
      this.entries = new Map();
    }
    this.sequence = Math.max(0, ...[...this.entries.values()].map(entry => entry.seq));
    this.entryChangeSeq = new Map([...this.entries.keys()].map(id => [id, this.changeSeq]));
    this.compact(); // Also repairs a torn trailing append before any new writes.
  }

  append(event) {
    const fd = openSync(this.file, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT
      | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.uid !== process.getuid()) throw new Error('Invalid inbox file');
      fchmodSync(fd, 0o600);
      writeFileSync(fd, `${JSON.stringify(event)}\n`);
    } finally { closeSync(fd); }
    const prevState = event.op === 'create' ? null : this.entries.get(event.id)?.state ?? null;
    if (event.op === 'create') this.entries.set(event.id, { ...event, kind: event.kind === 'typed' ? 'typed' : 'voice' });
    else Object.assign(this.entries.get(event.id), event);
    this.entryChangeSeq.set(event.id, ++this.changeSeq);
    this.syncFlag();
    const entry = this.entries.get(event.id);
    if (this.telemetry && entry && (event.op === 'create' || prevState !== event.state)) {
      this.telemetry.log?.(`inbox.${event.state}`, {
        'voice.request_id': entry.id,
        correlation_id: entry.correlation_id ?? entry.id,
        ...(entry.deliveryMethod ? { 'executor.transport': entry.deliveryMethod } : {}),
        ...(entry.orchSessionId ? { 'orch.session_id': entry.orchSessionId } : {}),
        ...(event.state === 'withdrawn' && typeof event.reason === 'string' ? { error_class: event.reason } : {}),
        ...(Number.isFinite(entry.createdAtMs) ? { duration_ms: Math.max(0, this.now() - entry.createdAtMs) } : {}),
      }, entry.traceparent ? { traceparent: entry.traceparent } : undefined);
    }
    return entry;
  }

  transition(id, state, fields = {}) {
    return this.append({ op: 'transition', id, ts: this.now(), ...fields, state });
  }

  syncFlag() {
    const entries = [...this.entries.values()];
    if (entries.some(entry => this.state(entry) === 'pending')) writePrivateText(this.flag, '');
    else { try { unlinkSync(this.flag); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
    if (entries.some(entry => entry.kind === 'typed' && liveStates.has(this.state(entry)))) writePrivateText(this.typedFlag, '');
    else { try { unlinkSync(this.typedFlag); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
  }

  cursor() { return `${this.bootId}:${this.changeSeq}`; }

  changedSince(cursor) {
    const match = typeof cursor === 'string' ? /^([a-f0-9]+):(\d+)$/.exec(cursor) : null;
    const sinceSeq = match ? Number(match[2]) : NaN;
    if (!match || match[1] !== this.bootId || !Number.isSafeInteger(sinceSeq) || sinceSeq < 0 || sinceSeq > this.changeSeq) {
      return { reset: true, cursor: this.cursor(), entries: this.snapshot() };
    }
    const cutoff = this.now() - RETENTION_MS;
    const entries = [...this.entries.values()]
      .filter(entry => entry.createdAtMs > cutoff && (this.entryChangeSeq.get(entry.id) ?? 0) > sinceSeq)
      .sort((a, b) => b.seq - a.seq)
      .map(entry => ({ ...entry, state: this.state(entry) }));
    return { reset: false, cursor: this.cursor(), entries };
  }

  state(entry) { return effectiveState(entry, this.now(), this); }

  expire() {
    for (const entry of this.entries.values()) {
      if (liveStates.has(entry.state) && this.state(entry) === 'expired') this.transition(entry.id, 'expired');
    }
  }

  /**
   * @param {{
   *   id: string,
   *   kind?: 'voice' | 'typed',
   *   sessionId: string,
   *   transcript: string,
   *   supersedesId?: string | null,
   *   followUpTo?: string | null,
   *   settings?: Record<string, unknown>,
   *   traceparent?: string,
   *   correlation_id?: string,
   *   targetName?: string,
   *   canvasContext?: import('./canvas-context.ts').CanvasContextMetadata | null,
   * }} input
   */
  create({ id, kind = 'voice', sessionId, transcript, supersedesId = null, followUpTo = null, settings = undefined, traceparent = undefined, correlation_id = undefined, targetName = undefined, canvasContext = undefined }) {
    this.expire();
    if (this.entries.has(id)) throw new Error('Duplicate voice request');
    for (const entry of this.entries.values()) {
      if (entry.state === 'pending' && (entry.id === supersedesId || (followUpTo && entry.followUpTo === followUpTo))) {
        this.withdraw(entry.id, 'superseded');
      }
    }
    const normalizedKind = kind === 'typed' ? 'typed' : 'voice';
    const metadata = canvasContextMetadata(canvasContext);
    return this.append({ op: 'create', id, kind: normalizedKind, seq: ++this.sequence, sessionId, createdAtMs: this.now(),
      state: 'pending', targetName, updates: [], transcript, supersedesId, followUpTo, ...(settings ? { settings } : {}),
      ...(metadata ? { canvasContext: metadata } : {}),
      ...(traceparent ? { traceparent, correlation_id } : {}), replyText: null, spokenText: null,
      replySpoken: false, replyState: null, replyPriority: null, replyQueuedAtMs: null, replySpokenAtMs: null,
      late: false, lateSurfacedAtMs: null, failed: false, error: null, reason: null });
  }

  oldestPending(targetName = undefined) {
    this.expire();
    const matches = entry => targetName === undefined || (entry.targetName ?? 'orch') === targetName;
    if ([...this.entries.values()].some(entry => matches(entry) && ['delivered', 'acked'].includes(entry.state))) return null;
    return [...this.entries.values()].filter(entry => matches(entry) && entry.state === 'pending').sort((a, b) => a.seq - b.seq)[0];
  }

  deliver(id, method, identity = {}) {
    const entry = this.entries.get(id);
    if (this.state(entry) !== 'pending') return null;
    return this.transition(id, 'delivered', { deliveredAtMs: this.now(), deliveryMethod: method,
      ...(identity.sessionId ? { orchSessionId: identity.sessionId, terminalId: identity.terminalId,
        interactivePid: identity.interactivePid } : {}) });
  }

  requeue(id) {
    const entry = this.entries.get(id);
    if (entry?.state === 'delivered' && ['hc-send', 'session-socket'].includes(entry.deliveryMethod)) {
      return this.transition(id, 'pending', { deliveredAtMs: null, deliveryMethod: null, orchSessionId: null, terminalId: null, interactivePid: null });
    }
    return null;
  }

  ack(id, identity) {
    this.expire();
    const entry = this.entries.get(id), previousState = this.state(entry);
    if (!identity?.sessionId) return { valid: false, state: previousState, reason: entry?.reason ?? null };
    if (previousState === 'acked') return { valid: sameSession(entry, identity), state: previousState, reason: entry?.reason ?? null, entry };
    if (previousState !== 'delivered') return { valid: false, state: previousState, reason: entry?.reason ?? null };
    if (entry.orchSessionId && !sameSession(entry, identity)) return { valid: false, state: previousState, reason: entry?.reason ?? null };
    this.transition(id, 'acked', { deliveredAtMs: entry.deliveredAtMs ?? this.now(), ackedAtMs: this.now(),
      orchSessionId: identity.sessionId, terminalId: identity.terminalId, interactivePid: identity.interactivePid,
      ...(validPromptId(identity.promptId) ? { orchPromptId: identity.promptId } : {}) });
    return { valid: true, state: previousState, reason: entry?.reason ?? null, entry };
  }

  reviveUnacked(id, identity, windowMs = 60_000) {
    const entry = this.entries.get(id);
    if (entry?.state !== 'withdrawn' || entry.reason !== 'socket_unacked' || !Number.isFinite(entry.withdrawnAtMs)
        || this.now() - entry.withdrawnAtMs > windowMs || this.now() < entry.withdrawnAtMs
        || !identity?.sessionId || entry.terminalId !== identity.terminalId
        || [...this.entries.values()].some(other => other.id !== id && (other.targetName ?? 'orch') === (entry.targetName ?? 'orch') && ['delivered', 'acked'].includes(this.state(other)))) return false;
    this.transition(id, 'acked', { ackedAtMs: this.now(), reason: null,
      orchSessionId: identity.sessionId, interactivePid: identity.interactivePid,
      ...(validPromptId(identity.promptId) ? { orchPromptId: identity.promptId } : {}) });
    return true;
  }

  recordUpdate(id, update) {
    const entry = this.entries.get(id);
    if (entry?.state !== 'answered' || !Number.isFinite(entry.answeredAtMs) || this.now() - entry.answeredAtMs >= this.escalationUpdateTtlMs
        || this.now() < entry.answeredAtMs || (entry.updates?.length ?? 0) >= 3) return null;
    this.transition(id, 'answered', { updates: [...(entry.updates ?? []), { ...update, replyState: 'queued', replySpoken: false, surfacedAtMs: null }] });
    return entry.updates.at(-1);
  }

  markUpdateState(id, updateId, replyState, fields = {}) {
    const entry = this.entries.get(id);
    if (!entry?.updates?.some(update => update.updateId === updateId)) return null;
    if (!['spoken', 'surfaced_silent'].includes(replyState)) replyState = 'queued';
    return this.transition(id, entry.state, { updates: entry.updates.map(update => update.updateId === updateId
      ? { ...update, ...fields, replyState, replySpoken: replyState === 'spoken',
        ...(replyState === 'surfaced_silent' ? { surfacedAtMs: this.now() } : {}) } : update) });
  }

  withdraw(id, reason = 'withdrawn') {
    const entry = this.entries.get(id);
    if (liveStates.has(this.state(entry))) this.transition(id, 'withdrawn', { reason, withdrawnAtMs: this.now() });
  }

  answer(id, fields = {}) {
    this.expire();
    const entry = this.entries.get(id);
    if (entry?.state === 'answered') return { accepted: false, duplicate: true };
    if (!['delivered', 'acked'].includes(this.state(entry))) return { accepted: false };
    const ts = this.now();
    const replyState = fields.replyState ?? (fields.replySpoken ? 'spoken' : 'queued');
    const replyPriority = fields.replyPriority ?? (fields.failed ? 'urgent' : 'normal');
    const replyQueuedAtMs = fields.replyQueuedAtMs ?? ts;
    const replySpokenAtMs = fields.replySpoken ? (fields.replySpokenAtMs ?? ts) : (fields.replySpokenAtMs ?? null);
    this.transition(id, 'answered', {
      answeredAtMs: ts,
      ...fields,
      replyState,
      replyPriority,
      replyQueuedAtMs,
      replySpokenAtMs,
    });
    return { accepted: true };
  }

  markReplyState(id, replyState, fields = {}) {
    const entry = this.entries.get(id);
    if (!entry || entry.state !== 'answered') return null;
    const ts = this.now();
    /** @type {Record<string, unknown>} */
    const extra = { ...fields, replyState };
    if (replyState === 'spoken') {
      extra.replySpoken = true;
      if (extra.replySpokenAtMs === undefined) extra.replySpokenAtMs = ts;
    } else if (replyState === 'surfaced_silent') {
      if (extra.lateSurfacedAtMs === undefined) extra.lateSurfacedAtMs = ts;
    }
    return this.transition(id, 'answered', extra);
  }

  unspokenPriorReplies(sessionId, limit = 5) {
    return this.history({ limit: 200 })
      .filter(entry => entry.state === 'answered'
        && entry.kind !== 'typed'
        && entry.replySpoken !== true
        && entry.lateSurfacedAtMs == null
        && (sessionId == null || entry.sessionId !== sessionId)
        && !unsurfacedExcludedReplyStates.has(entry.replyState)
        && Boolean(entry.spokenText))
      .slice(0, limit)
      .reverse();
  }

  unspokenUpdates(sessionId, limit = 5) {
    return this.history({ limit: 200 }).filter(entry => entry.state === 'answered'
      && entry.kind !== 'typed'
      && (sessionId == null || entry.sessionId !== sessionId))
      .flatMap(entry => (entry.updates ?? []).filter(update => update.replySpoken === false
        && update.surfacedAtMs == null && update.replyState !== 'surfaced_silent' && Boolean(update.spokenText))
        .map(update => ({ ...update, id: update.updateId, originalId: entry.id, sessionId: entry.sessionId, transcript: entry.transcript })))
      .slice(0, limit).reverse();
  }

  queuedReplies(sessionId) {
    return this.history({ limit: 200 })
      .filter(entry => entry.state === 'answered'
        && entry.kind !== 'typed'
        && entry.replySpoken !== true
        && (!sessionId || entry.sessionId === sessionId)
        && (entry.replyState == null || entry.replyState === 'queued' || entry.replyState === 'draining')
        && Boolean(entry.spokenText))
      .sort((a, b) => (a.replyPriority === 'urgent' ? 0 : 1) - (b.replyPriority === 'urgent' ? 0 : 1) || a.seq - b.seq);
  }

  history({ limit = 50, since = 0 } = {}) {
    this.expire();
    return this.snapshot({ limit, since });
  }

  snapshot({ limit = Infinity, since = 0 } = {}) {
    return [...this.entries.values()].filter(entry => entry.createdAtMs > this.now() - RETENTION_MS
      && entry.createdAtMs >= since).sort((a, b) => b.seq - a.seq).slice(0, limit)
      .map(entry => ({ ...entry, state: this.state(entry) }));
  }

  compact() {
    this.entries = new Map([...this.entries].filter(([, entry]) => entry.createdAtMs > this.now() - RETENTION_MS));
    for (const id of this.entryChangeSeq.keys()) {
      if (!this.entries.has(id)) this.entryChangeSeq.delete(id);
    }
    const events = [...this.entries.values()].map(entry => ({ ...entry, op: 'create' }));
    writePrivateText(this.file, events.map(event => `${JSON.stringify(event)}\n`).join(''));
    this.expire(); this.syncFlag();
  }
}
