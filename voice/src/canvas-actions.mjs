import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { loadHookToken } from './config.mjs';
import { CanvasError, measureJsonDepth, TokenBucket, validateCanvasId } from './canvas.mjs';

export const MAX_ACTION_PAYLOAD_BYTES = 4 * 1024;
export const MAX_ACTION_DEPTH = 6;
export const ACTION_NONCE_TTL_MS = 30 * 60 * 1000;
export const MAX_ACTION_NONCES = 500;
export const CANVAS_ACTION_ID_RE = /^ca_[a-f0-9-]{8,64}$/;
const NONCE_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const GAME_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const CHESS_SQUARE_RE = /^[a-h][1-8]$/;
const CHESS_PROMOTIONS = new Set([null, 'q', 'r', 'b', 'n']);
const CHESS_MOVE_KEYS = new Set([
  'v', 'type', 'instanceId', 'eventId', 'gameId', 'ply', 'baseDataRevision', 'from', 'to', 'promotion',
]);
// Matched against NFKC-normalized text; tolerates whitespace and punctuation
// and covers [voice*, [typed, [canvas, AUTHORITATIVE*, and UNTRUSTED CANVAS DATA.
export const FORBIDDEN_MARKER = /\[\s*(?:voice|typed|canvas)[^\]]{0,40}:|authoritative[\W_]*(?:transcript|typed|message|instruction|prompt|command|request|input|user|voice|hook|data|reminder|context|payload|:)|untrusted[\W_]*canvas[\W_]*data/iu;
const FORBIDDEN_CHARACTER = /[\x00-\x1f\x7f\u0085\u2028\u2029\u2800\p{Cf}\p{Default_Ignorable_Code_Point}]/u;
const TERMINAL_STATUSES = new Set(['delivered', 'superseded', 'expired']);

/** @param {string} value */
export function containsForbiddenMarker(value) {
  return FORBIDDEN_MARKER.test(value.normalize('NFKC'));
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

function isTypedInteractionShape(payload) {
  return Boolean(payload && typeof payload === 'object' && !Array.isArray(payload)
    && (Object.hasOwn(payload, 'v') || Object.hasOwn(payload, 'eventId') || typeof payload.type === 'string'));
}

export function validateTypedInteractionPayload(payload, canvas) {
  const allowedTypes = canvas?.interactions?.allowedTypes;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new CanvasError(400, 'Invalid typed canvas interaction');
  }
  const keys = Object.keys(payload);
  if (keys.length !== CHESS_MOVE_KEYS.size || keys.some(key => !CHESS_MOVE_KEYS.has(key))) {
    throw new CanvasError(400, 'Invalid typed canvas interaction fields');
  }
  if (payload.v !== 1 || typeof payload.type !== 'string' || !Array.isArray(allowedTypes) || !allowedTypes.includes(payload.type)) {
    throw new CanvasError(400, 'Unsupported canvas interaction type');
  }
  if (typeof payload.instanceId !== 'string' || !UUID_V4_RE.test(payload.instanceId)) {
    throw new CanvasError(400, 'Invalid canvas interaction instanceId');
  }
  if (canvas.instanceId && payload.instanceId.toLowerCase() !== canvas.instanceId.toLowerCase()) {
    throw new CanvasError(409, 'Stale canvas instance', { reason: 'stale_instance' });
  }
  if (typeof payload.eventId !== 'string' || !UUID_V4_RE.test(payload.eventId)) {
    throw new CanvasError(400, 'Invalid canvas interaction eventId');
  }
  if (typeof payload.gameId !== 'string' || !GAME_ID_RE.test(payload.gameId)) {
    throw new CanvasError(400, 'Invalid canvas interaction gameId');
  }
  if (!Number.isSafeInteger(payload.ply) || payload.ply < 0) {
    throw new CanvasError(400, 'Invalid canvas interaction ply');
  }
  if (!Number.isSafeInteger(payload.baseDataRevision) || payload.baseDataRevision < 0) {
    throw new CanvasError(400, 'Invalid canvas interaction baseDataRevision');
  }
  if (typeof payload.from !== 'string' || !CHESS_SQUARE_RE.test(payload.from)
      || typeof payload.to !== 'string' || !CHESS_SQUARE_RE.test(payload.to)
      || payload.from === payload.to) {
    throw new CanvasError(400, 'Invalid chess move squares');
  }
  if (!CHESS_PROMOTIONS.has(payload.promotion)) {
    throw new CanvasError(400, 'Invalid chess promotion');
  }
  if (Number.isSafeInteger(canvas.dataRevision) && payload.baseDataRevision !== canvas.dataRevision) {
    throw new CanvasError(409, 'Stale canvas data revision', { reason: 'stale_data_revision' });
  }
  const data = canvas.data && typeof canvas.data === 'object' && !Array.isArray(canvas.data) ? canvas.data : null;
  if (data) {
    if (typeof data.gameId === 'string' && payload.gameId !== data.gameId) {
      throw new CanvasError(409, 'Stale chess game', { reason: 'stale_game' });
    }
    if (Number.isSafeInteger(data.ply) && payload.ply !== data.ply) {
      throw new CanvasError(409, 'Stale chess ply', { reason: 'stale_ply' });
    }
    if (typeof data.turn === 'string' && typeof data.playerSide === 'string' && data.turn !== data.playerSide) {
      throw new CanvasError(409, 'Not player turn', { reason: 'not_your_turn' });
    }
  }
  return {
    v: 1,
    type: payload.type,
    instanceId: payload.instanceId.toLowerCase(),
    eventId: payload.eventId.toLowerCase(),
    gameId: payload.gameId,
    ply: payload.ply,
    baseDataRevision: payload.baseDataRevision,
    from: payload.from,
    to: payload.to,
    promotion: payload.promotion,
  };
}

function validLoopbackPort(port) {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

/**
 * Enqueue adapter to the existing orch-telemetry watcher spool (`/internal/spool-enqueue`).
 * Never writes to VoiceInbox or typed-messages; uses the watcher's private hook token and pinned loopback URLs.
 */
export function createWatcherSpoolAdapter({
  watcherPort = 4792,
  watcherStateDir,
  callbackPort = null,
  getCallbackPort = null,
  loadToken = loadHookToken,
  fetchImpl = fetch,
  timeoutMs = 5000,
}) {
  if (!validLoopbackPort(watcherPort)) throw new Error('Invalid watcher spool port');
  if (typeof watcherStateDir !== 'string' || !watcherStateDir) throw new Error('Watcher state directory required');
  const tokenPath = path.join(watcherStateDir, 'hook-token');

  return async function enqueueToWatcherSpool({ actionId, canvasId, htmlRevision, payload }) {
    let token;
    try { token = loadToken(tokenPath); } catch { return { ok: false, status: 503 }; }
    const resolvedCallbackPort = typeof getCallbackPort === 'function' ? getCallbackPort() : callbackPort;
    const statusCallbackUrl = validLoopbackPort(resolvedCallbackPort)
      ? `http://127.0.0.1:${resolvedCallbackPort}/internal/canvas/action-status`
      : undefined;
    const message = `[canvas:${canvasId}] action=send_to_orch rev=${htmlRevision} actionId=${actionId} payload=${JSON.stringify(payload)}`;
    const body = {
      kind: 'canvas_action',
      actionId,
      canvasId,
      source: 'console-canvas',
      target: 'orch',
      dedupeKey: `canvas:${canvasId}:send_to_orch`,
      message,
      ...(statusCallbackUrl ? { statusCallbackUrl } : {}),
    };
    const response = await fetchImpl(`http://127.0.0.1:${watcherPort}/internal/spool-enqueue`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(timeoutMs),
    });
    let parsed = null;
    try { parsed = await response.json(); } catch {}
    if (response.ok && parsed?.ok === true) return { ok: true };
    const retryAfter = Number(response.headers?.get?.('retry-after')) || parsed?.retryAfterSec;
    return {
      ok: false,
      status: response.status || 503,
      ...(Number.isSafeInteger(retryAfter) && retryAfter > 0 ? { retryAfterSec: retryAfter } : {}),
    };
  };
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
  const pendingGames = new Map();

  function clearPendingForCanvas(canvasId) {
    const prefix = `${canvasId}:`;
    for (const key of [...pendingGames.keys()]) {
      if (key.startsWith(prefix)) pendingGames.delete(key);
    }
  }

  function releasePendingByAction(actionId) {
    for (const [key, entry] of [...pendingGames.entries()]) {
      if (entry.actionId === actionId) pendingGames.delete(key);
    }
  }

  const unsubscribeStore = typeof store?.subscribe === 'function' ? store.subscribe(({ event, data }) => {
    if (event === 'close' && data?.id) {
      clearPendingForCanvas(data.id);
      return;
    }
    if (event === 'render') {
      if (data?.canvas?.id) clearPendingForCanvas(data.canvas.id);
      if (data?.evicted) clearPendingForCanvas(data.evicted);
      return;
    }
    if (event === 'set-data' && data?.id) {
      const payload = data.data && typeof data.data === 'object' && !Array.isArray(data.data) ? data.data : null;
      const prefix = `${data.id}:${data.instanceId ?? ''}:`;
      for (const [key, entry] of [...pendingGames.entries()]) {
        if (!key.startsWith(prefix)) continue;
        if (!payload) continue;
        const resolved = payload.lastEventId === entry.eventId
          || payload.appliedActionId === entry.actionId
          || payload.rejectedEventId === entry.eventId
          || (typeof payload.gameId === 'string' && payload.gameId !== entry.gameId)
          || (Number.isSafeInteger(payload.ply) && payload.ply > entry.ply);
        if (resolved) pendingGames.delete(key);
      }
    }
  }) : () => {};

  function prune() {
    const ts = now();
    for (const [key, record] of nonces) {
      if (record.expiresAtMs <= ts) {
        nonces.delete(key);
        actions.delete(record.actionId);
      }
    }
    for (const [key, entry] of pendingGames) {
      if (entry.expiresAtMs <= ts) pendingGames.delete(key);
    }
  }

  async function submit(canvasId, body) {
    validateCanvasId(canvasId);
    const input = validateCanvasAction(body);
    const canvas = store.get(canvasId);
    if (!canvas) throw new CanvasError(404, 'Canvas not found');
    if (canvas.htmlRevision !== input.htmlRevision) throw new CanvasError(409, 'Stale canvas revision');

    let payload = input.payload;
    let pendingGameKey = null;
    let typedEvent = null;
    if (canvas.interactions?.enabled) {
      typedEvent = validateTypedInteractionPayload(input.payload, canvas);
      payload = typedEvent;
      if (canvas.interactions.mode === 'single_pending') {
        pendingGameKey = `${canvasId}:${typedEvent.instanceId}:${typedEvent.gameId}`;
      }
    } else if (isTypedInteractionShape(input.payload)) {
      throw new CanvasError(403, 'Canvas interactions are not enabled for this canvas', { reason: 'interactions_disabled' });
    }

    prune();
    const key = `${canvasId}:${input.nonce}`;
    if (nonces.has(key)) throw new CanvasError(409, 'Duplicate action');
    if (pendingGameKey && pendingGames.has(pendingGameKey)) {
      throw new CanvasError(409, 'Move already pending', { reason: 'move_pending' });
    }
    if (nonces.size >= MAX_ACTION_NONCES) {
      const earliest = Math.min(...[...nonces.values()].map(record => record.expiresAtMs));
      throw new CanvasError(429, 'Canvas action nonce capacity reached', {
        retryAfterSec: Math.max(1, Math.ceil((earliest - now()) / 1000)),
      });
    }
    const limit = rateLimiter.consume();
    if (!limit.ok) throw new CanvasError(429, 'Canvas action rate limit exceeded', { retryAfterSec: limit.retryAfterSec });
    const actionId = `ca_${randomUUID()}`;
    const expiresAtMs = now() + ACTION_NONCE_TTL_MS;
    const record = {
      actionId,
      canvasId,
      eventId: typedEvent?.eventId ?? null,
      expiresAtMs,
      accepted: false,
      terminal: null,
    };
    // Reserve before awaiting the sink so concurrent duplicate clicks cannot enqueue twice.
    nonces.set(key, record);
    actions.set(actionId, record);
    if (pendingGameKey && typedEvent) {
      pendingGames.set(pendingGameKey, {
        actionId,
        eventId: typedEvent.eventId,
        gameId: typedEvent.gameId,
        ply: typedEvent.ply,
        expiresAtMs,
      });
    }
    try {
      if (!sink) throw sinkFailure(503);
      let result;
      try { result = await sink({ actionId, canvasId, ...input, payload }); }
      catch (error) {
        throw sinkFailure(Number(error?.status) || 503, error?.retryAfterSec);
      }
      if (result?.ok !== true) throw sinkFailure(Number(result?.status) || 0, result?.retryAfterSec);
    } catch (error) {
      nonces.delete(key);
      actions.delete(actionId);
      if (pendingGameKey && pendingGames.get(pendingGameKey)?.actionId === actionId) {
        pendingGames.delete(pendingGameKey);
      }
      throw error;
    }
    record.accepted = true;
    const queuedEvent = {
      actionId,
      canvasId,
      status: 'queued',
      ...(record.eventId ? { eventId: record.eventId } : {}),
    };
    emit(queuedEvent);
    // A hook can confirm while the enqueue HTTP response is still in flight.
    if (record.terminal) emit(record.terminal);
    return queuedEvent;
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
    const update = {
      actionId: body.actionId,
      canvasId: body.canvasId,
      status: body.status,
      ...(record.eventId ? { eventId: record.eventId } : {}),
      ...(body.reason === undefined ? {} : { reason: body.reason }),
    };
    record.terminal = update;
    // Keep pending move lock through hook delivery; release only on terminal superseded/expired or canonical set-data.
    if (body.status === 'superseded' || body.status === 'expired') {
      releasePendingByAction(body.actionId);
    }
    if (record.accepted) emit(update);
    return update;
  }

  function dispose() {
    unsubscribeStore();
    nonces.clear();
    actions.clear();
    pendingGames.clear();
  }

  return Object.freeze({ submit, updateStatus, dispose });
}
