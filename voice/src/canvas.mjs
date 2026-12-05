import { lstatSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { authorizeInternalHook } from './auth.mjs';
import { createCanvasActions } from './canvas-actions.mjs';
import { loadPrivateFile } from './config.mjs';
import { ensureStateDirectory, PrivateStateError, writePrivateJson, writePrivateText } from './private-state.mjs';

export const CANVAS_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
export const MAX_RENDER_HTML_BYTES = 256 * 1024;
export const MAX_SET_DATA_BYTES = 64 * 1024;
export const MAX_DATA_DEPTH = 10;
export const MAX_OPEN_CANVASES = 8;
export const CANVAS_TTL_MS = 24 * 60 * 60 * 1000;
export const RATE_LIMIT_WINDOW_MS = 10_000;
export const RATE_LIMIT_OPS_PER_WINDOW = 10;
export const RATE_LIMIT_BURST = 20;
export const MAX_TITLE_LENGTH = 120;

const MAX_RENDER_BODY_BYTES = 384 * 1024;
const MAX_SET_DATA_BODY_BYTES = 80 * 1024;
const MAX_CLOSE_BODY_BYTES = 4 * 1024;

export class CanvasError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.reason = extra.reason;
    Object.assign(this, extra);
  }
}

export function canvasTokenPath(stateDir) {
  return path.join(stateDir, 'canvas-token');
}

export function canvasStatePath(stateDir) {
  return path.join(stateDir, 'canvas-state.json');
}

export function loadCanvasToken(tokenPath) {
  return loadPrivateFile(tokenPath, {
    label: 'canvas token',
    exactMode: 0o600,
    requireOwner: true,
    validate: content => /^[\x21-\x7e]+$/.test(content.trim()),
  }).trim();
}

export function ensureCanvasToken(stateDir) {
  ensureStateDirectory(stateDir);
  const file = canvasTokenPath(stateDir);
  try { lstatSync(file); } catch (error) {
    if (error.code !== 'ENOENT') throw new PrivateStateError('canvas_token_unreadable');
    try { writePrivateText(file, `${randomBytes(32).toString('hex')}\n`, { exclusive: true }); }
    catch (writeError) {
      if (writeError instanceof PrivateStateError) throw writeError;
      if (writeError.code !== 'EEXIST') throw new PrivateStateError('canvas_token_create_failed');
    }
  }
  try { return loadCanvasToken(file); }
  catch { throw new PrivateStateError('canvas_token_invalid'); }
}

export function authorizeInternalCanvas(req, canvasToken) {
  const headers = req.headers || {};
  if (Object.keys(headers).some(name => name.toLowerCase() === 'forwarded')) {
    return { ok: false, status: 403, reason: 'forbidden' };
  }
  return authorizeInternalHook(req, canvasToken);
}

export function validateCanvasId(id) {
  if (typeof id !== 'string' || !CANVAS_ID_RE.test(id)) {
    throw new CanvasError(400, 'Invalid canvas id');
  }
  return id;
}

export function validateTitle(title, fallbackId) {
  if (title === undefined || title === null) return fallbackId;
  if (typeof title !== 'string') throw new CanvasError(400, 'Invalid canvas title');
  if (/[\x00-\x1f\x7f]/.test(title)) throw new CanvasError(400, 'Canvas title must not contain control characters');
  const trimmed = title.trim();
  if (!trimmed) return fallbackId;
  if (trimmed.length > MAX_TITLE_LENGTH) throw new CanvasError(400, 'Canvas title is too long');
  return trimmed;
}

export function validateHtml(html) {
  if (typeof html !== 'string') throw new CanvasError(400, 'Canvas html must be a string');
  if (Buffer.byteLength(html, 'utf8') > MAX_RENDER_HTML_BYTES) {
    throw new CanvasError(413, 'Canvas html exceeds 256 KiB limit');
  }
  return html;
}

export function measureJsonDepth(value, currentDepth = 0, depthLimit = MAX_DATA_DEPTH) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return currentDepth;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new CanvasError(400, 'Canvas data must be valid JSON');
    return currentDepth;
  }
  if (typeof value !== 'object') throw new CanvasError(400, 'Canvas data must be valid JSON');
  const nextDepth = currentDepth + 1;
  if (nextDepth > depthLimit) {
    throw new CanvasError(400, `Canvas data exceeds maximum depth of ${depthLimit}`);
  }
  let maxDepth = nextDepth;
  if (Array.isArray(value)) {
    for (const item of value) {
      const childDepth = measureJsonDepth(item, nextDepth, depthLimit);
      if (childDepth > maxDepth) maxDepth = childDepth;
    }
    return maxDepth;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    throw new CanvasError(400, 'Canvas data must be plain JSON');
  }
  for (const key of Object.keys(value)) {
    const childDepth = measureJsonDepth(value[key], nextDepth, depthLimit);
    if (childDepth > maxDepth) maxDepth = childDepth;
  }
  return maxDepth;
}

export function validateCanvasData(data) {
  if (data === undefined) throw new CanvasError(400, 'Canvas data is required');
  measureJsonDepth(data, 0);
  let serialized;
  try { serialized = JSON.stringify(data); }
  catch { throw new CanvasError(400, 'Canvas data must be serializable JSON'); }
  if (typeof serialized !== 'string') throw new CanvasError(400, 'Canvas data must be valid JSON');
  if (Buffer.byteLength(serialized, 'utf8') > MAX_SET_DATA_BYTES) {
    throw new CanvasError(413, 'Canvas data exceeds 64 KiB limit');
  }
  return JSON.parse(serialized);
}

export class TokenBucket {
  constructor({
    burst = RATE_LIMIT_BURST,
    opsPerWindow = RATE_LIMIT_OPS_PER_WINDOW,
    windowMs = RATE_LIMIT_WINDOW_MS,
    now = Date.now,
  } = {}) {
    this.burst = burst;
    this.refillPerMs = opsPerWindow / windowMs;
    this.now = now;
    this.tokens = burst;
    this.lastRefillMs = now();
  }

  consume() {
    const ts = this.now();
    const elapsed = Math.max(0, ts - this.lastRefillMs);
    if (elapsed > 0) {
      this.tokens = Math.min(this.burst, this.tokens + elapsed * this.refillPerMs);
      this.lastRefillMs = ts;
    }
    if (this.tokens >= 1) {
      this.tokens -= 1;
      return { ok: true };
    }
    const waitMs = (1 - this.tokens) / this.refillPerMs;
    return { ok: false, retryAfterSec: Math.max(1, Math.ceil(waitMs / 1000)) };
  }
}

function cloneCanvas(record) {
  return {
    id: record.id,
    title: record.title,
    html: record.html,
    data: record.data === null ? null : structuredClone(record.data),
    pinned: record.pinned,
    htmlRevision: record.htmlRevision,
    dataRevision: record.dataRevision,
    revision: record.revision,
    createdAtMs: record.createdAtMs,
    updatedAtMs: record.updatedAtMs,
    expiresAtMs: record.expiresAtMs,
  };
}

export class CanvasStore {
  constructor({
    stateDir,
    now = Date.now,
    ttlMs = CANVAS_TTL_MS,
    maxCanvases = MAX_OPEN_CANVASES,
    rateLimit = {},
    initialize = true,
  }) {
    if (!stateDir) throw new Error('CanvasStore requires stateDir');
    this.stateDir = stateDir;
    this.stateFile = canvasStatePath(stateDir);
    this.now = now;
    this.ttlMs = ttlMs;
    this.maxCanvases = maxCanvases;
    this.rateLimiter = new TokenBucket({ ...rateLimit, now });
    this.canvases = new Map();
    this.listeners = new Set();
    this.initialized = false;
    if (initialize) this.initialize();
  }

  initialize() {
    if (this.initialized) return;
    this.initialized = true;
    this.loadFromDisk();
  }

  loadFromDisk() {
    ensureStateDirectory(this.stateDir);
    try { lstatSync(this.stateFile); } catch (error) {
      if (error.code === 'ENOENT') return;
      throw new PrivateStateError('canvas_state_unreadable');
    }
    const raw = loadPrivateFile(this.stateFile, {
      label: 'canvas state',
      exactMode: 0o600,
      requireOwner: true,
    });
    let parsed;
    try { parsed = JSON.parse(raw); }
    catch { return; }
    const entries = Array.isArray(parsed?.canvases) ? parsed.canvases : [];
    const ts = this.now();
    let changed = false;
    for (const item of entries) {
      if (this.canvases.size >= this.maxCanvases) {
        changed = true;
        break;
      }
      try {
        const id = validateCanvasId(item?.id);
        const html = validateHtml(item?.html);
        const title = validateTitle(item?.title, id);
        const data = item?.data === undefined || item?.data === null ? null : validateCanvasData(item.data);
        const pinned = item?.pinned === true;
        const createdAtMs = Number.isFinite(item?.createdAtMs) ? item.createdAtMs : ts;
        const updatedAtMs = Number.isFinite(item?.updatedAtMs) ? item.updatedAtMs : createdAtMs;
        const expiresAtMs = Number.isFinite(item?.expiresAtMs) ? item.expiresAtMs : updatedAtMs + this.ttlMs;
        if (expiresAtMs <= ts) {
          changed = true;
          continue;
        }
        const htmlRevision = Number.isInteger(item?.htmlRevision) && item.htmlRevision >= 1 ? item.htmlRevision : 1;
        const dataRevision = Number.isInteger(item?.dataRevision) && item.dataRevision >= 0 ? item.dataRevision : 0;
        const revision = Number.isInteger(item?.revision) && item.revision >= 1 ? item.revision : 1;
        this.canvases.set(id, {
          id, title, html, data, pinned, htmlRevision, dataRevision, revision,
          createdAtMs, updatedAtMs, expiresAtMs,
        });
      } catch {
        changed = true;
      }
    }
    if (changed) this.persist();
  }

  persist() {
    writePrivateJson(this.stateFile, {
      version: 1,
      canvases: [...this.canvases.values()],
    });
  }

  emit(event, data) {
    for (const listener of this.listeners) {
      try { listener({ event, data }); } catch {}
    }
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  pruneExpired() {
    const ts = this.now();
    const expired = [];
    for (const [id, record] of this.canvases) {
      if (record.expiresAtMs <= ts) expired.push(id);
    }
    if (expired.length === 0) return expired;
    for (const id of expired) this.canvases.delete(id);
    this.persist();
    for (const id of expired) this.emit('close', { id });
    return expired;
  }

  checkRateLimit() {
    const result = this.rateLimiter.consume();
    if (!result.ok) {
      throw new CanvasError(429, 'Canvas write rate limit exceeded', { retryAfterSec: result.retryAfterSec });
    }
  }

  list() {
    this.pruneExpired();
    return [...this.canvases.values()].map(cloneCanvas);
  }

  get(id) {
    this.pruneExpired();
    if (!CANVAS_ID_RE.test(id)) return null;
    const record = this.canvases.get(id);
    return record ? cloneCanvas(record) : null;
  }

  render({ id, html, title, pinned, data } = {}) {
    this.checkRateLimit();
    const validId = validateCanvasId(id);
    const validHtml = validateHtml(html);
    if (pinned !== undefined && typeof pinned !== 'boolean') {
      throw new CanvasError(400, 'Canvas pinned must be a boolean');
    }
    const existing = this.canvases.get(validId);
    const validTitle = title === undefined && existing ? existing.title : validateTitle(title, validId);
    const validData = data === undefined
      ? (existing ? existing.data : null)
      : validateCanvasData(data);

    this.pruneExpired();
    const ts = this.now();
    let evicted = null;

    if (!this.canvases.has(validId) && this.canvases.size >= this.maxCanvases) {
      let victim = null;
      for (const candidate of this.canvases.values()) {
        if (candidate.pinned) continue;
        if (!victim
            || candidate.updatedAtMs < victim.updatedAtMs
            || (candidate.updatedAtMs === victim.updatedAtMs && candidate.createdAtMs < victim.createdAtMs)) {
          victim = candidate;
        }
      }
      if (!victim) {
        throw new CanvasError(409, 'Maximum pinned canvases reached');
      }
      this.canvases.delete(victim.id);
      evicted = victim.id;
    }

    const current = this.canvases.get(validId);
    const record = current
      ? {
          ...current,
          title: validTitle,
          html: validHtml,
          data: validData,
          pinned: pinned === undefined ? current.pinned : pinned,
          htmlRevision: current.htmlRevision + 1,
          dataRevision: data === undefined ? current.dataRevision : current.dataRevision + 1,
          revision: current.revision + 1,
          updatedAtMs: ts,
          expiresAtMs: ts + this.ttlMs,
        }
      : {
          id: validId,
          title: validTitle,
          html: validHtml,
          data: validData,
          pinned: pinned === true,
          htmlRevision: 1,
          dataRevision: data === undefined ? 0 : 1,
          revision: 1,
          createdAtMs: ts,
          updatedAtMs: ts,
          expiresAtMs: ts + this.ttlMs,
        };

    this.canvases.set(validId, record);
    this.persist();
    const snapshot = cloneCanvas(record);
    this.emit('render', { canvas: snapshot, evicted });
    return { canvas: snapshot, evicted };
  }

  setData({ id, data } = {}) {
    this.checkRateLimit();
    const validId = validateCanvasId(id);
    const validData = validateCanvasData(data);
    this.pruneExpired();
    const current = this.canvases.get(validId);
    if (!current) throw new CanvasError(404, 'Canvas not found');
    const ts = this.now();
    current.data = validData;
    current.dataRevision += 1;
    current.revision += 1;
    current.updatedAtMs = ts;
    current.expiresAtMs = ts + this.ttlMs;
    this.persist();
    const snapshot = cloneCanvas(current);
    this.emit('set-data', {
      id: snapshot.id,
      data: snapshot.data,
      dataRevision: snapshot.dataRevision,
      revision: snapshot.revision,
      updatedAtMs: snapshot.updatedAtMs,
      expiresAtMs: snapshot.expiresAtMs,
    });
    return { canvas: snapshot };
  }

  close({ id } = {}) {
    this.checkRateLimit();
    const validId = validateCanvasId(id);
    this.pruneExpired();
    if (!this.canvases.delete(validId)) {
      throw new CanvasError(404, 'Canvas not found');
    }
    this.persist();
    this.emit('close', { id: validId });
    return { id: validId, closed: true };
  }
}

async function readJsonBody(req, maxBytes) {
  if (Number(req.headers['content-length']) > maxBytes) {
    req.resume();
    throw new CanvasError(413, 'Request body too large');
  }
  const chunks = [];
  let size = 0;
  await new Promise((resolve, reject) => {
    req.on('data', chunk => {
      size += chunk.length;
      if (size > maxBytes) {
        chunks.length = 0;
        reject(new CanvasError(413, 'Request body too large'));
      } else {
        chunks.push(chunk);
      }
    });
    req.once('end', resolve);
    req.once('error', () => reject(new CanvasError(400, 'Invalid request body')));
    req.once('aborted', () => reject(new CanvasError(400, 'Invalid request body')));
  });
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    return parsed;
  } catch {
    throw new CanvasError(400, 'Invalid JSON body');
  }
}

function sendJson(res, status, body, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

function writeSse(res, event, data) {
  if (res.destroyed || res.writableEnded) return;
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

export function createCanvasHandler({
  store,
  canvasToken,
  authorizeClient,
  actionSink = undefined,
  authorizeInternal = authorizeInternalCanvas,
  maxSseClients = 16,
  heartbeatMs = 25_000,
}) {
  const actions = createCanvasActions({ store, sink: actionSink, now: store.now, emit: data => store.emit('action-status', data) });
  const streams = new Set();
  let heartbeatTimer = null;

  function ensureHeartbeat() {
    if (heartbeatTimer || streams.size === 0 || heartbeatMs <= 0) return;
    heartbeatTimer = setInterval(() => {
      for (const res of [...streams]) {
        if (res.destroyed || res.writableEnded) {
          streams.delete(res);
          continue;
        }
        try { res.write(': ping\n\n'); } catch { streams.delete(res); }
      }
      if (streams.size === 0) stopHeartbeat();
    }, heartbeatMs);
    heartbeatTimer.unref?.();
  }

  function stopHeartbeat() {
    if (!heartbeatTimer) return;
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }

  const unsubscribeStore = store.subscribe(({ event, data }) => {
    for (const res of [...streams]) {
      if (res.destroyed || res.writableEnded) {
        streams.delete(res);
        continue;
      }
      try { writeSse(res, event, data); } catch { streams.delete(res); }
    }
  });

  function closeAllStreams() {
    unsubscribeStore();
    stopHeartbeat();
    for (const res of [...streams]) {
      streams.delete(res);
      try { if (!res.destroyed && !res.writableEnded) res.end(); } catch {}
    }
  }

  async function handleRequest(req, res, pathname) {
    const isInternal = pathname === '/internal/canvas' || pathname.startsWith('/internal/canvas/');
    const isClient = pathname === '/api/canvas' || pathname.startsWith('/api/canvas/');
    const actionMatch = pathname.match(/^\/api\/canvas\/([^/]+)\/action$/);
    if (!isInternal && !isClient) return false;

    try {
      if (isInternal) {
        if (!authorizeInternal(req, canvasToken).ok) {
          req.resume();
          sendJson(res, 403, { error: 'forbidden' });
          return true;
        }
        if (pathname === '/internal/canvas') {
          if (req.method !== 'GET') {
            req.resume();
            sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET' });
            return true;
          }
          req.resume();
          sendJson(res, 200, { ok: true, canvases: store.list() });
          return true;
        }
        const routes = {
          '/internal/canvas/render': { maxBytes: MAX_RENDER_BODY_BYTES, run: body => store.render(body) },
          '/internal/canvas/set-data': { maxBytes: MAX_SET_DATA_BODY_BYTES, run: body => store.setData(body) },
          '/internal/canvas/close': { maxBytes: MAX_CLOSE_BODY_BYTES, run: body => store.close(body) },
          '/internal/canvas/action-status': { maxBytes: 1024, run: body => actions.updateStatus(body) },
        };
        if (!Object.hasOwn(routes, pathname)) {
          req.resume();
          sendJson(res, 404, { error: 'Not found' });
          return true;
        }
        if (req.method !== 'POST') {
          req.resume();
          sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'POST' });
          return true;
        }
        const route = routes[pathname];
        const body = await readJsonBody(req, route.maxBytes);
        const result = route.run(body);
        sendJson(res, 200, { ok: true, ...result });
        return true;
      }

      if (!authorizeClient || !(await authorizeClient(req)).ok) {
        req.resume();
        sendJson(res, 403, { error: 'forbidden' });
        return true;
      }
      if (actionMatch) {
        if (req.method !== 'POST') {
          req.resume();
          sendJson(res, 405, { ok: false, error: 'Method not allowed', reason: 'method_not_allowed' }, { Allow: 'POST' });
          return true;
        }
        const body = await readJsonBody(req, 8 * 1024);
        const result = await actions.submit(actionMatch[1], body);
        sendJson(res, 200, { ok: true, ...result });
        return true;
      }
      if (pathname !== '/api/canvas' && pathname !== '/api/canvas/events') {
        req.resume();
        sendJson(res, 404, { error: 'Not found' });
        return true;
      }
      if (req.method !== 'GET') {
        req.resume();
        sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET' });
        return true;
      }
      req.resume();

      if (pathname === '/api/canvas') {
        sendJson(res, 200, { ok: true, canvases: store.list() });
        return true;
      }

      if (streams.size >= maxSseClients) {
        sendJson(res, 503, { error: 'Too many canvas event streams' });
        return true;
      }
      res.socket?.setTimeout?.(0);
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
        'X-Content-Type-Options': 'nosniff',
        'X-Accel-Buffering': 'no',
      });
      res.flushHeaders?.();
      streams.add(res);
      ensureHeartbeat();
      const cleanup = () => {
        streams.delete(res);
        if (streams.size === 0) stopHeartbeat();
      };
      res.once('close', cleanup);
      res.once('error', cleanup);
      writeSse(res, 'snapshot', { canvases: store.list() });
      return true;
    } catch (error) {
      if (res.destroyed || res.writableEnded) return true;
      if (error instanceof CanvasError) {
        const extra = error.status === 429 && error.retryAfterSec
          ? { 'Retry-After': String(error.retryAfterSec) } : {};
        sendJson(res, error.status, { ok: false, error: error.message, reason: error.reason ?? 'invalid_request' }, extra);
      } else {
        sendJson(res, 500, { error: 'Internal server error' });
      }
      return true;
    }
  }

  return Object.freeze({ handleRequest, closeAllStreams });
}
