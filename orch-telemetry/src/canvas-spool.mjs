import { CANVAS_ACTION_ID_RE, validateCanvasAction } from '../../voice/src/canvas-actions.mjs';
import { CANVAS_ID_RE } from '../../voice/src/canvas.mjs';

export const CANVAS_TTL_MS = 1_800_000;
export const MAX_CANVAS_TTL_MS = 3_600_000;
export const MAX_CANVAS_PENDING = 20;
export const MAX_CANVAS_SEEN = 2000;
export const spoolKind = item => item.kind === undefined ? 'worker_report' : item.kind;

export class SpoolError extends Error {
  constructor(status, code, retryAfterSec = undefined) {
    super(code); this.status = status; this.retryAfterSec = retryAfterSec;
  }
}

export function validCallbackUrl(value) {
  if (typeof value !== 'string') return false;
  const match = /^http:\/\/127\.0\.0\.1:([0-9]{1,5})\/internal\/canvas\/action-status$/.exec(value);
  if (!match || Number(match[1]) < 1 || Number(match[1]) > 65535) return false;
  try { return new URL(value).hostname === '127.0.0.1'; } catch { return false; }
}

function validIds(actionId, canvasId) {
  return typeof actionId === 'string' && CANVAS_ACTION_ID_RE.test(actionId)
    && typeof canvasId === 'string' && CANVAS_ID_RE.test(canvasId);
}

/** Validate the entire single-line envelope before it can enter hook context. */
export function validCanvasClaim(item) {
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

export function validateCanvasSpoolItem(body) {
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

/** Normalize legacy worker state; reject corrupt canvas dedupe evidence at reload. */
export function normalizeSpoolState(saved) {
  if (!saved || !Array.isArray(saved.spool)) throw new Error('invalid_spool_state');
  const next = structuredClone(saved);
  next.spool = next.spool.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item) || !['worker_report', 'canvas_action'].includes(spoolKind(item))) throw new Error('invalid_spool_state');
    return { ...item, kind: spoolKind(item) };
  });
  const canvas = next.spool.filter(item => item.kind === 'canvas_action');
  if (next.canvasSeenIds === undefined && canvas.length === 0) next.canvasSeenIds = [];
  if (!Array.isArray(next.canvasSeenIds) || next.canvasSeenIds.length > MAX_CANVAS_SEEN
      || canvas.length > MAX_CANVAS_PENDING) throw new Error('invalid_canvas_spool_state');
  const seen = new Map();
  for (const entry of next.canvasSeenIds) {
    if (!entry || typeof entry.actionId !== 'string' || !CANVAS_ACTION_ID_RE.test(entry.actionId)
        || !Number.isSafeInteger(entry.expiresAtMs) || entry.expiresAtMs < 1 || seen.has(entry.actionId)) {
      throw new Error('invalid_canvas_spool_state');
    }
    seen.set(entry.actionId, entry.expiresAtMs);
  }
  const ids = new Set(), keys = new Set();
  for (const item of canvas) {
    const { createdAtMs, expiresAtMs, leaseUntilMs, ...input } = item;
    validateCanvasSpoolItem(input);
    if (!Number.isSafeInteger(createdAtMs) || createdAtMs < 0 || !Number.isSafeInteger(expiresAtMs)
        || expiresAtMs !== createdAtMs + input.ttlMs || seen.get(item.actionId) !== expiresAtMs
        || (leaseUntilMs !== undefined && (!Number.isSafeInteger(leaseUntilMs) || leaseUntilMs < 0))
        || ids.has(item.actionId) || keys.has(item.dedupeKey)) throw new Error('invalid_canvas_spool_state');
    ids.add(item.actionId); keys.add(item.dedupeKey);
  }
  return next;
}

/** Mutates a draft only; callers persist it before emitting callbacks. */
export function pruneCanvasState(draft, now) {
  const expired = draft.spool.filter(item => spoolKind(item) === 'canvas_action' && item.expiresAtMs <= now);
  draft.spool = draft.spool.filter(item => spoolKind(item) !== 'canvas_action' || item.expiresAtMs > now);
  draft.canvasSeenIds = draft.canvasSeenIds.filter(entry => entry.expiresAtMs > now);
  return expired.map(item => ({ item, status: 'expired' }));
}
