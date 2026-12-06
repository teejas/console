import { lstatSync } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import path from 'node:path';
import { authorizeInternalHook } from './auth.ts';
import { createCanvasActions } from './canvas-actions.mjs';
import { loadPrivateFile } from './config.mjs';
import { ensureStateDirectory, PrivateStateError, writePrivateJson, writePrivateText } from './private-state.ts';

export const CANVAS_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
export const MAX_RENDER_HTML_BYTES = 256 * 1024;
export const MAX_SET_DATA_BYTES = 64 * 1024;
export const MAX_MANIFEST_BYTES = 64 * 1024;
export const MAX_MANIFEST_PAGES = 200;
export const MAX_MANIFEST_SLUG_LENGTH = 120;
export const MAX_MANIFEST_PAGE_TITLE_LENGTH = 200;
export const MAX_DATA_DEPTH = 10;
export const MAX_OPEN_CANVASES = 8;
export const CANVAS_TTL_MS = 24 * 60 * 60 * 1000;
export const RATE_LIMIT_WINDOW_MS = 10_000;
export const RATE_LIMIT_OPS_PER_WINDOW = 10;
export const RATE_LIMIT_BURST = 20;
export const STATE_RATE_LIMIT_OPS_PER_WINDOW = 50;
export const STATE_RATE_LIMIT_BURST = 20;
export const MAX_TITLE_LENGTH = 120;
export const NAVIGATION_DELIVERY_TTL_MS = 3000;

const MAX_RENDER_BODY_BYTES = 448 * 1024;
const MAX_SET_DATA_BODY_BYTES = 80 * 1024;
const MAX_CLOSE_BODY_BYTES = 4 * 1024;
const MAX_STATE_BODY_BYTES = 2 * 1024;
const MANIFEST_SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/;
const MANIFEST_TOP_KEYS = new Set(['version', 'kind', 'title', 'pages']);
const MANIFEST_PAGE_KEYS = new Set(['index', 'slug', 'title', 'narration', 'facts']);
const STATE_KEYS = new Set(['id', 'htmlRevision', 'page', 'navSeq', 'autoNarrate']);
const DISALLOWED_PROSE_CTRL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;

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

export function measureJsonDepth(value, currentDepth = 0, depthLimit = MAX_DATA_DEPTH, label = 'Canvas data') {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return currentDepth;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new CanvasError(400, `${label} must be valid JSON`);
    return currentDepth;
  }
  if (typeof value !== 'object') throw new CanvasError(400, `${label} must be valid JSON`);
  const nextDepth = currentDepth + 1;
  if (nextDepth > depthLimit) {
    throw new CanvasError(400, `${label} exceeds maximum depth of ${depthLimit}`);
  }
  let maxDepth = nextDepth;
  if (Array.isArray(value)) {
    for (const item of value) {
      const childDepth = measureJsonDepth(item, nextDepth, depthLimit, label);
      if (childDepth > maxDepth) maxDepth = childDepth;
    }
    return maxDepth;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    throw new CanvasError(400, `${label} must be plain JSON`);
  }
  for (const key of Object.keys(value)) {
    const childDepth = measureJsonDepth(value[key], nextDepth, depthLimit, label);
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

function isTagBoundary(lower, index) {
  if (index >= lower.length) return false;
  const ch = lower.charCodeAt(index);
  return ch <= 32 || ch === 62 || ch === 47;
}

function findClosingTag(lower, closePrefix, fromIndex) {
  const openEnd = lower.indexOf('>', fromIndex);
  if (openEnd === -1) return -1;
  let pos = openEnd + 1;
  const prefixLen = closePrefix.length;
  while (pos < lower.length) {
    const idx = lower.indexOf(closePrefix, pos);
    if (idx === -1) return -1;
    const after = idx + prefixLen;
    if (after < lower.length) {
      const ch = lower.charCodeAt(after);
      if (ch === 62) return after + 1;
      if (ch <= 32 || ch === 47) {
        const gt = lower.indexOf('>', after);
        return gt === -1 ? -1 : gt + 1;
      }
    }
    pos = after;
  }
  return -1;
}

function scanInputTag(html, lower, start) {
  const len = html.length;
  if (html.indexOf('>', start) === -1) return { closed: false, nextIndex: len, typeVal: null, classVal: null };
  let i = start;
  let typeVal = null;
  let classVal = null;
  while (i < len) {
    while (i < len) {
      const ch = html.charCodeAt(i);
      if (ch <= 32 || ch === 47) i += 1;
      else break;
    }
    if (i >= len) return { closed: false, nextIndex: len, typeVal, classVal };
    if (html.charCodeAt(i) === 62) return { closed: true, nextIndex: i + 1, typeVal, classVal };

    const nameStart = i;
    while (i < len) {
      const ch = html.charCodeAt(i);
      if (ch <= 32 || ch === 61 || ch === 62 || ch === 47 || ch === 34 || ch === 39) break;
      i += 1;
    }
    const nameEnd = i;
    if (nameEnd === nameStart) {
      i += 1;
      continue;
    }

    while (i < len && html.charCodeAt(i) <= 32) i += 1;
    if (i < len && html.charCodeAt(i) === 61) {
      i += 1;
      while (i < len && html.charCodeAt(i) <= 32) i += 1;
      let value = '';
      if (i < len && (html.charCodeAt(i) === 34 || html.charCodeAt(i) === 39)) {
        const quote = html[i];
        i += 1;
        const closeQ = html.indexOf(quote, i);
        if (closeQ === -1) return { closed: false, nextIndex: len, typeVal, classVal };
        value = html.slice(i, closeQ);
        i = closeQ + 1;
      } else {
        const valStart = i;
        while (i < len && html.charCodeAt(i) > 32 && html.charCodeAt(i) !== 62) i += 1;
        value = html.slice(valStart, i);
      }
      const nameLen = nameEnd - nameStart;
      if (nameLen === 4 && typeVal === null && lower.slice(nameStart, nameEnd) === 'type') typeVal = value;
      else if (nameLen === 5 && classVal === null && lower.slice(nameStart, nameEnd) === 'class') classVal = value;
    }
  }
  return { closed: false, nextIndex: len, typeVal, classVal };
}

export function countWalkthroughRadios(html) {
  if (typeof html !== 'string' || !html) return 0;
  const lower = html.toLowerCase();
  const len = html.length;
  let count = 0;
  let i = 0;
  while (i < len) {
    const lt = lower.indexOf('<', i);
    if (lt === -1) break;
    if (lower.startsWith('<!--', lt)) {
      const close = lower.indexOf('-->', lt + 4);
      if (close === -1) break;
      i = close + 3;
      continue;
    }
    if (lower.startsWith('<script', lt) && isTagBoundary(lower, lt + 7)) {
      const close = findClosingTag(lower, '</script', lt + 7);
      if (close === -1) break;
      i = close;
      continue;
    }
    if (lower.startsWith('<style', lt) && isTagBoundary(lower, lt + 6)) {
      const close = findClosingTag(lower, '</style', lt + 6);
      if (close === -1) break;
      i = close;
      continue;
    }
    if (lower.startsWith('<input', lt) && isTagBoundary(lower, lt + 6)) {
      const parsed = scanInputTag(html, lower, lt + 6);
      if (!parsed.closed) break;
      if (parsed.typeVal !== null && parsed.typeVal.trim().toLowerCase() === 'radio'
          && parsed.classVal !== null && parsed.classVal.trim().split(/\s+/).includes('pg-r')) {
        count += 1;
      }
      i = parsed.nextIndex;
      continue;
    }
    i = lt + 1;
  }
  return count;
}

export function validateManifest(manifest, html = undefined) {
  if (manifest === undefined) throw new CanvasError(400, 'Canvas manifest is required');
  measureJsonDepth(manifest, 0, MAX_DATA_DEPTH, 'Canvas manifest');
  let serialized;
  try { serialized = JSON.stringify(manifest); }
  catch { throw new CanvasError(400, 'Canvas manifest must be serializable JSON'); }
  if (typeof serialized !== 'string') throw new CanvasError(400, 'Canvas manifest must be valid JSON');
  if (Buffer.byteLength(serialized, 'utf8') > MAX_MANIFEST_BYTES) {
    throw new CanvasError(413, 'Canvas manifest exceeds 64 KiB limit');
  }
  const parsed = JSON.parse(serialized);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CanvasError(400, 'Canvas manifest must be a JSON object');
  }
  for (const key of Object.keys(parsed)) {
    if (!MANIFEST_TOP_KEYS.has(key)) {
      throw new CanvasError(400, `Unknown canvas manifest field: ${key}`);
    }
  }
  if (parsed.version !== 1) {
    throw new CanvasError(400, 'Canvas manifest version must be 1');
  }
  if (parsed.kind !== 'walkthrough') {
    throw new CanvasError(400, 'Canvas manifest kind must be walkthrough');
  }
  let manifestTitle;
  if (parsed.title !== undefined) {
    if (typeof parsed.title !== 'string') throw new CanvasError(400, 'Canvas manifest title must be a string');
    if (/[\x00-\x1f\x7f]/.test(parsed.title)) {
      throw new CanvasError(400, 'Canvas manifest title must not contain control characters');
    }
    const trimmed = parsed.title.trim();
    if (!trimmed || trimmed.length > MAX_TITLE_LENGTH) {
      throw new CanvasError(400, 'Invalid canvas manifest title');
    }
    manifestTitle = trimmed;
  }
  if (!Array.isArray(parsed.pages) || parsed.pages.length < 1 || parsed.pages.length > MAX_MANIFEST_PAGES) {
    throw new CanvasError(400, `Canvas manifest pages must contain 1 to ${MAX_MANIFEST_PAGES} entries`);
  }
  const normalizedPages = [];
  for (let i = 0; i < parsed.pages.length; i++) {
    const page = parsed.pages[i];
    if (!page || typeof page !== 'object' || Array.isArray(page)) {
      throw new CanvasError(400, `Invalid manifest page at index ${i}`);
    }
    for (const key of Object.keys(page)) {
      if (!MANIFEST_PAGE_KEYS.has(key)) {
        throw new CanvasError(400, `Unknown manifest page field: ${key}`);
      }
    }
    if (!Number.isInteger(page.index) || page.index !== i + 1) {
      throw new CanvasError(400, `Manifest page index must be sequential starting at 1 (expected ${i + 1})`);
    }
    if (typeof page.slug !== 'string' || page.slug.length > MAX_MANIFEST_SLUG_LENGTH
        || !MANIFEST_SLUG_RE.test(page.slug) || page.slug.includes('..')) {
      throw new CanvasError(400, `Invalid manifest page slug at page ${i + 1}`);
    }
    if (typeof page.title !== 'string' || /[\x00-\x1f\x7f]/.test(page.title)) {
      throw new CanvasError(400, `Invalid manifest page title at page ${i + 1}`);
    }
    const pageTitle = page.title.trim();
    if (!pageTitle || pageTitle.length > MAX_MANIFEST_PAGE_TITLE_LENGTH) {
      throw new CanvasError(400, `Invalid manifest page title at page ${i + 1}`);
    }
    if (typeof page.narration !== 'string' || DISALLOWED_PROSE_CTRL_RE.test(page.narration)) {
      throw new CanvasError(400, `Invalid manifest page narration at page ${i + 1}`);
    }
    if (!Array.isArray(page.facts)) {
      throw new CanvasError(400, `Manifest page facts must be an array at page ${i + 1}`);
    }
    const facts = [];
    for (const fact of page.facts) {
      if (typeof fact !== 'string' || DISALLOWED_PROSE_CTRL_RE.test(fact)) {
        throw new CanvasError(400, `Invalid manifest page fact at page ${i + 1}`);
      }
      const trimmedFact = fact.trim();
      if (!trimmedFact) {
        throw new CanvasError(400, `Manifest page facts must not contain empty strings at page ${i + 1}`);
      }
      facts.push(trimmedFact);
    }
    normalizedPages.push({
      index: page.index,
      slug: page.slug,
      title: pageTitle,
      narration: page.narration.trim(),
      facts,
    });
  }
  if (typeof html === 'string') {
    const radioCount = countWalkthroughRadios(html);
    if (radioCount > 0 && radioCount !== normalizedPages.length) {
      throw new CanvasError(
        400,
        `Canvas manifest page count (${normalizedPages.length}) does not match HTML radio count (${radioCount})`,
      );
    }
  }
  return {
    version: 1,
    kind: 'walkthrough',
    ...(manifestTitle !== undefined ? { title: manifestTitle } : {}),
    pages: normalizedPages,
  };
}

export function validateCanvasState(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new CanvasError(400, 'Invalid canvas state');
  }
  const proto = Object.getPrototypeOf(body);
  if (proto !== Object.prototype && proto !== null) {
    throw new CanvasError(400, 'Invalid canvas state');
  }
  for (const key of Object.keys(body)) {
    if (!STATE_KEYS.has(key)) throw new CanvasError(400, `Unknown canvas state field: ${key}`);
  }
  const autoNarrate = body.autoNarrate === undefined ? false : body.autoNarrate;
  if (typeof autoNarrate !== 'boolean') {
    throw new CanvasError(400, 'Canvas state autoNarrate must be a boolean');
  }
  if (body.id === null) {
    if ((body.htmlRevision !== undefined && body.htmlRevision !== null)
        || (body.page !== undefined && body.page !== null)
        || (body.navSeq !== undefined && body.navSeq !== null)) {
      throw new CanvasError(400, 'Cleared canvas state must not include revision, page, or navSeq');
    }
    return { id: null, htmlRevision: null, page: null, navSeq: null, autoNarrate: false };
  }
  const id = validateCanvasId(body.id);
  if (!Number.isSafeInteger(body.htmlRevision) || body.htmlRevision < 1) {
    throw new CanvasError(400, 'Invalid canvas state htmlRevision');
  }
  const page = body.page === undefined ? null : body.page;
  if (page !== null && (!Number.isSafeInteger(page) || page < 1 || page > MAX_MANIFEST_PAGES)) {
    throw new CanvasError(400, 'Invalid canvas state page');
  }
  const navSeq = body.navSeq === undefined ? null : body.navSeq;
  if (navSeq !== null && (!Number.isSafeInteger(navSeq) || navSeq < 0)) {
    throw new CanvasError(400, 'Invalid canvas state navSeq');
  }
  return { id, htmlRevision: body.htmlRevision, page, navSeq, autoNarrate };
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

export const ALLOWED_INTERACTION_TYPES = Object.freeze(['chess.move']);
export const ALLOWED_INTERACTION_MODES = Object.freeze(['single_pending']);
const INTERACTION_TYPE_SET = new Set(ALLOWED_INTERACTION_TYPES);
const INTERACTION_MODE_SET = new Set(ALLOWED_INTERACTION_MODES);

export function validateCanvasInteractions(input) {
  if (input === undefined || input === null) return null;
  if (typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).some(key => !['enabled', 'allowedTypes', 'mode'].includes(key))) {
    throw new CanvasError(400, 'Invalid canvas interactions metadata');
  }
  if (typeof input.enabled !== 'boolean') {
    throw new CanvasError(400, 'Canvas interactions enabled must be a boolean');
  }
  if (!input.enabled) return null;
  if (!Array.isArray(input.allowedTypes) || input.allowedTypes.length === 0 || input.allowedTypes.length > 8) {
    throw new CanvasError(400, 'Canvas interactions allowedTypes must be a non-empty list');
  }
  const seen = new Set();
  const allowedTypes = [];
  for (const type of input.allowedTypes) {
    if (typeof type !== 'string' || !INTERACTION_TYPE_SET.has(type) || seen.has(type)) {
      throw new CanvasError(400, 'Invalid canvas interaction type');
    }
    seen.add(type);
    allowedTypes.push(type);
  }
  const mode = input.mode === undefined ? 'single_pending' : input.mode;
  if (typeof mode !== 'string' || !INTERACTION_MODE_SET.has(mode)) {
    throw new CanvasError(400, 'Invalid canvas interaction mode');
  }
  return { enabled: true, allowedTypes, mode };
}

function cloneCanvas(record) {
  const hasManifest = record.manifest !== null && record.manifestHtmlRevision === record.htmlRevision;
  const hasInteractions = Boolean(record.interactions && record.interactionsHtmlRevision === record.htmlRevision);
  return {
    id: record.id,
    instanceId: record.instanceId,
    title: record.title,
    html: record.html,
    data: record.data === null ? null : structuredClone(record.data),
    pinned: record.pinned,
    htmlRevision: record.htmlRevision,
    dataRevision: record.dataRevision,
    revision: record.revision,
    hasManifest,
    pageCount: hasManifest ? record.manifest.pages.length : 0,
    interactions: hasInteractions
      ? { enabled: true, allowedTypes: [...record.interactions.allowedTypes], mode: record.interactions.mode }
      : null,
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
    stateRateLimit = {},
    telemetry = null,
    initialize = true,
  }) {
    if (!stateDir) throw new Error('CanvasStore requires stateDir');
    this.stateDir = stateDir;
    this.stateFile = canvasStatePath(stateDir);
    this.now = now;
    this.ttlMs = ttlMs;
    this.maxCanvases = maxCanvases;
    this.telemetry = telemetry;
    this.rateLimiter = new TokenBucket({ ...rateLimit, now });
    this.stateRateLimiter = new TokenBucket({
      burst: STATE_RATE_LIMIT_BURST,
      opsPerWindow: STATE_RATE_LIMIT_OPS_PER_WINDOW,
      windowMs: RATE_LIMIT_WINDOW_MS,
      ...stateRateLimit,
      now,
    });
    this.canvases = new Map();
    this.listeners = new Set();
    this.stateListeners = new Set();
    this.views = new Map();
    this.navigationSeq = 0;
    this.navigations = new Map();
    this.uiState = {
      activeCanvasId: null,
      htmlRevision: null,
      page: null,
      navSeq: null,
      autoNarrate: false,
      updatedAtMs: 0,
    };
    this.initialized = false;
    this.initListeners = new Set();
    if (initialize) this.initialize();
  }

  onInitialized(listener) {
    if (typeof listener !== 'function') return () => {};
    if (this.initialized) {
      try { listener(); } catch {}
      return () => {};
    }
    this.initListeners.add(listener);
    return () => { this.initListeners.delete(listener); };
  }

  initialize() {
    if (this.initialized) return;
    this.initialized = true;
    this.loadFromDisk();
    for (const listener of [...this.initListeners]) {
      try { listener(); } catch {}
    }
    this.initListeners.clear();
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
    this.navigationSeq = Number.isSafeInteger(parsed?.navigationSeq) && parsed.navigationSeq >= 0 ? parsed.navigationSeq : 0;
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
        let manifest = null;
        let manifestHtmlRevision = null;
        if (item?.manifest !== undefined && item?.manifest !== null) {
          if (item?.manifestHtmlRevision !== htmlRevision) {
            changed = true;
          } else {
            try {
              manifest = validateManifest(item.manifest, html);
              manifestHtmlRevision = htmlRevision;
            } catch {
              changed = true;
            }
          }
        } else if (item?.manifestHtmlRevision !== undefined && item?.manifestHtmlRevision !== null) {
          changed = true;
        }
        let interactions = null;
        let interactionsHtmlRevision = null;
        if (item?.interactions !== undefined && item?.interactions !== null) {
          if (item?.interactionsHtmlRevision !== htmlRevision) {
            changed = true;
          } else {
            try {
              interactions = validateCanvasInteractions(item.interactions);
              interactionsHtmlRevision = interactions ? htmlRevision : null;
            } catch {
              changed = true;
            }
          }
        } else if (item?.interactionsHtmlRevision !== undefined && item?.interactionsHtmlRevision !== null) {
          changed = true;
        }
        const instanceId = typeof item.instanceId === 'string'
          && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(item.instanceId)
          ? item.instanceId : randomUUID();
        if (instanceId !== item.instanceId) changed = true;
        this.canvases.set(id, {
          id, instanceId, title, html, data, pinned, htmlRevision, dataRevision, revision,
          manifest, manifestHtmlRevision,
          interactions, interactionsHtmlRevision,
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
      navigationSeq: this.navigationSeq,
      canvases: [...this.canvases.values()],
    });
  }

  emit(event, data) {
    this.telemetry?.log?.(`canvas.${event.replace(/-/g, '_')}`, { 'queue.depth': this.canvases.size });
    for (const listener of this.listeners) {
      try { listener({ event, data }); } catch {}
    }
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  subscribeState(listener) {
    this.stateListeners.add(listener);
    return () => { this.stateListeners.delete(listener); };
  }

  notifyState() {
    const snapshot = this.getUiState();
    for (const listener of this.stateListeners) {
      try { listener(snapshot); } catch {}
    }
  }

  getUiState() {
    return { ...this.uiState };
  }

  clearUiState(ts = this.now()) {
    if (this.uiState.activeCanvasId === null && this.uiState.htmlRevision === null
        && this.uiState.page === null && this.uiState.navSeq === null && this.uiState.autoNarrate === false) {
      return;
    }
    this.uiState = {
      activeCanvasId: null,
      htmlRevision: null,
      page: null,
      navSeq: null,
      autoNarrate: false,
      updatedAtMs: ts,
    };
    this.notifyState();
  }

  /**
   * @param {{ id?: any, htmlRevision?: any, page?: any, navSeq?: any, autoNarrate?: any }} [body]
   */
  updateState(body = {}) {
    this.checkStateRateLimit();
    const valid = validateCanvasState(body);
    this.pruneExpired();
    const ts = this.now();
    this.pruneNavigations();
    if (valid.id === null) {
      this.navigations.clear();
      this.uiState = {
        activeCanvasId: null,
        htmlRevision: null,
        page: null,
        navSeq: null,
        autoNarrate: false,
        updatedAtMs: ts,
      };
      this.notifyState();
      return { ignored: false, state: this.getUiState() };
    }
    const record = this.canvases.get(valid.id);
    if (!record) throw new CanvasError(404, 'Canvas not found');
    if (record.htmlRevision !== valid.htmlRevision) {
      return { ignored: true, state: this.getUiState() };
    }
    const hasManifest = record.manifest !== null && record.manifestHtmlRevision === record.htmlRevision;
    if (valid.page !== null) {
      if (!hasManifest) throw new CanvasError(400, 'Canvas has no walkthrough manifest for page state');
      if (valid.page > record.manifest.pages.length) throw new CanvasError(400, 'Canvas page out of range');
    }
    const navigation = valid.navSeq === null ? null : this.navigations.get(valid.id);
    if (valid.navSeq !== null && (!navigation || navigation.htmlRevision !== valid.htmlRevision
        || navigation.navSeq !== valid.navSeq || navigation.page !== valid.page || navigation.acknowledged)) {
      return { ignored: true, state: this.getUiState() };
    }
    if (valid.navSeq === null) this.navigations.clear();
    if (navigation) navigation.acknowledged = true;
    this.uiState = {
      activeCanvasId: valid.id,
      htmlRevision: valid.htmlRevision,
      page: valid.page,
      navSeq: valid.navSeq,
      autoNarrate: valid.autoNarrate,
      updatedAtMs: ts,
    };
    this.notifyState();
    return { ignored: false, ...(navigation ? { acknowledged: true } : {}), state: this.getUiState() };
  }

  registerView() {
    const viewId = randomBytes(16).toString('hex');
    this.views.set(viewId, new Map());
    return viewId;
  }

  unregisterView(viewId) {
    this.views.delete(viewId);
    this.retireClosedNavigations();
  }

  clearOpenCanvas(id) {
    for (const open of this.views.values()) open.delete(id);
  }

  isCanvasOpen(id, htmlRevision) {
    return [...this.views.values()].some(open => open.has(id) && open.get(id) === htmlRevision);
  }

  retireClosedNavigations() {
    for (const [id, navigation] of this.navigations) {
      if (!this.isCanvasOpen(id, navigation.htmlRevision)) this.navigations.delete(id);
    }
  }

  /** @param {{ viewId?: any, canvases?: any }} [body] */
  updateOpenCanvases(body = {}) {
    this.checkStateRateLimit();
    if (!body || typeof body !== 'object' || Array.isArray(body)
        || Object.keys(body).some(key => key !== 'viewId' && key !== 'canvases')
        || typeof body.viewId !== 'string' || !/^[a-f0-9]{32}$/.test(body.viewId)
        || !Array.isArray(body.canvases) || body.canvases.length > MAX_OPEN_CANVASES) {
      throw new CanvasError(400, 'Invalid open canvas report');
    }
    if (!this.views.has(body.viewId)) throw new CanvasError(409, 'Canvas view is disconnected');
    const open = new Map(), seen = new Set();
    for (const item of body.canvases) {
      if (!item || typeof item !== 'object' || Array.isArray(item)
          || Object.keys(item).some(key => key !== 'id' && key !== 'htmlRevision')
          || !Number.isSafeInteger(item.htmlRevision) || item.htmlRevision < 1) {
        throw new CanvasError(400, 'Invalid open canvas metadata');
      }
      const id = validateCanvasId(item.id);
      if (seen.has(id)) throw new CanvasError(400, 'Duplicate open canvas');
      seen.add(id);
      const record = this.canvases.get(id);
      if (record && record.htmlRevision === item.htmlRevision) open.set(id, item.htmlRevision);
    }
    this.views.set(body.viewId, open);
    this.retireClosedNavigations();
    return { accepted: true };
  }

  pruneNavigations() {
    const ts = this.now();
    for (const [id, navigation] of this.navigations) {
      if (ts >= navigation.expiresAtMs) this.navigations.delete(id);
    }
  }

  getPendingNavigations() {
    this.pruneNavigations();
    return [...this.navigations.values()].filter(item => !item.acknowledged)
      .sort((a, b) => a.navSeq - b.navSeq)
      .map(({ id, htmlRevision, page, navSeq }) => ({ id, htmlRevision, page, navSeq }));
  }

  /** @param {{ id?: any, page?: any }} [body] */
  navigate(body = {}) {
    this.checkRateLimit();
    if (!body || typeof body !== 'object' || Array.isArray(body)
        || Object.keys(body).some(key => key !== 'id' && key !== 'page')) {
      throw new CanvasError(400, 'Invalid canvas navigation');
    }
    const id = validateCanvasId(body.id);
    const page = body.page;
    if (!Number.isSafeInteger(page) || page < 1 || page > MAX_MANIFEST_PAGES) {
      throw new CanvasError(400, 'Canvas page out of range');
    }
    this.pruneExpired();
    const record = this.canvases.get(id);
    if (!record) throw new CanvasError(404, 'Canvas not found. Re-render it in a connected desktop before navigating.');
    if (!record.manifest || record.manifestHtmlRevision !== record.htmlRevision) {
      throw new CanvasError(400, 'Canvas has no walkthrough manifest');
    }
    if (page > record.manifest.pages.length) throw new CanvasError(400, 'Canvas page out of range');
    if (!this.isCanvasOpen(id, record.htmlRevision)) {
      throw new CanvasError(409, 'Canvas is not open. Re-render it in a connected desktop before navigating.', { reason: 'not_open' });
    }
    if (this.navigationSeq === Number.MAX_SAFE_INTEGER) throw new CanvasError(409, 'Canvas navigation sequence exhausted');
    const navigation = { id, htmlRevision: record.htmlRevision, page, navSeq: ++this.navigationSeq };
    this.persist();
    this.navigations.clear();
    this.navigations.set(id, { ...navigation, acknowledged: false, expiresAtMs: this.now() + NAVIGATION_DELIVERY_TTL_MS });
    this.emit('navigate', navigation);
    return { navigation };
  }

  pruneExpired() {
    const ts = this.now();
    const expired = [];
    for (const [id, record] of this.canvases) {
      if (record.expiresAtMs <= ts) expired.push(id);
    }
    if (expired.length === 0) return expired;
    for (const id of expired) { this.canvases.delete(id); this.navigations.delete(id); this.clearOpenCanvas(id); }
    this.persist();
    if (this.uiState.activeCanvasId && expired.includes(this.uiState.activeCanvasId)) {
      this.clearUiState(ts);
    }
    for (const id of expired) this.emit('close', { id });
    return expired;
  }

  checkRateLimit() {
    const result = this.rateLimiter.consume();
    if (!result.ok) {
      throw new CanvasError(429, 'Canvas write rate limit exceeded', { retryAfterSec: result.retryAfterSec });
    }
  }

  checkStateRateLimit() {
    const result = this.stateRateLimiter.consume();
    if (!result.ok) {
      throw new CanvasError(429, 'Canvas state rate limit exceeded', { retryAfterSec: result.retryAfterSec });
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

  /**
   * @param {string} id
   * @param {{ htmlRevision?: number }} [options]
   */
  getManifest(id, { htmlRevision } = {}) {
    this.pruneExpired();
    if (typeof id !== 'string' || !CANVAS_ID_RE.test(id)) return null;
    const record = this.canvases.get(id);
    if (!record || !record.manifest) return null;
    if (record.manifestHtmlRevision !== record.htmlRevision) return null;
    if (htmlRevision !== undefined && record.htmlRevision !== htmlRevision) return null;
    return {
      id: record.id,
      htmlRevision: record.htmlRevision,
      manifest: structuredClone(record.manifest),
    };
  }

  /**
   * @param {{ id?: any, html?: any, title?: any, pinned?: any, data?: any, manifest?: any, interactions?: any }} [input]
   */
  render({ id, html, title, pinned, data, manifest, interactions } = {}) {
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
    const validManifest = manifest === undefined ? null : validateManifest(manifest, validHtml);
    const validInteractions = validateCanvasInteractions(interactions);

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
      this.clearOpenCanvas(victim.id);
      this.navigations.delete(victim.id);
      evicted = victim.id;
    }

    const current = this.canvases.get(validId);
    const nextHtmlRevision = current ? current.htmlRevision + 1 : 1;
    const record = current
      ? {
          ...current,
          title: validTitle,
          html: validHtml,
          data: validData,
          pinned: pinned === undefined ? current.pinned : pinned,
          htmlRevision: nextHtmlRevision,
          dataRevision: data === undefined ? current.dataRevision : current.dataRevision + 1,
          revision: current.revision + 1,
          manifest: validManifest,
          manifestHtmlRevision: validManifest ? nextHtmlRevision : null,
          interactions: validInteractions,
          interactionsHtmlRevision: validInteractions ? nextHtmlRevision : null,
          updatedAtMs: ts,
          expiresAtMs: ts + this.ttlMs,
        }
      : {
          id: validId,
          instanceId: randomUUID(),
          title: validTitle,
          html: validHtml,
          data: validData,
          pinned: pinned === true,
          htmlRevision: 1,
          dataRevision: data === undefined ? 0 : 1,
          revision: 1,
          manifest: validManifest,
          manifestHtmlRevision: validManifest ? 1 : null,
          interactions: validInteractions,
          interactionsHtmlRevision: validInteractions ? 1 : null,
          createdAtMs: ts,
          updatedAtMs: ts,
          expiresAtMs: ts + this.ttlMs,
        };

    this.navigations.delete(validId);
    this.clearOpenCanvas(validId);
    this.canvases.set(validId, record);
    this.persist();
    if (evicted && this.uiState.activeCanvasId === evicted) {
      this.clearUiState(ts);
    } else if (this.uiState.activeCanvasId === validId) {
      this.uiState = {
        ...this.uiState,
        htmlRevision: record.htmlRevision,
        page: null,
        navSeq: null,
        updatedAtMs: ts,
      };
      this.notifyState();
    }
    const snapshot = cloneCanvas(record);
    this.emit('render', { canvas: snapshot, evicted });
    return { canvas: snapshot, evicted };
  }

  /** @param {{ id?: any, data?: any, expectedDataRevision?: any, instanceId?: any }} [options] */
  setData({ id, data, expectedDataRevision, instanceId } = {}) {
    this.checkRateLimit();
    const validId = validateCanvasId(id);
    const validData = validateCanvasData(data);
    if (instanceId !== undefined && (typeof instanceId !== 'string'
        || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(instanceId))) {
      throw new CanvasError(400, 'Invalid canvas instanceId');
    }
    if (expectedDataRevision !== undefined
        && (!Number.isSafeInteger(expectedDataRevision) || expectedDataRevision < 0)) {
      throw new CanvasError(400, 'Invalid expectedDataRevision');
    }
    this.pruneExpired();
    const current = this.canvases.get(validId);
    if (!current) throw new CanvasError(404, 'Canvas not found');
    if (instanceId !== undefined && current.instanceId.toLowerCase() !== instanceId.toLowerCase()) {
      throw new CanvasError(409, 'Stale canvas instance', { reason: 'stale_instance' });
    }
    if (expectedDataRevision !== undefined && current.dataRevision !== expectedDataRevision) {
      throw new CanvasError(409, 'Stale canvas data revision', { reason: 'stale_data_revision' });
    }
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
      instanceId: snapshot.instanceId,
      data: snapshot.data,
      dataRevision: snapshot.dataRevision,
      revision: snapshot.revision,
      updatedAtMs: snapshot.updatedAtMs,
      expiresAtMs: snapshot.expiresAtMs,
    });
    return { canvas: snapshot };
  }

  chirp() {
    this.emit('chirp', { kind: 'canvas' });
  }

  dismiss({ id } = {}) {
    this.checkRateLimit();
    const validId = validateCanvasId(id);
    this.pruneExpired();
    const record = this.canvases.get(validId);
    if (!record) throw new CanvasError(404, 'Canvas not found');
    if (!this.isCanvasOpen(validId, record.htmlRevision)) throw new CanvasError(409, 'Canvas is not open');
    this.navigations.delete(validId);
    this.clearOpenCanvas(validId);
    if (this.uiState.activeCanvasId === validId) this.clearUiState();
    this.emit('dismiss', { id: validId, instanceId: record.instanceId, htmlRevision: record.htmlRevision });
    return { id: validId, dismissed: true };
  }

  close({ id } = {}) {
    this.checkRateLimit();
    const validId = validateCanvasId(id);
    this.pruneExpired();
    this.navigations.delete(validId);
    this.clearOpenCanvas(validId);
    if (!this.canvases.delete(validId)) {
      throw new CanvasError(404, 'Canvas not found');
    }
    this.persist();
    if (this.uiState.activeCanvasId === validId) {
      this.clearUiState();
    }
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
  actionStatusLookup = undefined,
  waitCooldownMs = undefined,
  authorizeInternal = authorizeInternalCanvas,
  maxSseClients = 16,
  heartbeatMs = 25_000,
}) {
  const actions = createCanvasActions({
    store,
    sink: actionSink,
    lookupStatus: actionStatusLookup ?? actionSink?.lookupStatus,
    stateDir: store?.stateDir,
    now: store.now,
    emit: data => store.emit('action-status', data),
    ...(waitCooldownMs === undefined ? {} : { waitCooldownMs }),
  });
  const streams = new Set();
  const streamViews = new WeakMap();
  function removeStream(res) {
    streams.delete(res);
    store.unregisterView(streamViews.get(res));
    streamViews.delete(res);
  }
  let heartbeatTimer = null;

  function ensureHeartbeat() {
    if (heartbeatTimer || streams.size === 0 || heartbeatMs <= 0) return;
    heartbeatTimer = setInterval(() => {
      for (const res of [...streams]) {
        if (res.destroyed || res.writableEnded) {
          removeStream(res);
          continue;
        }
        try { res.write(': ping\n\n'); } catch { removeStream(res); }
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
        removeStream(res);
        continue;
      }
      try { writeSse(res, event, data); } catch { removeStream(res); }
    }
  });

  function closeAllStreams() {
    unsubscribeStore();
    actions.dispose();
    stopHeartbeat();
    for (const res of [...streams]) {
      removeStream(res);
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
          sendJson(res, 200, { ok: true, canvases: store.list(), pendingActions: actions.listPending() });
          return true;
        }
        const routes = {
          '/internal/canvas/render': { maxBytes: MAX_RENDER_BODY_BYTES, run: body => store.render(body) },
          '/internal/canvas/set-data': { maxBytes: MAX_SET_DATA_BODY_BYTES, run: body => store.setData(body) },
          '/internal/canvas/close': { maxBytes: MAX_CLOSE_BODY_BYTES, run: body => store.close(body) },
          '/internal/canvas/navigate': { maxBytes: MAX_STATE_BODY_BYTES, run: body => store.navigate(body) },
          '/internal/canvas/action-status': { maxBytes: 1024, run: body => actions.updateStatus(body) },
          '/internal/canvas/wait': { maxBytes: 2048, run: (body, response) => actions.wait(body, response) },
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
        const result = await route.run(body, res);
        if (res.destroyed || res.writableEnded) return true;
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
        const { httpStatus, ...payload } = result;
        sendJson(res, httpStatus ?? 200, { ok: true, ...payload });
        return true;
      }
      if (pathname === '/api/canvas/open') {
        if (req.method !== 'POST') {
          req.resume();
          sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'POST' });
          return true;
        }
        const body = await readJsonBody(req, MAX_STATE_BODY_BYTES);
        sendJson(res, 200, { ok: true, ...store.updateOpenCanvases(body) });
        return true;
      }
      if (pathname === '/api/canvas/state') {
        if (req.method !== 'POST') {
          req.resume();
          sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'POST' });
          return true;
        }
        const body = await readJsonBody(req, MAX_STATE_BODY_BYTES);
        const result = store.updateState(body);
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
      const viewId = store.registerView();
      streamViews.set(res, viewId);
      streams.add(res);
      ensureHeartbeat();
      const cleanup = () => {
        removeStream(res);
        if (streams.size === 0) stopHeartbeat();
      };
      res.once('close', cleanup);
      res.once('error', cleanup);
      writeSse(res, 'snapshot', {
        canvases: store.list(),
        navigations: store.getPendingNavigations(),
        viewId,
        actionStatuses: actions.listStatuses(),
      });
      void actions.reconcilePending().catch(() => {});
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
