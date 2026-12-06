import type { IncomingMessage } from 'node:http';
import type { VoiceInbox } from './inbox.ts';
import type { InboxDelivery } from './inbox-delivery.ts';
import type { TelemetryClient } from './telemetry.ts';
import type { RequestBodyError } from './http-helpers.ts';

interface TypedMessageOptions {
  config: { typedBox?: boolean; typedTailnet?: boolean };
  inbox: Pick<VoiceInbox, 'entries' | 'state' | 'cursor' | 'create'> | null;
  delivery: Pick<InboxDelivery, 'poll'> | null;
  now?: () => number;
  telemetry?: Partial<Pick<TelemetryClient, 'log'>> | null;
  isClientMode: () => boolean;
  isStopping: () => boolean;
  rateLimit?: { burst?: number; opsPerWindow?: number; windowMs?: number };
}
interface TypedMessageResult {
  status: number;
  requestId?: string;
  errorClass?: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}
interface TypedMessageContext {
  listener: string;
  authResult?: { ok?: boolean; via?: string } | null;
  readJson: (req: IncomingMessage) => Promise<unknown>;
}

import { randomUUID } from 'node:crypto';
import { TokenBucket } from './canvas.ts';
import { containsForbiddenMarker } from './canvas-actions.ts';

export const MAX_TYPED_CHARS = 4000;
export const TYPED_NONCE_TTL_MS = 10 * 60 * 1000;
export const MAX_TYPED_NONCES = 1000;
export const TYPED_REPLY_MAX_BYTES = 32 * 1024;
export const TYPED_TRUNCATION_SUFFIX = '\n\n(truncated, full reply in the orch terminal)';

const UUID_V4_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const FORBIDDEN_CONTROL_RE = /[\x00-\x08\x0b-\x1f\x7f\u0080-\u009f\u2028\u2029\u2800\p{Cf}\p{Default_Ignorable_Code_Point}]/u;

export function truncateTypedReply(text: string) {
  if (Buffer.byteLength(text, 'utf8') <= TYPED_REPLY_MAX_BYTES) return text;
  const suffixBytes = Buffer.byteLength(TYPED_TRUNCATION_SUFFIX, 'utf8');
  const budget = Math.max(0, TYPED_REPLY_MAX_BYTES - suffixBytes);
  const bytes = Buffer.from(text, 'utf8');
  let end = Math.min(budget, bytes.length);
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return `${bytes.subarray(0, end).toString('utf8')}${TYPED_TRUNCATION_SUFFIX}`;
}

export function validateTypedBody(body: unknown) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false as const, error: 'Invalid request body' };
  }
  const record = (body as Record<string, unknown>);
  if (Object.keys(record).some(key => key !== 'text' && key !== 'clientNonce')) {
    return { ok: false as const, error: 'Unexpected request field' };
  }
  if (typeof record.clientNonce !== 'string' || !UUID_V4_RE.test(record.clientNonce)) {
    return { ok: false as const, error: 'Invalid clientNonce' };
  }
  if (typeof record.text !== 'string') {
    return { ok: false as const, error: 'Invalid text' };
  }
  const normalized = record.text.normalize('NFC');
  if (normalized.length < 1 || normalized.length > MAX_TYPED_CHARS || normalized.trim().length === 0) {
    return { ok: false as const, error: `Text must be 1 to ${MAX_TYPED_CHARS} characters` };
  }
  const nfkc = normalized.normalize('NFKC');
  if (FORBIDDEN_CONTROL_RE.test(record.text) || FORBIDDEN_CONTROL_RE.test(normalized) || FORBIDDEN_CONTROL_RE.test(nfkc)) {
    return { ok: false as const, error: 'Text contains disallowed control characters' };
  }
  if (containsForbiddenMarker(nfkc)) {
    return { ok: false as const, error: 'Text contains forbidden hook or authority marker' };
  }
  return { ok: true as const, text: normalized, clientNonce: record.clientNonce.toLowerCase() };
}

export function createTypedMessageHandler({
  config, inbox, delivery, now = Date.now, telemetry = null, isClientMode, isStopping,
  rateLimit = {},
}: TypedMessageOptions) {
  const bucket = new TokenBucket({ burst: 3, opsPerWindow: 6, windowMs: 60_000, ...rateLimit, now });
  const nonces = new Map<string, { id: string; expiresAtMs: number }>();

  function prune() {
    const ts = now();
    for (const [key, entry] of nonces) {
      if (entry.expiresAtMs <= ts) nonces.delete(key);
    }
  }

  function emit(outcome: string, requestId?: string) {
    telemetry?.log?.('typed.message', {
      'typed.outcome': outcome,
      ...(requestId ? { 'typed.request_id': requestId } : {}),
    });
  }

  function reject(status: number, error: string, errorClass: string, outcome: string, headers: Record<string, string> = {}) {
    emit(outcome);
    return { status, errorClass, headers, body: { error } };
  }

  async function handle(req: IncomingMessage, { listener, authResult, readJson }: TypedMessageContext): Promise<TypedMessageResult> {
    if (!config.typedBox) {
      req.resume();
      return reject(404, 'typed_box_disabled', 'typed_box_disabled', 'disabled');
    }
    const isLocalhost = listener === 'loopback' && authResult?.ok === true && authResult.via === 'localhost';
    if (!isLocalhost && !config.typedTailnet) {
      req.resume();
      return reject(403, 'typed_tailnet_disabled', 'typed_tailnet_disabled', 'tailnet_disabled');
    }
    const headers = req.headers || {};
    if (headers['sec-fetch-site'] !== 'same-origin'
        || headers['sec-fetch-mode'] !== 'cors'
        || headers['sec-fetch-dest'] !== 'empty') {
      req.resume();
      return reject(403, 'fetch_metadata_rejected', 'fetch_metadata_rejected', 'fetch_metadata_rejected');
    }
    const contentType = typeof headers['content-type'] === 'string'
      ? headers['content-type'].split(';', 1)[0].trim().toLowerCase() : '';
    if (contentType !== 'application/json') {
      req.resume();
      return reject(415, 'Content-Type must be application/json', 'unsupported_media_type', 'unsupported_media_type');
    }
    if (isStopping()) {
      req.resume();
      return reject(503, 'Server is shutting down', 'service_unavailable', 'shutting_down');
    }
    if (!isClientMode() || !inbox || !delivery) {
      req.resume();
      return reject(409, 'typed_requires_client_mode', 'typed_requires_client_mode', 'wrong_mode');
    }

    let body;
    try {
      body = await readJson(req);
    } catch (error) {
      const status = (error as RequestBodyError)?.status || 400;
      return reject(status, (error as Error)?.message || 'Invalid JSON body', status === 413 ? 'payload_too_large' : 'bad_request', 'invalid_input');
    }

    const parsed = validateTypedBody(body);
    if (!parsed.ok) {
      return reject(400, parsed.error, 'bad_request', 'invalid_input');
    }

    prune();
    const existing = nonces.get(parsed.clientNonce);
    if (existing) {
      const entry = inbox.entries.get(existing.id);
      const state = entry ? inbox.state(entry) : 'unknown';
      emit('duplicate', existing.id);
      return {
        status: 202,
        requestId: existing.id,
        headers: {},
        body: { id: existing.id, state, cursor: inbox.cursor(), duplicate: true },
      };
    }

    if (nonces.size >= MAX_TYPED_NONCES) {
      const earliest = Math.min(...[...nonces.values()].map(record => record.expiresAtMs));
      const retryAfterSec = Math.max(1, Math.ceil((earliest - now()) / 1000));
      emit('rate_limited');
      return {
        status: 429,
        errorClass: 'rate_limited',
        headers: { 'Retry-After': String(retryAfterSec) },
        body: { error: 'rate_limit_exceeded', retryAfterSec },
      };
    }

    const limit = bucket.consume();
    if (!limit.ok) {
      emit('rate_limited');
      return {
        status: 429,
        errorClass: 'rate_limited',
        headers: { 'Retry-After': String(limit.retryAfterSec) },
        body: { error: 'rate_limit_exceeded', retryAfterSec: limit.retryAfterSec },
      };
    }

    const id = `t-${randomUUID()}`;
    inbox.create({ id, kind: 'typed', sessionId: null, transcript: parsed.text, targetName: 'orch' });
    nonces.set(parsed.clientNonce, { id, expiresAtMs: now() + TYPED_NONCE_TTL_MS });
    void delivery.poll();
    emit('accepted', id);
    return {
      status: 202,
      requestId: id,
      headers: {},
      body: { id, state: 'pending', cursor: inbox.cursor() },
    };
  }

  return Object.freeze({ handle });
}
