import type { CanvasInput, CanvasSpoolItem, SpoolItem, CanvasSeen, WatcherState, CanvasStatusEvent, WorkerSpoolItem } from './types.ts';
import { createHash } from 'node:crypto';
import { CANVAS_ACTION_ID_RE, validateCanvasAction } from '../../voice/src/canvas-actions.mjs';
import { CANVAS_ID_RE } from '../../voice/src/canvas.mjs';

export const CANVAS_TTL_MS = 1_800_000;
export const MAX_CANVAS_TTL_MS = 3_600_000;
export const CANVAS_EXPIRED_RETENTION_MS = 3_600_000;
export const MAX_CANVAS_PENDING = 20;
export const MAX_CANVAS_SEEN = 2000;
export const CANVAS_SEEN_STATUSES = new Set(['queued', 'delivered', 'superseded', 'expired']);
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
export const spoolKind = (item: { kind?: unknown }) => item.kind === undefined ? 'worker_report' : item.kind;

export function canvasMessageDigest(canvasId: string, message: string) {
  return createHash('sha256').update(`${canvasId}\n${message}`, 'utf8').digest('hex');
}

export class SpoolError extends Error {
  declare status: number;
  declare retryAfterSec: number | undefined;
  constructor(status: number, code: string, retryAfterSec: number | undefined = undefined) {
    super(code); this.status = status; this.retryAfterSec = retryAfterSec;
  }
}

export function validCallbackUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const match = /^http:\/\/127\.0\.0\.1:([0-9]{1,5})\/internal\/canvas\/action-status$/.exec(value);
  if (!match || Number(match[1]) < 1 || Number(match[1]) > 65535) return false;
  try { return new URL(value).hostname === '127.0.0.1'; } catch { return false; }
}

export const validCallbackPort = (port: unknown): port is number => Number.isInteger(port) && (port as number) >= 1 && (port as number) <= 65535;
export function pinnedCallbackUrl(value: unknown, port: unknown) {
  return validCallbackPort(port) && validCallbackUrl(value) && Number(new URL(value).port || 80) === port;
}

function validIds(actionId: unknown, canvasId: unknown) {
  return typeof actionId === 'string' && CANVAS_ACTION_ID_RE.test(actionId)
    && typeof canvasId === 'string' && CANVAS_ID_RE.test(canvasId);
}

export function validCanvasClaim(value: unknown) {
  const item = value as Partial<CanvasInput> | null;
  try {
    if (item?.kind !== 'canvas_action' || !validIds(item.actionId, item.canvasId)
        || item.source !== 'console-canvas' || typeof item.message !== 'string'
        || Buffer.byteLength(item.message) > 8 * 1024
        || /[\x00-\x1f\x7f\u0085\u2028\u2029\p{Cf}]/u.test(item.message)) return false;
    const match = /^\[canvas:([a-z0-9][a-z0-9_-]{0,47})\] action=send_to_orch rev=([1-9][0-9]*) actionId=(ca_[a-f0-9-]{8,64}) payload=(.+)$/u.exec(item.message);
    if (!match || match[1] !== item.canvasId || match[3] !== item.actionId) return false;
    const payload = JSON.parse(match[4]);
    validateCanvasAction({ action: 'send_to_orch', payload, htmlRevision: Number(match[2]),
      nonce: '00000000-0000-4000-8000-000000000000' });
    return JSON.stringify(payload) === match[4];
  } catch { return false; }
}

export function validateCanvasSpoolItem(value: unknown): CanvasInput {
  const body = value as CanvasInput | null;
  const allowed = ['kind', 'actionId', 'canvasId', 'source', 'target', 'dedupeKey', 'message', 'ttlMs', 'statusCallbackUrl'];
  if (!body || typeof body !== 'object' || Array.isArray(body)
      || Object.keys(body).some(key => !allowed.includes(key)) || !validCanvasClaim(body)
      || body.target !== 'orch' || body.dedupeKey !== `canvas:${body.canvasId}:send_to_orch`
      || (body.statusCallbackUrl !== undefined && !validCallbackUrl(body.statusCallbackUrl))) {
    throw new SpoolError(400, 'invalid_spool_item');
  }
  const ttlMs = body.ttlMs === undefined ? CANVAS_TTL_MS : body.ttlMs;
  if (!Number.isSafeInteger(ttlMs) || ttlMs < CANVAS_TTL_MS || ttlMs > MAX_CANVAS_TTL_MS) {
    throw new SpoolError(400, 'invalid_spool_item');
  }
  return { ...body, ttlMs };
}

export function normalizeSpoolState(value: unknown, { now = Date.now(), log = (_event: string) => {} } = {}): WatcherState {
  const saved = value as WatcherState | null;
  if (!saved || !Array.isArray(saved.spool)) throw new Error('invalid_spool_state');
  const next = structuredClone(saved) as WatcherState, canvas: CanvasSpoolItem[] = [], workers = new Set<SpoolItem>();
  const diagnostic = (event: string) => { try { log(event); } catch {} };
  for (const item of next.spool) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('invalid_spool_state');
    if (item.kind === 'canvas_action' || (typeof item.actionId === 'string' && CANVAS_ACTION_ID_RE.test((item as { actionId?: string }).actionId!))) canvas.push(item as CanvasSpoolItem);
    else if (spoolKind(item) === 'worker_report') workers.add(item);
    else throw new Error('invalid_spool_state');
  }
  let replayInvalid = next.canvasReplayStateInvalid === true;
  if (next.canvasSeenIds === undefined && canvas.length === 0 && !replayInvalid) next.canvasSeenIds = [];
  let indexValid = Array.isArray(next.canvasSeenIds) && next.canvasSeenIds.length <= MAX_CANVAS_SEEN;
  const seen = new Map<string, number>();
  const seenEntries = new Map<string, CanvasSeen>();
  if (indexValid) for (const entry of next.canvasSeenIds) {
    if (!entry || typeof entry.actionId !== 'string' || !CANVAS_ACTION_ID_RE.test(entry.actionId)
        || !Number.isSafeInteger(entry.expiresAtMs) || entry.expiresAtMs < 1 || seen.has(entry.actionId)
        || (entry.canvasId !== undefined && (typeof entry.canvasId !== 'string' || !CANVAS_ID_RE.test(entry.canvasId)))
        || (entry.status !== undefined && !CANVAS_SEEN_STATUSES.has(entry.status))
        || (entry.digest !== undefined && (typeof entry.digest !== 'string' || !SHA256_HEX_RE.test(entry.digest)))
        || (entry.updatedAtMs !== undefined && (!Number.isSafeInteger(entry.updatedAtMs) || entry.updatedAtMs < 0))) {
      indexValid = false; break;
    }
    seen.set(entry.actionId, entry.expiresAtMs);
    seenEntries.set(entry.actionId, entry);
  }
  replayInvalid ||= !indexValid;
  const ids = new Set(), keys = new Set(), retained: CanvasSpoolItem[] = [];
  let dropped = false;
  for (const item of canvas) {
    if (Number.isSafeInteger(item.expiresAtMs) && item.expiresAtMs <= now) continue;
    const { createdAtMs, expiresAtMs, leaseUntilMs, ...input } = item;
    if (typeof item.actionId === 'string' && CANVAS_ACTION_ID_RE.test(item.actionId)) {
      const seenEntry = seenEntries.get(item.actionId);
      if (!indexValid || seen.get(item.actionId) !== expiresAtMs
          || (seenEntry?.status !== undefined && seenEntry.status !== 'queued')
          || (seenEntry?.canvasId !== undefined && seenEntry.canvasId !== item.canvasId)) {
        replayInvalid = true;
      }
    }
    try {
      validateCanvasSpoolItem(input);
      if (!Number.isSafeInteger(createdAtMs) || createdAtMs < 0 || !Number.isSafeInteger(expiresAtMs)
          || expiresAtMs !== createdAtMs + input.ttlMs
          || (leaseUntilMs !== undefined && (!Number.isSafeInteger(leaseUntilMs) || leaseUntilMs < 0))
          || ids.has(item.actionId) || keys.has(item.dedupeKey) || retained.length >= MAX_CANVAS_PENDING) throw new Error();
      ids.add(item.actionId); keys.add(item.dedupeKey); retained.push(item);
    } catch { dropped = true; }
  }
  const retainedSet = new Set(retained);
  next.spool = next.spool.filter(item => workers.has(item) || retainedSet.has(item as CanvasSpoolItem))
    .map(item => workers.has(item) ? { ...item, kind: 'worker_report' } as WorkerSpoolItem : item);
  if (replayInvalid) {
    next.canvasReplayStateInvalid = true;
    diagnostic('canvas.replay_state_invalid');
  } else {
    delete next.canvasReplayStateInvalid;
    next.canvasSeenIds = next.canvasSeenIds.filter(entry => entry.expiresAtMs > now);
    if (Array.isArray(next.canvasExpiredIds)) {
      const seenExpired = new Set();
      next.canvasExpiredIds = next.canvasExpiredIds.filter(entry =>
        entry && typeof entry.actionId === 'string' && CANVAS_ACTION_ID_RE.test(entry.actionId)
        && typeof entry.canvasId === 'string' && CANVAS_ID_RE.test(entry.canvasId)
        && typeof entry.digest === 'string' && SHA256_HEX_RE.test(entry.digest)
        && Number.isSafeInteger(entry.expiredAtMs) && entry.expiredAtMs >= 0
        && Number.isSafeInteger(entry.retainUntilMs) && entry.retainUntilMs > now
        && !seenExpired.has(entry.actionId) && (seenExpired.add(entry.actionId), true)
      ).slice(-MAX_CANVAS_SEEN);
      if (next.canvasExpiredIds.length === 0) delete next.canvasExpiredIds;
    } else {
      delete next.canvasExpiredIds;
    }
  }
  if (dropped) diagnostic('canvas.spool_item_dropped');
  return next;
}

export function pruneCanvasState(draft: WatcherState, now: number): CanvasStatusEvent[] {
  const expired = draft.spool.filter((item): item is CanvasSpoolItem => spoolKind(item) === 'canvas_action' && item.expiresAtMs! <= now);
  draft.spool = draft.spool.filter(item => spoolKind(item) !== 'canvas_action' || item.expiresAtMs! > now);
  if (!draft.canvasReplayStateInvalid) {
    draft.canvasSeenIds = draft.canvasSeenIds.filter(entry => entry.expiresAtMs > now);
    const retainedExpired = Array.isArray(draft.canvasExpiredIds)
      ? draft.canvasExpiredIds.filter(entry => entry.retainUntilMs > now) : [];
    for (const item of expired) {
      const existingIdx = retainedExpired.findIndex(entry => entry.actionId === item.actionId);
      const record = {
        actionId: item.actionId,
        canvasId: item.canvasId,
        digest: canvasMessageDigest(item.canvasId, item.message),
        expiredAtMs: now,
        retainUntilMs: now + CANVAS_EXPIRED_RETENTION_MS,
      };
      if (existingIdx >= 0) retainedExpired[existingIdx] = record;
      else retainedExpired.push(record);
    }
    if (retainedExpired.length > 0) draft.canvasExpiredIds = retainedExpired.slice(-MAX_CANVAS_SEEN);
    else delete draft.canvasExpiredIds;
  }
  return expired.map(item => ({ item, status: 'expired' }));
}
