import { randomUUID } from 'node:crypto';
import { skeleton } from 'unicode-spoof-checker';
import { CanvasError, measureJsonDepth, TokenBucket, validateCanvasId } from './canvas.mjs';

export const MAX_ACTION_PAYLOAD_BYTES = 4 * 1024;
export const MAX_ACTION_DEPTH = 6;
export const ACTION_NONCE_TTL_MS = 30 * 60 * 1000;
export const MAX_ACTION_NONCES = 500;
export const CANVAS_ACTION_ID_RE = /^ca_[a-f0-9-]{8,64}$/;
const NONCE_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
// Matched against UTS #39 confusable-skeletonized, lowercased text (where I/l/1 -> i
// and m -> rn via double skeleton pass). Tolerates whitespace and punctuation and
// covers [voice*, [typed, [canvas, AUTHORITATIVE*, and UNTRUSTED CANVAS DATA.
export const FORBIDDEN_MARKER = /\[\s*(?:voice|typed|canvas)[^\]]{0,40}:|authoritative[\W_]*(?:transcript|typed|rnessage|instruction|prompt|command|request|input|user|voice|hook|data|reminder|context|payload|:)|untrusted[\W_]*canvas[\W_]*data/u;
const FORBIDDEN_CHARACTER = /[\x00-\x1f\x7f\u0085\u2028\u2029\u2800\p{Cf}\p{Default_Ignorable_Code_Point}]/u;
const TERMINAL_STATUSES = new Set(['delivered', 'superseded', 'expired']);

/** @param {string} value */
function foldSkeleton(value) {
  return skeleton(skeleton(value).toLowerCase()).toLowerCase().replace(/l/g, 'i');
}

/** @param {string} value */
export function containsForbiddenMarker(value) {
  const nfkc = value.normalize('NFKC');
  return FORBIDDEN_MARKER.test(foldSkeleton(nfkc)) || FORBIDDEN_MARKER.test(foldSkeleton(nfkc.toUpperCase()));
}

function checkText(value) {
  const normalized = value.normalize('NFKC');
  if (FORBIDDEN_CHARACTER.test(value) || FORBIDDEN_CHARACTER.test(normalized) || containsForbiddenMarker(normalized)) {
    throw new CanvasError(400, 'Canvas action contains forbidden text');
  }
}

function checkStrings(value) {
  if (typeof value === 'string') checkText(value);
  else if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      checkText(key);
      checkStrings(child);
    }
  }
}

export function validateCanvasAction(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)
      || Object.keys(body).some(key => !['action', 'payload', 'htmlRevision', 'nonce'].includes(key))) {
    throw new CanvasError(400, 'Invalid canvas action');
  }
  if (body.action !== 'send_to_orch') throw new CanvasError(400, 'Unknown canvas action');
  if (!Number.isSafeInteger(body.htmlRevision) || body.htmlRevision < 1) {
    throw new CanvasError(400, 'Invalid canvas revision');
  }
  if (typeof body.nonce !== 'string' || !NONCE_RE.test(body.nonce)) {
    throw new CanvasError(400, 'Invalid canvas action nonce');
  }
  measureJsonDepth(body.payload, 0, MAX_ACTION_DEPTH);
  const json = JSON.stringify(body.payload);
  if (Buffer.byteLength(json, 'utf8') > MAX_ACTION_PAYLOAD_BYTES) {
    throw new CanvasError(413, 'Canvas action payload exceeds 4 KiB limit');
  }
  const payload = JSON.parse(json);
  checkStrings(payload);
  return { action: body.action, payload, htmlRevision: body.htmlRevision, nonce: body.nonce.toLowerCase() };
}

function sinkFailure(status, retryAfterSec) {
  const mapped = status === 429 ? 429 : status >= 500 ? 503 : 502;
  const reason = mapped === 429 ? 'spool_full' : mapped === 503 ? 'spool_unavailable' : 'spool_rejected';
  return new CanvasError(mapped, mapped === 429 ? 'Canvas action spool full'
    : mapped === 503 ? 'Canvas action spool unavailable' : 'Canvas action spool rejected enqueue', {
    reason,
    ...(mapped === 429 ? { retryAfterSec: Number.isSafeInteger(retryAfterSec) && retryAfterSec > 0
      ? Math.min(retryAfterSec, 3600) : 1 } : {}),
  });
}

/** The only delivery dependency is an injectable enqueue function. No inbox access. */
export function createCanvasActions({ store, sink, emit, now = Date.now }) {
  const rateLimiter = new TokenBucket({ burst: 5, opsPerWindow: 5, windowMs: 10_000, now });
  const nonces = new Map();
  const actions = new Map();

  function prune() {
    for (const [key, record] of nonces) {
      if (record.expiresAtMs <= now()) {
        nonces.delete(key);
        actions.delete(record.actionId);
      }
    }
  }

  async function submit(canvasId, body) {
    validateCanvasId(canvasId);
    const input = validateCanvasAction(body);
    const canvas = store.get(canvasId);
    if (!canvas) throw new CanvasError(404, 'Canvas not found');
    if (canvas.htmlRevision !== input.htmlRevision) throw new CanvasError(409, 'Stale canvas revision');
    prune();
    const key = `${canvasId}:${input.nonce}`;
    if (nonces.has(key)) throw new CanvasError(409, 'Duplicate action');
    if (nonces.size >= MAX_ACTION_NONCES) {
      const earliest = Math.min(...[...nonces.values()].map(record => record.expiresAtMs));
      throw new CanvasError(429, 'Canvas action nonce capacity reached', {
        retryAfterSec: Math.max(1, Math.ceil((earliest - now()) / 1000)),
      });
    }
    const limit = rateLimiter.consume();
    if (!limit.ok) throw new CanvasError(429, 'Canvas action rate limit exceeded', { retryAfterSec: limit.retryAfterSec });
    const actionId = `ca_${randomUUID()}`;
    const record = { actionId, canvasId, expiresAtMs: now() + ACTION_NONCE_TTL_MS, accepted: false, terminal: null };
    // Reserve before awaiting the sink so concurrent duplicate clicks cannot enqueue twice.
    nonces.set(key, record);
    actions.set(actionId, record);
    try {
      if (!sink) throw sinkFailure(503);
      let result;
      try { result = await sink({ actionId, canvasId, ...input }); }
      catch (error) {
        throw sinkFailure(Number(error?.status) || 503, error?.retryAfterSec);
      }
      if (result?.ok !== true) throw sinkFailure(Number(result?.status) || 0, result?.retryAfterSec);
    } catch (error) {
      nonces.delete(key);
      actions.delete(actionId);
      throw error;
    }
    record.accepted = true;
    emit({ actionId, canvasId, status: 'queued' });
    // A hook can confirm while the enqueue HTTP response is still in flight.
    if (record.terminal) emit(record.terminal);
    return { actionId, canvasId, status: 'queued' };
  }

  function updateStatus(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)
        || typeof body.actionId !== 'string' || !CANVAS_ACTION_ID_RE.test(body.actionId)
        || !TERMINAL_STATUSES.has(body.status)) throw new CanvasError(400, 'Invalid canvas action status');
    validateCanvasId(body.canvasId);
    if (body.reason !== undefined) {
      if (typeof body.reason !== 'string' || body.reason.length > 160) throw new CanvasError(400, 'Invalid canvas action status reason');
      checkText(body.reason);
    }
    prune();
    const record = actions.get(body.actionId);
    if (!record || record.canvasId !== body.canvasId) throw new CanvasError(404, 'Canvas action not found');
    if (record.terminal) {
      if (record.terminal.status !== body.status) throw new CanvasError(409, 'Canvas action status already final');
      return { actionId: body.actionId, canvasId: body.canvasId, status: body.status };
    }
    const update = { actionId: body.actionId, canvasId: body.canvasId, status: body.status,
      ...(body.reason === undefined ? {} : { reason: body.reason }) };
    record.terminal = update;
    if (record.accepted) emit(update);
    return update;
  }

  return Object.freeze({ submit, updateStatus });
}
