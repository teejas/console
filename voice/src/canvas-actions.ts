import type { ServerResponse } from 'node:http';
import type { CanvasStore } from './canvas.ts';
import type { TimerHandle } from './blocked-alerts.ts';

interface ActionInput { action: string; payload: unknown; htmlRevision: number; nonce: string }
export interface TypedInteraction {
  v: number;
  type: string;
  instanceId: string;
  eventId: string;
  gameId: string;
  ply: number;
  baseDataRevision: number;
  from: string;
  to: string;
  promotion: string | null;
}
type ActionCanvas = Pick<NonNullable<ReturnType<CanvasStore['get']>>, 'htmlRevision' | 'instanceId' | 'dataRevision' | 'data' | 'interactions'>;
interface ActionEvent {
  actionId: string;
  canvasId: string;
  instanceId?: string;
  eventId?: string;
  status: string;
  [key: string]: unknown;
  reason?: string;
  httpStatus?: number;
}
interface Receipt {
  actionId: string;
  nonce: string;
  canvasId: string;
  instanceId: string;
  htmlRevision: number;
  eventId: string;
  gameId: string;
  ply: number;
  baseDataRevision: number;
  payload: TypedInteraction | null;
  payloadDigest: string;
  messageDigest: string;
  phase: string;
  uncertainReason: string | null;
  pendingLock: boolean;
  accepted: boolean;
  terminal: ActionEvent | null;
  createdAtMs: number;
  updatedAtMs: number;
  expiresAtMs: number;
}
interface LegacyRecord {
  actionId: string;
  canvasId: string;
  eventId: null;
  expiresAtMs: number;
  accepted: boolean;
  pendingLock: boolean;
  terminal: ActionEvent | null;
  instanceId?: never;
  phase?: never;
  uncertainReason?: never;
  updatedAtMs?: never;
}
export interface SpoolResult {
  ok?: boolean;
  status?: number | string;
  error?: string;
  retryAfterSec?: number;
  found?: boolean | null;
  canvasId?: string;
  digest?: string;
  leased?: boolean;
  leaseUntilMs?: number;
}
export type CanvasActionSink = ((input: { actionId: string; canvasId: string; htmlRevision: number; payload: unknown; action?: string; nonce?: string }) => Promise<SpoolResult>) & {
  lookupStatus?: (actionId: string) => Promise<SpoolResult>;
};
interface ReconcileResult {
  ok: boolean;
  status: string;
  reason?: string | null;
  found?: boolean | null;
  leased?: boolean;
  leaseUntilMs?: number;
}
interface ReconcileOptions { allowResubmit?: boolean; payload?: TypedInteraction | null }
export interface CanvasActionsOptions {
  store: CanvasStore;
  sink?: CanvasActionSink;
  lookupStatus?: CanvasActionSink['lookupStatus'];
  stateDir?: string;
  emit: (event: ActionEvent) => void;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => TimerHandle;
  clearTimer?: (timer: TimerHandle) => void;
  waitCooldownMs?: number;
  reconcilePollMs?: number;
  uncertainRetryMs?: number;
  maxReconcileFailures?: number;
}
interface WaitInput {
  id: unknown;
  timeoutSec?: number;
  timeoutMs?: number;
  instanceId?: string;
  gameId?: string;
  sessionId?: string;
  afterActionId?: string;
}
export interface CanvasWaitResult {
  ready: boolean;
  status: string;
  canvasId: string;
  instanceId?: string;
  actionId?: string;
  eventId?: string;
  dataRevision?: number;
  reason?: string | null;
  pendingActionId?: string;
  pendingEventId?: string;
  pendingStatus?: string;
}
interface WatcherSpoolOptions {
  watcherPort?: number;
  watcherStateDir: string;
  callbackPort?: number | null;
  getCallbackPort?: (() => number | null) | null;
  loadToken?: typeof loadHookToken;
  fetchImpl?: (url: string, init: RequestInit & { cache?: string }) => Promise<Response>;
  timeoutMs?: number;
}

import { createHash, randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import path from 'node:path';
import { loadHookToken, loadPrivateFile } from './config.ts';
import { ensureStateDirectory, writePrivateJson } from './private-state.ts';
import { CanvasError, measureJsonDepth, TokenBucket, validateCanvasId } from './canvas.ts';

export const MAX_ACTION_PAYLOAD_BYTES = 4 * 1024;
export const MAX_ACTION_DEPTH = 6;
export const ACTION_NONCE_TTL_MS = 30 * 60 * 1000;
export const MAX_ACTION_NONCES = 500;
export const MAX_WAIT_TIMEOUT_MS = 25_000;
export const DEFAULT_WAIT_COOLDOWN_MS = 250;
export const CANVAS_ACTION_ID_RE = /^ca_[a-f0-9-]{8,64}$/;
const NONCE_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const GAME_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const SESSION_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const CHESS_SQUARE_RE = /^[a-h][1-8]$/;
const CHESS_PROMOTIONS = new Set([null, 'q', 'r', 'b', 'n']);
const CHESS_MOVE_KEYS = new Set([
  'v', 'type', 'instanceId', 'eventId', 'gameId', 'ply', 'baseDataRevision', 'from', 'to', 'promotion',
]);
const WAIT_KEYS = new Set(['id', 'timeoutSec', 'timeoutMs', 'instanceId', 'gameId', 'sessionId', 'afterActionId']);
const RECEIPT_PHASES = new Set([
  'submitting', 'queued', 'delivered', 'uncertain', 'applied', 'rejected', 'expired', 'superseded', 'canceled',
]);
export const FORBIDDEN_MARKER = /\[\s*(?:voice|typed|canvas)[^\]]{0,40}:|authoritative[\W_]*(?:transcript|typed|message|instruction|prompt|command|request|input|user|voice|hook|data|reminder|context|payload|:)|untrusted[\W_]*canvas[\W_]*data/iu;
const FORBIDDEN_CHARACTER = /[\x00-\x1f\x7f\u0085\u2028\u2029\u2800\p{Cf}\p{Default_Ignorable_Code_Point}]/u;
const TERMINAL_STATUSES = new Set(['delivered', 'superseded', 'expired']);
const CANONICAL_FINAL_PHASES = new Set(['applied', 'rejected', 'canceled']);

function sha256Hex(text: string) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function buildCanvasSpoolMessage({ canvasId, htmlRevision, actionId, payload }: { canvasId: string; htmlRevision: number; actionId: string; payload: unknown }) {
  return `[canvas:${canvasId}] action=send_to_orch rev=${htmlRevision} actionId=${actionId} payload=${JSON.stringify(payload)}`;
}

export function computeCanvasMessageDigest(canvasId: string, message: string) {
  return sha256Hex(`${canvasId}\n${message}`);
}

export function computePayloadDigest(payload: unknown) {
  return sha256Hex(JSON.stringify(payload));
}

export function canvasActionsStatePath(stateDir: string) {
  return path.join(stateDir, 'canvas-actions.json');
}

export function containsForbiddenMarker(value: string) {
  return FORBIDDEN_MARKER.test(value.normalize('NFKC'));
}

function checkText(value: string) {
  const normalized = value.normalize('NFKC');
  if (FORBIDDEN_CHARACTER.test(value) || FORBIDDEN_CHARACTER.test(normalized) || containsForbiddenMarker(normalized)) {
    throw new CanvasError(400, 'Canvas action contains forbidden text');
  }
}

function checkStrings(value: unknown) {
  if (typeof value === 'string') checkText(value);
  else if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      checkText(key);
      checkStrings(child);
    }
  }
}

export function validateCanvasAction(raw: unknown) {
  const body = raw as ActionInput;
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

function isTypedInteractionShape(raw: unknown) {
  const payload = raw as Partial<TypedInteraction> | null;
  return Boolean(payload && typeof payload === 'object' && !Array.isArray(payload)
    && (Object.hasOwn(payload, 'v') || Object.hasOwn(payload, 'eventId') || typeof payload.type === 'string'));
}

export function validateTypedInteractionPayload(raw: unknown, canvas: ActionCanvas, { checkGameState = true } = {}): TypedInteraction {
  const payload = raw as TypedInteraction;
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
  if (checkGameState) {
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

function validLoopbackPort(port: number | null | undefined) {
  return Number.isInteger(port) && port! >= 1 && port! <= 65535;
}

export function createWatcherSpoolAdapter({
  watcherPort = 4792,
  watcherStateDir,
  callbackPort = null,
  getCallbackPort = null,
  loadToken = loadHookToken,
  fetchImpl = fetch,
  timeoutMs = 5000,
}: WatcherSpoolOptions) {
  if (!validLoopbackPort(watcherPort)) throw new Error('Invalid watcher spool port');
  if (typeof watcherStateDir !== 'string' || !watcherStateDir) throw new Error('Watcher state directory required');
  const tokenPath = path.join(watcherStateDir, 'hook-token');

  async function enqueueToWatcherSpool({ actionId, canvasId, htmlRevision, payload }: Parameters<CanvasActionSink>[0]): Promise<SpoolResult> {
    let token;
    try { token = loadToken(tokenPath); } catch { return { ok: false, status: 503 }; }
    const resolvedCallbackPort = typeof getCallbackPort === 'function' ? getCallbackPort() : callbackPort;
    const statusCallbackUrl = validLoopbackPort(resolvedCallbackPort)
      ? `http://127.0.0.1:${resolvedCallbackPort}/internal/canvas/action-status`
      : undefined;
    const message = buildCanvasSpoolMessage({ canvasId, htmlRevision, actionId, payload });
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
    let parsed: SpoolResult | null = null;
    try { parsed = await response.json() as SpoolResult; } catch {}
    if (response.ok && parsed?.ok === true) return { ok: true };
    const retryAfter = Number(response.headers?.get?.('retry-after')) || parsed?.retryAfterSec;
    return {
      ok: false,
      status: response.status || 503,
      ...(typeof parsed?.error === 'string' ? { error: parsed.error } : {}),
      ...(Number.isSafeInteger(retryAfter) && retryAfter! > 0 ? { retryAfterSec: retryAfter } : {}),
    };
  }

  enqueueToWatcherSpool.lookupStatus = async function lookupCanvasActionStatus(actionId: string): Promise<SpoolResult> {
    if (typeof actionId !== 'string' || !CANVAS_ACTION_ID_RE.test(actionId)) {
      return { ok: false, status: 400 };
    }
    let token;
    try { token = loadToken(tokenPath); } catch { return { ok: false, status: 503 }; }
    try {
      const response = await fetchImpl(`http://127.0.0.1:${watcherPort}/internal/canvas-action/${encodeURIComponent(actionId)}`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.timeout(timeoutMs),
      });
      let parsed: SpoolResult | null = null;
      try { parsed = await response.json() as SpoolResult; } catch {}
      if (response.ok && parsed?.ok === true) return parsed;
      return { ok: false, status: response.status || 503 };
    } catch {
      return { ok: false, status: 503 };
    }
  };

  return enqueueToWatcherSpool;
}

function sinkFailure(status: number, retryAfterSec?: number) {
  const mapped = status === 429 ? 429 : status >= 500 ? 503 : 502;
  const reason = mapped === 429 ? 'spool_full' : mapped === 503 ? 'spool_unavailable' : 'spool_rejected';
  return new CanvasError(mapped, mapped === 429 ? 'Canvas action spool full'
    : mapped === 503 ? 'Canvas action spool unavailable' : 'Canvas action spool rejected enqueue', {
    reason,
    ...(mapped === 429 ? { retryAfterSec: Number.isSafeInteger(retryAfterSec) && retryAfterSec! > 0
      ? Math.min(retryAfterSec!, 3600) : 1 } : {}),
  });
}

function isDefiniteResubmitRejection(result: SpoolResult | null | undefined) {
  if (!result || typeof result !== 'object') return false;
  const status = Number(result.status);
  return Number.isInteger(status) && status >= 400 && status < 500 && status !== 409 && status !== 429;
}

function isDefinitePreEnqueueRejection(result: SpoolResult | null | undefined) {
  if (!result || typeof result !== 'object') return false;
  const status = Number(result.status);
  if (status === 400 || status === 401 || status === 403 || status === 429) return true;
  if (status === 409 && result.error === 'item_leased') return true;
  return false;
}

function validateLoadedReceipt(input: unknown): Receipt | null {
  const raw = input as Receipt;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (typeof raw.actionId !== 'string' || !CANVAS_ACTION_ID_RE.test(raw.actionId)) return null;
  if (typeof raw.nonce !== 'string' || !NONCE_RE.test(raw.nonce)) return null;
  if (typeof raw.canvasId !== 'string') return null;
  try { validateCanvasId(raw.canvasId); } catch { return null; }
  if (typeof raw.instanceId !== 'string' || !UUID_V4_RE.test(raw.instanceId)) return null;
  if (!Number.isSafeInteger(raw.htmlRevision) || raw.htmlRevision < 1) return null;
  if (typeof raw.eventId !== 'string' || !UUID_V4_RE.test(raw.eventId)) return null;
  if (typeof raw.gameId !== 'string' || !GAME_ID_RE.test(raw.gameId)) return null;
  if (!Number.isSafeInteger(raw.ply) || raw.ply < 0) return null;
  if (!Number.isSafeInteger(raw.baseDataRevision) || raw.baseDataRevision < 0) return null;
  if (typeof raw.payloadDigest !== 'string' || !SHA256_HEX_RE.test(raw.payloadDigest)) return null;
  if (typeof raw.messageDigest !== 'string' || !SHA256_HEX_RE.test(raw.messageDigest)) return null;
  if (typeof raw.phase !== 'string' || !RECEIPT_PHASES.has(raw.phase)) return null;
  if (typeof raw.pendingLock !== 'boolean') return null;
  if (!Number.isSafeInteger(raw.createdAtMs) || raw.createdAtMs < 0) return null;
  if (!Number.isSafeInteger(raw.updatedAtMs) || raw.updatedAtMs < 0) return null;
  if (!Number.isSafeInteger(raw.expiresAtMs) || raw.expiresAtMs < 1) return null;
  const uncertainReason = typeof raw.uncertainReason === 'string' && raw.uncertainReason.length <= 64
    ? raw.uncertainReason : null;
  let payload = null;
  if (raw.payload !== undefined && raw.payload !== null) {
    if (typeof raw.payload !== 'object' || Array.isArray(raw.payload)) return null;
    try {
      const json = JSON.stringify(raw.payload);
      if (Buffer.byteLength(json, 'utf8') > MAX_ACTION_PAYLOAD_BYTES) return null;
      if (sha256Hex(json) !== raw.payloadDigest) return null;
      payload = JSON.parse(json);
    } catch { return null; }
  }
  return {
    actionId: raw.actionId,
    nonce: raw.nonce.toLowerCase(),
    canvasId: raw.canvasId,
    instanceId: raw.instanceId.toLowerCase(),
    htmlRevision: raw.htmlRevision,
    eventId: raw.eventId.toLowerCase(),
    gameId: raw.gameId,
    ply: raw.ply,
    baseDataRevision: raw.baseDataRevision,
    payload,
    payloadDigest: raw.payloadDigest,
    messageDigest: raw.messageDigest,
    phase: raw.phase,
    uncertainReason,
    pendingLock: raw.pendingLock,
    accepted: raw.accepted === true || ['queued', 'delivered', 'applied', 'rejected', 'expired', 'superseded', 'canceled'].includes(raw.phase),
    terminal: TERMINAL_STATUSES.has(raw.phase)
      ? { actionId: raw.actionId, canvasId: raw.canvasId, instanceId: raw.instanceId.toLowerCase(), eventId: raw.eventId.toLowerCase(), status: raw.phase }
      : null,
    createdAtMs: raw.createdAtMs,
    updatedAtMs: raw.updatedAtMs,
    expiresAtMs: raw.expiresAtMs,
  };
}

function serializeReceipt(receipt: Receipt) {
  return {
    actionId: receipt.actionId,
    nonce: receipt.nonce,
    canvasId: receipt.canvasId,
    instanceId: receipt.instanceId,
    htmlRevision: receipt.htmlRevision,
    eventId: receipt.eventId,
    gameId: receipt.gameId,
    ply: receipt.ply,
    baseDataRevision: receipt.baseDataRevision,
    ...(receipt.payload ? { payload: receipt.payload } : {}),
    payloadDigest: receipt.payloadDigest,
    messageDigest: receipt.messageDigest,
    phase: receipt.phase,
    uncertainReason: receipt.uncertainReason ?? null,
    pendingLock: Boolean(receipt.pendingLock),
    accepted: Boolean(receipt.accepted),
    createdAtMs: receipt.createdAtMs,
    updatedAtMs: receipt.updatedAtMs,
    expiresAtMs: receipt.expiresAtMs,
  };
}

function applyCanvasDataResolution(receipt: Receipt, raw: unknown, ts: number) {
  const data = raw as Record<string, unknown> | null;
  if (!receipt || !data || typeof data !== 'object' || Array.isArray(data)) return false;
  if (receipt.phase === 'applied' || receipt.phase === 'rejected' || receipt.phase === 'canceled') return false;
  let nextPhase = null;
  if (data.rejectedEventId === receipt.eventId) {
    nextPhase = 'rejected';
  } else if (data.lastEventId === receipt.eventId || data.appliedActionId === receipt.actionId) {
    nextPhase = 'applied';
  } else if (data.canceledActionId === receipt.actionId || data.canceledEventId === receipt.eventId) {
    nextPhase = 'canceled';
  } else if (typeof data.gameId === 'string' && data.gameId !== receipt.gameId) {
    nextPhase = 'canceled';
  }
  if (!nextPhase) return false;
  receipt.phase = nextPhase;
  receipt.accepted = true;
  receipt.uncertainReason = null;
  receipt.pendingLock = false;
  receipt.updatedAtMs = ts;
  return true;
}

function formatReceiptEvent(receipt: Receipt): ActionEvent {
  return {
    actionId: receipt.actionId,
    canvasId: receipt.canvasId,
    ...(receipt.instanceId ? { instanceId: receipt.instanceId } : {}),
    ...(receipt.eventId ? { eventId: receipt.eventId } : {}),
    status: receipt.phase,
    ...(receipt.phase === 'uncertain' && receipt.uncertainReason ? { reason: receipt.uncertainReason } : {}),
  };
}

function formatPendingSummary(receipt: Receipt) {
  return {
    actionId: receipt.actionId,
    canvasId: receipt.canvasId,
    instanceId: receipt.instanceId,
    eventId: receipt.eventId,
    gameId: receipt.gameId,
    ply: receipt.ply,
    baseDataRevision: receipt.baseDataRevision,
    status: receipt.phase,
    ...(receipt.uncertainReason ? { reason: receipt.uncertainReason } : {}),
    createdAtMs: receipt.createdAtMs,
    updatedAtMs: receipt.updatedAtMs,
  };
}

export function createCanvasActions({
  store,
  sink,
  lookupStatus = sink?.lookupStatus,
  stateDir = store?.stateDir,
  emit,
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  waitCooldownMs = DEFAULT_WAIT_COOLDOWN_MS,
  reconcilePollMs = 250,
  uncertainRetryMs = 1000,
  maxReconcileFailures = 3,
}: CanvasActionsOptions) {
  const rateLimiter = new TokenBucket({ burst: 5, opsPerWindow: 5, windowMs: 10_000, now });
  const nonces = new Map<string, Receipt | LegacyRecord>();
  const actions = new Map<string, Receipt | LegacyRecord>();
  const receiptsByEvent = new Map<string, Receipt>();
  const pendingLocks = new Map<string, Receipt>();
  const inFlightByEvent = new Map<string, Promise<ActionEvent>>();
  const inFlightReconcile = new Map<string, Promise<ReconcileResult>>();
  const activeWaiters = new Map<string, { sessionId: string | null; abort: () => void }>();
  const lastWaitCompletedMs = new Map<string, number>();
  const waitListeners = new Set<() => void>();
  const stateFile = typeof stateDir === 'string' && stateDir ? canvasActionsStatePath(stateDir) : null;
  let loaded = false;
  let disposed = false;
  let uncertainRetryTimer: TimerHandle | null = null;

  const eventKeyFor = (canvasId: string, instanceId: string, eventId: string) => `${canvasId}:${instanceId}:${eventId}`;
  const lockKeyFor = (canvasId: string, instanceId: string) => `${canvasId}:${instanceId}`;

  function notifyWaiters() {
    for (const listener of [...waitListeners]) {
      try { listener(); } catch {}
    }
  }

  function persistReceipts() {
    if (!stateFile || disposed) return;
    ensureStateDirectory(stateDir);
    writePrivateJson(stateFile, {
      version: 1,
      receipts: [...receiptsByEvent.values()].map(serializeReceipt),
    });
  }

  function removeTypedReceipt(receipt: Receipt) {
    receiptsByEvent.delete(eventKeyFor(receipt.canvasId, receipt.instanceId, receipt.eventId));
    nonces.delete(`${receipt.canvasId}:${receipt.nonce}`);
    actions.delete(receipt.actionId);
    const lockKey = lockKeyFor(receipt.canvasId, receipt.instanceId);
    if (pendingLocks.get(lockKey)?.actionId === receipt.actionId) {
      pendingLocks.delete(lockKey);
    }
  }

  function loadFromDisk() {
    if (!stateFile) return;
    ensureStateDirectory(stateDir);
    try { lstatSync(stateFile); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      return;
    }
    let parsed;
    try {
      const raw = loadPrivateFile(stateFile, {
        label: 'canvas action receipts',
        exactMode: 0o600,
        requireOwner: true,
      });
      parsed = JSON.parse(raw);
    } catch { return; }
    const entries = Array.isArray(parsed?.receipts) ? parsed.receipts : [];
    const ts = now();
    let changed = false;
    for (const item of entries) {
      if (receiptsByEvent.size >= MAX_ACTION_NONCES) { changed = true; break; }
      const receipt = validateLoadedReceipt(item);
      if (!receipt) { changed = true; continue; }
      const canvas = store?.get?.(receipt.canvasId);
      if (!canvas || (canvas.instanceId && canvas.instanceId.toLowerCase() !== receipt.instanceId)) {
        changed = true;
        continue;
      }
      if (receipt.phase === 'submitting') {
        receipt.phase = 'uncertain';
        receipt.uncertainReason = 'restart_inflight';
        receipt.updatedAtMs = ts;
        changed = true;
      }
      if (applyCanvasDataResolution(receipt, canvas.data, ts)) {
        changed = true;
      }
      if (receipt.expiresAtMs <= ts) {
        if (!receipt.pendingLock) {
          changed = true;
          continue;
        }
        if (receipt.phase === 'queued' || receipt.phase === 'submitting') {
          receipt.phase = 'uncertain';
          receipt.uncertainReason = 'retention_expired';
          receipt.updatedAtMs = ts;
          changed = true;
        }
      }
      const evKey = eventKeyFor(receipt.canvasId, receipt.instanceId, receipt.eventId);
      const nonceKey = `${receipt.canvasId}:${receipt.nonce}`;
      if (receiptsByEvent.has(evKey) || actions.has(receipt.actionId) || nonces.has(nonceKey)) {
        changed = true;
        continue;
      }
      receiptsByEvent.set(evKey, receipt);
      actions.set(receipt.actionId, receipt);
      nonces.set(nonceKey, receipt);
      if (receipt.pendingLock) {
        pendingLocks.set(lockKeyFor(receipt.canvasId, receipt.instanceId), receipt);
      }
    }
    if (changed) persistReceipts();
  }

  function isRecoverableUncertain(receipt: Receipt) {
    return Boolean(
      receipt
      && receipt.pendingLock === true
      && receipt.phase === 'uncertain'
      && ['sink_timeout', 'sink_error', 'restart_inflight'].includes(receipt.uncertainReason!)
      && receipt.payload
      && now() < receipt.expiresAtMs,
    );
  }

  function hasRecoverableUncertain() {
    for (const receipt of pendingLocks.values()) {
      if (isRecoverableUncertain(receipt)) return true;
    }
    return false;
  }

  function scheduleUncertainRecovery() {
    if (disposed || uncertainRetryTimer || !sink || typeof lookupStatus !== 'function') return;
    if (!hasRecoverableUncertain()) return;
    uncertainRetryTimer = setTimer(() => {
      uncertainRetryTimer = null;
      if (disposed) return;
      void reconcilePending().then(() => {
        if (!disposed && hasRecoverableUncertain()) scheduleUncertainRecovery();
      }).catch(() => {
        if (!disposed && hasRecoverableUncertain()) scheduleUncertainRecovery();
      });
    }, uncertainRetryMs);
    if (typeof uncertainRetryTimer === 'object' && uncertainRetryTimer !== null) uncertainRetryTimer.unref?.();
  }

  function ensureLoaded() {
    if (loaded) return;
    if (store && store.initialized === false) return;
    loaded = true;
    loadFromDisk();
    if (!disposed && sink && typeof lookupStatus === 'function' && hasRecoverableUncertain()) {
      void reconcilePending().then(() => {
        if (!disposed && hasRecoverableUncertain()) scheduleUncertainRecovery();
      }).catch(() => {
        if (!disposed && hasRecoverableUncertain()) scheduleUncertainRecovery();
      });
    }
  }

  const unsubscribeInit = typeof store?.onInitialized === 'function'
    ? store.onInitialized(() => ensureLoaded())
    : () => {};
  ensureLoaded();

  function clearReceiptsForCanvas(canvasId: string, { preserveInstanceId = null }: { preserveInstanceId?: string | null } = {}) {
    let changed = false;
    for (const receipt of [...receiptsByEvent.values()]) {
      if (receipt.canvasId !== canvasId) continue;
      if (preserveInstanceId && receipt.instanceId === preserveInstanceId) continue;
      removeTypedReceipt(receipt);
      changed = true;
    }
    if (changed) persistReceipts();
  }

  function releasePendingByAction(actionId: string) {
    let changed = false;
    for (const [key, receipt] of [...pendingLocks.entries()]) {
      if (receipt.actionId === actionId) {
        receipt.pendingLock = false;
        pendingLocks.delete(key);
        changed = true;
      }
    }
    if (changed) persistReceipts();
  }

  const unsubscribeStore = typeof store?.subscribe === 'function' ? store.subscribe(({ event, data: raw }) => {
    const data = raw as { id?: string; evicted?: string; canvas?: ActionCanvas & { id: string }; data?: Record<string, unknown>; instanceId?: string };
    ensureLoaded();
    if (event === 'close' && data?.id) {
      clearReceiptsForCanvas(data.id);
      notifyWaiters();
      return;
    }
    if (event === 'render') {
      if (data?.evicted) clearReceiptsForCanvas(data.evicted);
      const canvas = data?.canvas;
      if (canvas?.id) {
        const instanceId = typeof canvas.instanceId === 'string' ? canvas.instanceId.toLowerCase() : null;
        clearReceiptsForCanvas(canvas.id, { preserveInstanceId: instanceId });
        if (instanceId) {
          const lockKey = lockKeyFor(canvas.id, instanceId);
          const pending = pendingLocks.get(lockKey);
          if (pending && applyCanvasDataResolution(pending, canvas.data, now())) {
            pendingLocks.delete(lockKey);
            persistReceipts();
            emit(formatReceiptEvent(pending));
          }
        }
      }
      notifyWaiters();
      return;
    }
    if (event === 'set-data' && data?.id) {
      const payload = data.data && typeof data.data === 'object' && !Array.isArray(data.data) ? data.data : null;
      const instanceId = typeof data.instanceId === 'string' ? data.instanceId.toLowerCase() : '';
      const lockKey = lockKeyFor(data.id, instanceId);
      const receipt = pendingLocks.get(lockKey);
      if (!receipt || !payload) return;
      if (applyCanvasDataResolution(receipt, payload, now())) {
        pendingLocks.delete(lockKey);
        persistReceipts();
        emit(formatReceiptEvent(receipt));
        notifyWaiters();
      }
    }
  }) : () => {};

  function prune() {
    const ts = now();
    let receiptsChanged = false;
    for (const [key, record] of [...nonces.entries()]) {
      if (record.expiresAtMs > ts) continue;
      if (record.pendingLock === true) {
        if (record.phase === 'queued' || record.phase === 'submitting') {
          record.phase = 'uncertain';
          record.uncertainReason = 'retention_expired';
          record.updatedAtMs = ts;
          receiptsChanged = true;
        }
        continue;
      }
      nonces.delete(key);
      actions.delete(record.actionId);
      if (record.eventId && record.instanceId) {
        receiptsByEvent.delete(eventKeyFor(record.canvasId, record.instanceId, record.eventId));
        receiptsChanged = true;
      }
    }
    if (receiptsChanged) persistReceipts();
  }

  async function reconcileReceiptInner(receipt: Receipt, { allowResubmit = true, payload = null }: ReconcileOptions = {}): Promise<ReconcileResult> {
    if (disposed) return { ok: false, status: receipt.phase, reason: 'disposed' };
    if (CANONICAL_FINAL_PHASES.has(receipt.phase)) {
      return { ok: true, found: true, status: receipt.phase, leased: false };
    }
    const ts = now();
    const canvas = store?.get?.(receipt.canvasId);
    if (!canvas || (canvas.instanceId && canvas.instanceId.toLowerCase() !== receipt.instanceId)) {
      removeTypedReceipt(receipt);
      persistReceipts();
      notifyWaiters();
      return { ok: true, found: false, status: 'canceled' };
    }
    if (applyCanvasDataResolution(receipt, canvas.data, ts)) {
      pendingLocks.delete(lockKeyFor(receipt.canvasId, receipt.instanceId));
      persistReceipts();
      emit(formatReceiptEvent(receipt));
      notifyWaiters();
      return { ok: true, found: true, status: receipt.phase };
    }
    if (typeof lookupStatus !== 'function') {
      return { ok: true, found: null, status: receipt.phase, leased: false };
    }
    let res;
    try { res = await lookupStatus(receipt.actionId); } catch { res = { ok: false, status: 503 }; }
    if (disposed) return { ok: false, status: receipt.phase, reason: 'disposed' };
    if (!res || res.ok !== true) {
      if (isRecoverableUncertain(receipt)) scheduleUncertainRecovery();
      return { ok: false, status: receipt.phase, reason: 'lookup_unavailable' };
    }
    if (res.found === true) {
      if ((res.canvasId && res.canvasId !== receipt.canvasId)
          || (res.digest && res.digest !== receipt.messageDigest)) {
        receipt.phase = 'uncertain';
        receipt.uncertainReason = 'digest_mismatch';
        receipt.pendingLock = true;
        receipt.updatedAtMs = now();
        pendingLocks.set(lockKeyFor(receipt.canvasId, receipt.instanceId), receipt);
        persistReceipts();
        emit(formatReceiptEvent(receipt));
        return { ok: true, found: true, status: 'uncertain', reason: 'digest_mismatch' };
      }
      if (res.status === 'queued') {
        const changed = receipt.phase !== 'queued' || receipt.uncertainReason !== null;
        receipt.phase = 'queued';
        receipt.accepted = true;
        receipt.uncertainReason = null;
        receipt.updatedAtMs = now();
        if (changed) {
          persistReceipts();
          emit(formatReceiptEvent(receipt));
          notifyWaiters();
        }
        return { ok: true, found: true, status: 'queued', leased: Boolean(res.leased), leaseUntilMs: res.leaseUntilMs };
      }
      if (res.status === 'delivered') {
        const changed = receipt.phase !== 'delivered' || receipt.uncertainReason !== null;
        receipt.phase = 'delivered';
        receipt.accepted = true;
        receipt.uncertainReason = null;
        receipt.terminal = formatReceiptEvent(receipt);
        receipt.updatedAtMs = now();
        if (changed) {
          persistReceipts();
          emit(formatReceiptEvent(receipt));
          notifyWaiters();
        }
        return { ok: true, found: true, status: 'delivered', leased: false };
      }
      if (res.status === 'superseded' || res.status === 'expired') {
        const changed = receipt.phase !== res.status || receipt.pendingLock;
        receipt.phase = res.status;
        receipt.accepted = true;
        receipt.uncertainReason = null;
        receipt.pendingLock = false;
        receipt.terminal = formatReceiptEvent(receipt);
        receipt.updatedAtMs = now();
        pendingLocks.delete(lockKeyFor(receipt.canvasId, receipt.instanceId));
        if (changed) {
          persistReceipts();
          emit(formatReceiptEvent(receipt));
          notifyWaiters();
        }
        return { ok: true, found: true, status: res.status, leased: false };
      }
      receipt.phase = 'uncertain';
      receipt.uncertainReason = 'watcher_status_unknown';
      receipt.updatedAtMs = now();
      persistReceipts();
      return { ok: true, found: true, status: 'uncertain', reason: 'watcher_status_unknown' };
    }
    if (now() >= receipt.expiresAtMs) {
      if (receipt.pendingLock) {
        receipt.phase = 'uncertain';
        receipt.uncertainReason = 'retention_expired';
        receipt.updatedAtMs = now();
        persistReceipts();
      }
      return { ok: true, found: false, status: 'uncertain', reason: 'retention_expired' };
    }
    const effectivePayload = payload ?? receipt.payload ?? null;
    const canResubmit = allowResubmit && effectivePayload && sink
      && receipt.phase === 'uncertain'
      && ['sink_timeout', 'sink_error', 'restart_inflight'].includes(receipt.uncertainReason!)
      && computePayloadDigest(effectivePayload) === receipt.payloadDigest;
    if (canResubmit) {
      let sinkRes;
      try {
        sinkRes = await sink({
          actionId: receipt.actionId,
          canvasId: receipt.canvasId,
          action: 'send_to_orch',
          htmlRevision: receipt.htmlRevision,
          nonce: receipt.nonce,
          payload: effectivePayload,
        });
      } catch (error) {
        if (disposed) return { ok: false, status: receipt.phase, reason: 'disposed' };
        receipt.phase = 'uncertain';
        receipt.uncertainReason = (error as Error)?.name === 'TimeoutError' ? 'sink_timeout' : 'sink_error';
        receipt.updatedAtMs = now();
        persistReceipts();
        scheduleUncertainRecovery();
        return { ok: true, found: false, status: 'uncertain', reason: receipt.uncertainReason };
      }
      if (disposed) return { ok: false, status: receipt.phase, reason: 'disposed' };
      if (sinkRes?.ok === true) {
        receipt.phase = 'queued';
        receipt.accepted = true;
        receipt.uncertainReason = null;
        receipt.updatedAtMs = now();
        persistReceipts();
        emit(formatReceiptEvent(receipt));
        notifyWaiters();
        return { ok: true, found: true, status: 'queued', leased: false };
      }
      if (sinkRes?.status === 409 && sinkRes?.error === 'duplicate') {
        return reconcileReceiptInner(receipt, { allowResubmit: false });
      }
      if (isDefiniteResubmitRejection(sinkRes)) {
        receipt.phase = 'rejected';
        receipt.accepted = false;
        receipt.uncertainReason = null;
        receipt.pendingLock = false;
        receipt.updatedAtMs = now();
        pendingLocks.delete(lockKeyFor(receipt.canvasId, receipt.instanceId));
        persistReceipts();
        emit({ ...formatReceiptEvent(receipt), reason: 'spool_rejected' });
        notifyWaiters();
        return { ok: true, found: false, status: 'rejected', reason: 'spool_rejected' };
      }
      scheduleUncertainRecovery();
      return { ok: true, found: false, status: 'uncertain', reason: receipt.uncertainReason };
    }
    if (receipt.phase === 'queued') {
      receipt.phase = 'uncertain';
      receipt.uncertainReason = 'watcher_missing';
      receipt.updatedAtMs = now();
      persistReceipts();
      emit(formatReceiptEvent(receipt));
      return { ok: true, found: false, status: 'uncertain', reason: 'watcher_missing' };
    }
    return { ok: true, found: false, status: receipt.phase, reason: receipt.uncertainReason };
  }

  function reconcileReceipt(receipt: Receipt, options: ReconcileOptions = {}): Promise<ReconcileResult> {
    const existing = inFlightReconcile.get(receipt.actionId);
    if (existing) return existing;
    const promise = reconcileReceiptInner(receipt, options).finally(() => {
      if (inFlightReconcile.get(receipt.actionId) === promise) {
        inFlightReconcile.delete(receipt.actionId);
      }
    });
    inFlightReconcile.set(receipt.actionId, promise);
    return promise;
  }

  async function reconcilePending(canvasId: string | null = null) {
    ensureLoaded();
    prune();
    const results = [];
    for (const receipt of [...pendingLocks.values()]) {
      if (canvasId && receipt.canvasId !== canvasId) continue;
      if (inFlightByEvent.has(eventKeyFor(receipt.canvasId, receipt.instanceId, receipt.eventId))) continue;
      results.push({ actionId: receipt.actionId, ...(await reconcileReceipt(receipt, { allowResubmit: true })) });
    }
    return results;
  }

  async function submitLegacy(canvasId: string, input: ReturnType<typeof validateCanvasAction>, canvas: ActionCanvas) {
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
    const expiresAtMs = now() + ACTION_NONCE_TTL_MS;
    const record: LegacyRecord = {
      actionId,
      canvasId,
      eventId: null,
      expiresAtMs,
      accepted: false,
      pendingLock: false,
      terminal: null,
    };
    nonces.set(key, record);
    actions.set(actionId, record);
    try {
      if (!sink) throw sinkFailure(503);
      let result;
      try { result = await sink({ actionId, canvasId, ...input, payload: input.payload }); }
      catch (error) {
        throw sinkFailure(Number((error as CanvasError)?.status) || 503, (error as CanvasError)?.retryAfterSec);
      }
      if (result?.ok !== true) throw sinkFailure(Number(result?.status) || 0, result?.retryAfterSec);
    } catch (error) {
      nonces.delete(key);
      actions.delete(actionId);
      throw error;
    }
    record.accepted = true;
    const queuedEvent = { actionId, canvasId, status: 'queued' };
    emit(queuedEvent);
    if (record.terminal) emit(record.terminal);
    return queuedEvent;
  }

  async function submit(canvasId: string, body: unknown): Promise<ActionEvent> {
    ensureLoaded();
    validateCanvasId(canvasId);
    const input = validateCanvasAction(body);
    const canvas = store.get(canvasId);
    if (!canvas) throw new CanvasError(404, 'Canvas not found');

    if (!canvas.interactions?.enabled) {
      if (isTypedInteractionShape(input.payload)) {
        if (canvas.htmlRevision !== input.htmlRevision) throw new CanvasError(409, 'Stale canvas revision');
        throw new CanvasError(403, 'Canvas interactions are not enabled for this canvas', { reason: 'interactions_disabled' });
      }
      return submitLegacy(canvasId, input, canvas);
    }

    const typedEvent = validateTypedInteractionPayload(input.payload, canvas, { checkGameState: false });
    const payloadDigest = computePayloadDigest(typedEvent);
    const evKey = eventKeyFor(canvasId, typedEvent.instanceId, typedEvent.eventId);
    prune();

    const existing = receiptsByEvent.get(evKey);
    if (existing) {
      if (existing.payloadDigest !== payloadDigest) {
        throw new CanvasError(409, 'Conflicting payload for existing eventId', { reason: 'event_digest_mismatch' });
      }
      if (inFlightByEvent.has(evKey)) {
        return inFlightByEvent.get(evKey)!;
      }
      if (existing.phase === 'uncertain') {
        await reconcileReceipt(existing, { allowResubmit: true, payload: typedEvent });
        return {
          ...(existing.phase === 'uncertain' ? { httpStatus: 202 } : {}),
          ...formatReceiptEvent(existing),
        };
      }
      if (existing.phase === 'queued' && typeof lookupStatus === 'function') {
        await reconcileReceipt(existing, { allowResubmit: false });
      }
      return formatReceiptEvent(existing);
    }

    if (canvas.htmlRevision !== input.htmlRevision) throw new CanvasError(409, 'Stale canvas revision');
    validateTypedInteractionPayload(input.payload, canvas, { checkGameState: true });

    const nonceKey = `${canvasId}:${input.nonce}`;
    if (nonces.has(nonceKey)) throw new CanvasError(409, 'Duplicate action');
    const singlePending = canvas.interactions.mode === 'single_pending';
    const lockKey = lockKeyFor(canvasId, typedEvent.instanceId);
    if (singlePending && pendingLocks.has(lockKey)) {
      throw new CanvasError(409, 'Move already pending', { reason: 'move_pending' });
    }
    if (nonces.size >= MAX_ACTION_NONCES) {
      const nonPending = [...nonces.values()].filter(record => record.pendingLock !== true);
      const earliest = nonPending.length
        ? Math.min(...nonPending.map(record => record.expiresAtMs))
        : now() + 60_000;
      throw new CanvasError(429, 'Canvas action nonce capacity reached', {
        retryAfterSec: Math.max(1, Math.ceil((earliest - now()) / 1000)),
      });
    }
    const limit = rateLimiter.consume();
    if (!limit.ok) throw new CanvasError(429, 'Canvas action rate limit exceeded', { retryAfterSec: limit.retryAfterSec });
    if (!sink) throw sinkFailure(503);

    const ts = now();
    const actionId = `ca_${randomUUID()}`;
    const expiresAtMs = ts + ACTION_NONCE_TTL_MS;
    const message = buildCanvasSpoolMessage({ canvasId, htmlRevision: input.htmlRevision, actionId, payload: typedEvent });
    const messageDigest = computeCanvasMessageDigest(canvasId, message);
    const receipt: Receipt = {
      actionId,
      nonce: input.nonce,
      canvasId,
      instanceId: typedEvent.instanceId,
      htmlRevision: input.htmlRevision,
      eventId: typedEvent.eventId,
      gameId: typedEvent.gameId,
      ply: typedEvent.ply,
      baseDataRevision: typedEvent.baseDataRevision,
      payload: typedEvent,
      payloadDigest,
      messageDigest,
      phase: 'submitting',
      uncertainReason: null,
      pendingLock: singlePending,
      accepted: false,
      terminal: null,
      createdAtMs: ts,
      updatedAtMs: ts,
      expiresAtMs,
    };

    nonces.set(nonceKey, receipt);
    actions.set(actionId, receipt);
    receiptsByEvent.set(evKey, receipt);
    if (singlePending) pendingLocks.set(lockKey, receipt);
    persistReceipts();

    const work = (async () => {
      let sinkRes: SpoolResult | null = null;
      let sinkErr: Error | null = null;
      try {
        sinkRes = await sink({ actionId, canvasId, ...input, payload: typedEvent });
      } catch (error) {
        sinkErr = error as Error;
      }
      if (disposed) {
        throw sinkFailure(503);
      }
      if (!sinkErr && sinkRes?.ok === true) {
        receipt.accepted = true;
        if (!receipt.terminal) {
          receipt.phase = 'queued';
        } else {
          receipt.phase = receipt.terminal.status;
          if (receipt.phase === 'superseded' || receipt.phase === 'expired') {
            receipt.pendingLock = false;
            pendingLocks.delete(lockKey);
          }
        }
        receipt.uncertainReason = null;
        receipt.updatedAtMs = now();
        persistReceipts();
        const queuedEvent = {
          actionId,
          canvasId,
          instanceId: receipt.instanceId,
          eventId: receipt.eventId,
          status: 'queued',
        };
        emit(queuedEvent);
        if (receipt.terminal) emit(receipt.terminal);
        notifyWaiters();
        return queuedEvent;
      }
      if (!sinkErr && isDefinitePreEnqueueRejection(sinkRes)) {
        removeTypedReceipt(receipt);
        persistReceipts();
        throw sinkFailure(Number(sinkRes!.status) || 0, sinkRes!.retryAfterSec);
      }
      receipt.phase = 'uncertain';
      receipt.uncertainReason = sinkErr?.name === 'TimeoutError' ? 'sink_timeout' : 'sink_error';
      receipt.updatedAtMs = now();
      persistReceipts();
      if (typeof lookupStatus === 'function') {
        await reconcileReceipt(receipt, { allowResubmit: false });
      }
      if (receipt.phase === 'uncertain') {
        emit(formatReceiptEvent(receipt));
        notifyWaiters();
        scheduleUncertainRecovery();
        return { httpStatus: 202, ...formatReceiptEvent(receipt) };
      }
      return formatReceiptEvent(receipt);
    })();

    inFlightByEvent.set(evKey, work);
    try {
      return await work;
    } finally {
      if (inFlightByEvent.get(evKey) === work) inFlightByEvent.delete(evKey);
    }
  }

  function updateStatus(raw: unknown) {
    const body = raw as ActionEvent;
    ensureLoaded();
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
    if (record.eventId && CANONICAL_FINAL_PHASES.has(record.phase)) {
      record.terminal ??= {
        actionId: body.actionId,
        canvasId: body.canvasId,
        ...(record.instanceId ? { instanceId: record.instanceId } : {}),
        eventId: record.eventId,
        status: body.status,
      };
      return {
        actionId: body.actionId,
        canvasId: body.canvasId,
        ...(record.instanceId ? { instanceId: record.instanceId } : {}),
        eventId: record.eventId,
        status: record.phase,
      };
    }
    if (record.terminal) {
      if (record.terminal.status !== body.status) throw new CanvasError(409, 'Canvas action status already final');
      return { actionId: body.actionId, canvasId: body.canvasId, status: body.status };
    }
    const update = {
      actionId: body.actionId,
      canvasId: body.canvasId,
      ...(record.instanceId ? { instanceId: record.instanceId } : {}),
      status: body.status,
      ...(record.eventId ? { eventId: record.eventId } : {}),
      ...(body.reason === undefined ? {} : { reason: body.reason }),
    };
    record.terminal = update;
    if (record.eventId) {
      record.phase = body.status;
      record.uncertainReason = null;
      record.updatedAtMs = now();
      if (body.status === 'superseded' || body.status === 'expired') {
        record.pendingLock = false;
        releasePendingByAction(body.actionId);
      } else {
        persistReceipts();
      }
    } else if (body.status === 'superseded' || body.status === 'expired') {
      releasePendingByAction(body.actionId);
    }
    if (record.accepted) emit(update);
    notifyWaiters();
    return update;
  }

  function listPending(canvasId: string | null = null) {
    ensureLoaded();
    prune();
    const out = [];
    for (const receipt of pendingLocks.values()) {
      if (canvasId && receipt.canvasId !== canvasId) continue;
      out.push(formatPendingSummary(receipt));
    }
    return out;
  }

  function listStatuses() {
    ensureLoaded();
    prune();
    return [...pendingLocks.values()].map(formatReceiptEvent);
  }

  async function wait(raw: unknown, res: ServerResponse | null = null): Promise<CanvasWaitResult> {
    const body = raw as WaitInput;
    ensureLoaded();
    if (!body || typeof body !== 'object' || Array.isArray(body)
        || Object.keys(body).some(key => !WAIT_KEYS.has(key))) {
      throw new CanvasError(400, 'Invalid canvas wait request');
    }
    const canvasId = validateCanvasId(body.id);
    const canvas = store.get(canvasId);
    if (!canvas) throw new CanvasError(404, 'Canvas not found');

    let timeoutMs = MAX_WAIT_TIMEOUT_MS;
    if (body.timeoutMs !== undefined) {
      if (!Number.isFinite(body.timeoutMs) || body.timeoutMs < 50 || body.timeoutMs > MAX_WAIT_TIMEOUT_MS) {
        throw new CanvasError(400, 'timeoutMs must be between 50 and 25000');
      }
      timeoutMs = Math.round(body.timeoutMs);
    } else if (body.timeoutSec !== undefined) {
      if (!Number.isFinite(body.timeoutSec) || body.timeoutSec <= 0 || body.timeoutSec > 25) {
        throw new CanvasError(400, 'timeoutSec must be between 0 and 25');
      }
      timeoutMs = Math.max(50, Math.min(MAX_WAIT_TIMEOUT_MS, Math.round(body.timeoutSec * 1000)));
    }
    if (body.instanceId !== undefined) {
      if (typeof body.instanceId !== 'string' || !UUID_V4_RE.test(body.instanceId)) {
        throw new CanvasError(400, 'Invalid instanceId');
      }
      if (canvas.instanceId && body.instanceId.toLowerCase() !== canvas.instanceId.toLowerCase()) {
        throw new CanvasError(409, 'Stale canvas instance', { reason: 'stale_instance' });
      }
    }
    if (body.gameId !== undefined) {
      if (typeof body.gameId !== 'string' || !GAME_ID_RE.test(body.gameId)) {
        throw new CanvasError(400, 'Invalid gameId');
      }
      if (typeof (canvas.data as { gameId?: unknown } | null)?.gameId === 'string' && body.gameId !== (canvas.data as { gameId?: unknown }).gameId) {
        throw new CanvasError(409, 'Stale chess game', { reason: 'stale_game' });
      }
    }
    let sessionId = null;
    if (body.sessionId !== undefined) {
      if (typeof body.sessionId !== 'string' || !SESSION_ID_RE.test(body.sessionId)) {
        throw new CanvasError(400, 'Invalid sessionId');
      }
      sessionId = body.sessionId;
    }
    let afterActionId = null;
    if (body.afterActionId !== undefined) {
      if (typeof body.afterActionId !== 'string' || !CANVAS_ACTION_ID_RE.test(body.afterActionId)) {
        throw new CanvasError(400, 'Invalid afterActionId');
      }
      afterActionId = body.afterActionId;
    }

    if (activeWaiters.has(canvasId)
        || (sessionId && [...activeWaiters.values()].some(entry => entry.sessionId === sessionId))) {
      throw new CanvasError(409, 'Waiter already active', { reason: 'waiter_active' });
    }

    const initialInstanceId = canvas.instanceId?.toLowerCase() ?? null;
    const deadlineMs = Date.now() + timeoutMs;
    let aborted = false;
    let wakeResolve: (() => void) | null = null;
    const wake = () => {
      if (wakeResolve) {
        const fn = wakeResolve;
        wakeResolve = null;
        fn();
      }
    };
    const abortWait = () => { aborted = true; wake(); };
    const onResponseClose = () => { if (!res?.writableEnded) abortWait(); };
    activeWaiters.set(canvasId, { sessionId, abort: abortWait });
    waitListeners.add(wake);
    res?.once?.('close', onResponseClose);

    const sleepBounded = (ms: number) => new Promise<void>(resolve => {
      if (aborted || disposed || ms <= 0) { resolve(); return; }
      const timer = setTimer(() => {
        if (wakeResolve === finish) wakeResolve = null;
        resolve();
      }, ms);
      const finish = () => {
        clearTimer(timer);
        resolve();
      };
      wakeResolve = finish;
    });

    try {
      const lastDone = lastWaitCompletedMs.get(canvasId) ?? -Infinity;
      const cooldownLeft = waitCooldownMs - (Date.now() - lastDone);
      if (cooldownLeft > 0) {
        await sleepBounded(Math.min(cooldownLeft, Math.max(0, deadlineMs - Date.now())));
      }

      let reconcileFailures = 0;
      while (!aborted && !disposed) {
        prune();
        const current = store.get(canvasId);
        if (!current || (initialInstanceId && current.instanceId?.toLowerCase() !== initialInstanceId)) {
          return { ready: false, status: 'closed', canvasId };
        }
        const instanceId = current.instanceId?.toLowerCase() ?? '';
        const pending = pendingLocks.get(lockKeyFor(canvasId, instanceId)) ?? null;
        if (pending && pending.actionId !== afterActionId) {
          if (typeof lookupStatus === 'function') {
            const rec = await reconcileReceipt(pending, { allowResubmit: true });
            if (!rec.ok) {
              reconcileFailures += 1;
              if (reconcileFailures >= maxReconcileFailures) {
                return {
                  ready: false,
                  status: 'uncertain',
                  reason: 'reconciliation_failed',
                  canvasId,
                  instanceId,
                  actionId: pending.actionId,
                  eventId: pending.eventId,
                  dataRevision: current.dataRevision,
                };
              }
            } else {
              reconcileFailures = 0;
              if (rec.status === 'queued' && !rec.leased) {
                return {
                  ready: true,
                  status: 'queued',
                  canvasId,
                  instanceId,
                  actionId: pending.actionId,
                  eventId: pending.eventId,
                  dataRevision: current.dataRevision,
                };
              }
              if (rec.status === 'delivered') {
                return {
                  ready: false,
                  status: 'delivered',
                  canvasId,
                  instanceId,
                  actionId: pending.actionId,
                  eventId: pending.eventId,
                  dataRevision: current.dataRevision,
                };
              }
              if (rec.status === 'uncertain' && ['digest_mismatch', 'watcher_missing', 'retention_expired'].includes(rec.reason!)) {
                return {
                  ready: false,
                  status: 'uncertain',
                  reason: rec.reason,
                  canvasId,
                  instanceId,
                  actionId: pending.actionId,
                  eventId: pending.eventId,
                  dataRevision: current.dataRevision,
                };
              }
            }
          } else if (pending.phase === 'queued') {
            return {
              ready: true,
              status: 'queued',
              canvasId,
              instanceId,
              actionId: pending.actionId,
              eventId: pending.eventId,
              dataRevision: current.dataRevision,
            };
          }
        }
        const remaining = deadlineMs - Date.now();
        if (remaining <= 0) {
          return {
            ready: false,
            status: 'timeout',
            canvasId,
            instanceId,
            dataRevision: current.dataRevision,
            ...(pending ? {
              pendingActionId: pending.actionId,
              pendingEventId: pending.eventId,
              pendingStatus: pending.phase,
            } : {}),
          };
        }
        await sleepBounded(Math.min(reconcilePollMs, remaining));
      }
      return { ready: false, status: 'aborted', canvasId };
    } finally {
      res?.off?.('close', onResponseClose);
      waitListeners.delete(wake);
      activeWaiters.delete(canvasId);
      lastWaitCompletedMs.set(canvasId, Date.now());
    }
  }

  function dispose() {
    disposed = true;
    if (uncertainRetryTimer !== null) { clearTimer(uncertainRetryTimer); uncertainRetryTimer = null; }
    for (const waiter of [...activeWaiters.values()]) waiter.abort();
    activeWaiters.clear();
    waitListeners.clear();
    unsubscribeInit();
    unsubscribeStore();
    nonces.clear();
    actions.clear();
    receiptsByEvent.clear();
    pendingLocks.clear();
    inFlightByEvent.clear();
    inFlightReconcile.clear();
  }

  return Object.freeze({
    submit,
    updateStatus,
    wait,
    reconcilePending,
    listPending,
    listStatuses,
    dispose,
  });
}
