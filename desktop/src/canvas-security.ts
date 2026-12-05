import type {
  CanvasActionStatus,
  CanvasActionStatusValue,
  CanvasBindRoot,
  CanvasBindWindow,
  CanvasGuardSession,
  CanvasGuardWebContents,
  CanvasInteractionEvent,
  CanvasInteractionMeta,
  CanvasInteractionMode,
  CanvasInteractionsMeta,
  CanvasInteractionType,
  CanvasProxyConfig,
  CanvasSessionGuardOptions,
  CanvasViewGuardOptions,
  ChessPromotion,
  GuardIpcEvent,
  GuardWebContentsLike,
  ParsedCanvasFrameUrl,
} from './types.d.ts';

export const CANVAS_PARTITION = 'canvas-sandbox';
export const CANVAS_HOST_ORIGIN = 'app://canvas-host';
export const CANVAS_HOST_URL = 'app://canvas-host/';
export const CANVAS_FRAME_ORIGIN = 'app://canvas-frame';
export const CANVAS_FRAME_PREFIX = 'app://canvas-frame/';
export const CANVAS_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
export const CANVAS_ACTION_ID_RE = /^ca_[a-f0-9-]{8,64}$/;
export const ALLOWED_CANVAS_INTERACTION_TYPES: readonly CanvasInteractionType[] = Object.freeze(['chess.move']);
export const ALLOWED_CANVAS_INTERACTION_MODES: readonly CanvasInteractionMode[] = Object.freeze(['single_pending']);
const INTERACTION_TYPE_SET: ReadonlySet<string> = new Set(ALLOWED_CANVAS_INTERACTION_TYPES);
const INTERACTION_MODE_SET: ReadonlySet<string> = new Set(ALLOWED_CANVAS_INTERACTION_MODES);
const INTERACTION_EVENT_KEYS: ReadonlySet<string> = new Set(['v', 'type', 'eventId', 'gameId', 'ply', 'baseDataRevision', 'from', 'to', 'promotion']);
const GAME_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const CHESS_SQUARE_RE = /^[a-h][1-8]$/;
const CHESS_PROMOTIONS: ReadonlySet<unknown> = new Set([null, 'q', 'r', 'b', 'n']);
const ACTION_STATUS_VALUES: ReadonlySet<string> = new Set(['pending', 'queued', 'delivered', 'uncertain', 'applied', 'superseded', 'expired', 'canceled', 'rejected', 'unavailable']);

export const CANVAS_HOST_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; frame-src app://canvas-frame; connect-src 'none'; img-src 'none'; font-src 'none'; media-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
export const CANVAS_FRAME_CSP = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-src 'none'; object-src 'none'; webrtc 'block'";

export const CANVAS_DEAD_PROXY: CanvasProxyConfig = Object.freeze({
  mode: 'fixed_servers',
  proxyRules: '127.0.0.1:0',
  proxyBypassRules: '<-loopback>',
});
export const CANVAS_WEBRTC_POLICY = 'disable_non_proxied_udp' as const;

const CANVAS_HOST_ASSETS: ReadonlySet<string> = new Set([
  CANVAS_HOST_URL,
  `${CANVAS_HOST_URL}index.html`,
  `${CANVAS_HOST_URL}canvas-host.css`,
  `${CANVAS_HOST_URL}canvas-host.js`,
]);

const FORBIDDEN_BIND_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

export function isValidCanvasInstanceId(value: unknown): value is string {
  return typeof value === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
}

export function isValidCanvasId(value: unknown): value is string {
  return typeof value === 'string' && CANVAS_ID_RE.test(value);
}

export function validateCanvasInteractionsMeta(value: unknown): CanvasInteractionsMeta | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.enabled !== true || !Array.isArray(record.allowedTypes) || record.allowedTypes.length === 0 || record.allowedTypes.length > 8) return null;
  const seen = new Set<string>();
  const allowedTypes: CanvasInteractionType[] = [];
  for (const type of record.allowedTypes) {
    if (typeof type !== 'string' || !INTERACTION_TYPE_SET.has(type) || seen.has(type)) return null;
    seen.add(type);
    allowedTypes.push(type as CanvasInteractionType);
  }
  const mode = record.mode === undefined ? 'single_pending' : record.mode;
  if (typeof mode !== 'string' || !INTERACTION_MODE_SET.has(mode)) return null;
  return Object.freeze({ enabled: true, allowedTypes: Object.freeze(allowedTypes), mode: mode as CanvasInteractionMode });
}

export function validateCanvasInteractionEvent(event: unknown): CanvasInteractionEvent | null {
  if (!event || typeof event !== 'object' || Array.isArray(event)) return null;
  const record = event as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== INTERACTION_EVENT_KEYS.size || keys.some(key => !INTERACTION_EVENT_KEYS.has(key))) return null;
  if (record.v !== 1 || typeof record.type !== 'string' || !INTERACTION_TYPE_SET.has(record.type)) return null;
  if (typeof record.eventId !== 'string' || !isValidCanvasInstanceId(record.eventId.toLowerCase())) return null;
  if (typeof record.gameId !== 'string' || !GAME_ID_RE.test(record.gameId)) return null;
  if (typeof record.ply !== 'number' || !Number.isSafeInteger(record.ply) || record.ply < 0) return null;
  if (typeof record.baseDataRevision !== 'number' || !Number.isSafeInteger(record.baseDataRevision) || record.baseDataRevision < 0) return null;
  if (typeof record.from !== 'string' || !CHESS_SQUARE_RE.test(record.from)
      || typeof record.to !== 'string' || !CHESS_SQUARE_RE.test(record.to)
      || record.from === record.to) return null;
  if (!CHESS_PROMOTIONS.has(record.promotion)) return null;
  return Object.freeze({
    v: 1,
    type: record.type as CanvasInteractionType,
    eventId: record.eventId.toLowerCase(),
    gameId: record.gameId,
    ply: record.ply,
    baseDataRevision: record.baseDataRevision,
    from: record.from,
    to: record.to,
    promotion: record.promotion as ChessPromotion,
  });
}

export function validateCanvasInteractionMeta(meta: unknown): CanvasInteractionMeta | null {
  if (meta === undefined || meta === null) return null;
  if (typeof meta !== 'object' || Array.isArray(meta)) return null;
  const record = meta as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== 'htmlRevision' && key !== 'instanceId') return null;
  }
  const htmlRevision = record.htmlRevision === undefined ? null : record.htmlRevision;
  if (htmlRevision !== null && (typeof htmlRevision !== 'number' || !Number.isSafeInteger(htmlRevision) || htmlRevision < 1)) return null;
  const instanceId = record.instanceId === undefined || record.instanceId === null ? null : record.instanceId;
  if (instanceId !== null && (typeof instanceId !== 'string' || !isValidCanvasInstanceId(instanceId.toLowerCase()))) return null;
  return Object.freeze({
    ...(htmlRevision === null ? {} : { htmlRevision }),
    ...(instanceId === null ? {} : { instanceId: instanceId.toLowerCase() }),
  });
}

export function validateCanvasActionStatus(value: unknown): CanvasActionStatus | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!['actionId', 'canvasId', 'instanceId', 'eventId', 'status', 'reason'].includes(key)) return null;
  }
  if (!isValidCanvasId(record.canvasId)) return null;
  if (typeof record.status !== 'string' || !ACTION_STATUS_VALUES.has(record.status)) return null;
  const actionId = record.actionId === undefined || record.actionId === null ? null : record.actionId;
  if (actionId !== null && (typeof actionId !== 'string' || !CANVAS_ACTION_ID_RE.test(actionId))) return null;
  const instanceId = record.instanceId === undefined || record.instanceId === null ? null : record.instanceId;
  if (instanceId !== null && (typeof instanceId !== 'string' || !isValidCanvasInstanceId(instanceId.toLowerCase()))) return null;
  const eventId = record.eventId === undefined || record.eventId === null ? null : record.eventId;
  if (eventId !== null && (typeof eventId !== 'string' || !isValidCanvasInstanceId(eventId.toLowerCase()))) return null;
  const reason = record.reason === undefined || record.reason === null ? null : record.reason;
  if (reason !== null && (typeof reason !== 'string' || reason.length > 160 || /[\x00-\x1f\x7f]/.test(reason))) return null;
  return Object.freeze({
    canvasId: record.canvasId,
    status: record.status as CanvasActionStatusValue,
    ...(actionId === null ? {} : { actionId }),
    ...(instanceId === null ? {} : { instanceId: instanceId.toLowerCase() }),
    ...(eventId === null ? {} : { eventId: eventId.toLowerCase() }),
    ...(reason === null ? {} : { reason }),
  });
}

export function isCanvasHostUrl(value: unknown): boolean {
  return typeof value === 'string' && CANVAS_HOST_ASSETS.has(value);
}

export function parseCanvasFrameUrl(value: unknown): ParsedCanvasFrameUrl | null {
  if (typeof value !== 'string') return null;
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== 'app:' || url.hostname !== 'canvas-frame' || url.port || url.username || url.password || url.hash) {
    return null;
  }
  const match = url.pathname.match(/^\/([a-z0-9][a-z0-9_-]{0,47})$/);
  if (!match) return null;
  let rev: number | null = null;
  if (url.search) {
    const revMatch = url.search.match(/^\?rev=(\d{1,12})$/);
    if (!revMatch) return null;
    rev = Number(revMatch[1]);
  }
  return { id: match[1], rev };
}

export function isAllowedCanvasRequest(value: unknown): boolean {
  return isCanvasHostUrl(value) || parseCanvasFrameUrl(value) !== null;
}

export function isTrustedCanvasIpc(
  event: GuardIpcEvent | null | undefined,
  canvasContents: GuardWebContentsLike | null | undefined,
): boolean {
  try {
    return !!canvasContents && !canvasContents.isDestroyed()
      && event?.sender === canvasContents
      && event.sender.id === canvasContents.id
      && event.senderFrame === canvasContents.mainFrame
      && event.senderFrame?.origin === CANVAS_HOST_ORIGIN
      && event.senderFrame?.url === CANVAS_HOST_URL
      && canvasContents.getURL() === CANVAS_HOST_URL;
  } catch { return false; }
}

export function installCanvasSessionGuards(
  canvasSession: CanvasGuardSession,
  { allowRequest = () => true }: CanvasSessionGuardOptions = {},
): Promise<void> {
  canvasSession.setPermissionCheckHandler(() => false);
  canvasSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  canvasSession.setDisplayMediaRequestHandler((_request, callback) => callback({}));
  canvasSession.on('will-download', event => event.preventDefault());
  canvasSession.webRequest.onBeforeRequest((details, callback) => {
    callback({ cancel: !isAllowedCanvasRequest(details?.url) || !allowRequest(details) });
  });
  if (typeof canvasSession.setWebRTCIPHandlingPolicy === 'function') {
    canvasSession.setWebRTCIPHandlingPolicy(CANVAS_WEBRTC_POLICY);
  }
  return Promise.resolve(canvasSession.setProxy(CANVAS_DEAD_PROXY));
}

export function installCanvasViewGuards(
  contents: CanvasGuardWebContents,
  { hasCanvasId }: CanvasViewGuardOptions = {},
): void {
  if (typeof contents.setWebRTCIPHandlingPolicy === 'function') {
    contents.setWebRTCIPHandlingPolicy(CANVAS_WEBRTC_POLICY);
  }
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-attach-webview', event => event.preventDefault());
  contents.on('will-navigate', event => {
    if (event?.url !== CANVAS_HOST_URL) event.preventDefault();
  });
  contents.on('will-redirect', event => event.preventDefault());

  const loadedFrames = new WeakSet<object>();
  const loadedFrameIds = new Set<number>();
  contents.on('will-frame-navigate', event => {
    if (event?.isMainFrame === true) {
      if (event.url !== CANVAS_HOST_URL) event.preventDefault();
      return;
    }
    if (event?.isMainFrame !== false) {
      event?.preventDefault?.();
      return;
    }
    const parsed = parseCanvasFrameUrl(event.url);
    if (!parsed || (typeof hasCanvasId === 'function' && !hasCanvasId(parsed.id))) {
      event.preventDefault();
      return;
    }
    if (event.initiator && event.initiator !== contents.mainFrame) {
      event.preventDefault();
      return;
    }
    if (event.frame && typeof event.frame === 'object') {
      const nodeId = event.frame.frameTreeNodeId;
      if (typeof nodeId === 'number' && Number.isInteger(nodeId)) {
        if (loadedFrameIds.has(nodeId)) {
          event.preventDefault();
          return;
        }
        loadedFrameIds.add(nodeId);
      } else {
        if (loadedFrames.has(event.frame)) {
          event.preventDefault();
          return;
        }
        loadedFrames.add(event.frame);
      }
    }
  });
}

export function resolveDataPath(data: unknown, pathExpr: unknown): unknown {
  if (typeof pathExpr !== 'string' || !pathExpr.trim()) return undefined;
  const parts = pathExpr.trim().split('.');
  let current: unknown = data;
  for (const part of parts) {
    if (!part || FORBIDDEN_BIND_KEYS.has(part) || current === null || current === undefined || typeof current !== 'object') {
      return undefined;
    }
    if (!Object.prototype.hasOwnProperty.call(current, part)) return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

export function formatBoundValue(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value);
  try { return JSON.stringify(value); } catch { return ''; }
}

export function applyCanvasData(
  root: CanvasBindRoot | null | undefined,
  data: unknown,
  targetWindow: CanvasBindWindow | null = null,
): number {
  if (!root || typeof root.querySelectorAll !== 'function') return 0;
  const nodes = root.querySelectorAll('[data-bind]');
  let updated = 0;
  for (const node of nodes) {
    const expr = typeof node.getAttribute === 'function' ? node.getAttribute('data-bind') : node.dataset?.bind;
    const value = resolveDataPath(data, expr);
    if (value !== undefined) {
      node.textContent = formatBoundValue(value);
      updated++;
    }
  }
  if (targetWindow && typeof targetWindow.dispatchEvent === 'function' && typeof targetWindow.CustomEvent === 'function') {
    targetWindow.dispatchEvent(new targetWindow.CustomEvent('canvas:data', { detail: data }));
  }
  return updated;
}

export const CANVAS_FRAME_HELPER_SOURCE = `(function(){
  'use strict';
  var lastNavigationSeq = 0;
  var currentDataRevision = 0;
  var forbidden = Object.create(null);
  forbidden.__proto__ = true;
  forbidden.constructor = true;
  forbidden.prototype = true;
  function resolvePath(data, expr) {
    if (typeof expr !== 'string' || !expr.trim()) return undefined;
    var parts = expr.trim().split('.');
    var cur = data;
    for (var i = 0; i < parts.length; i++) {
      var part = parts[i];
      if (!part || forbidden[part] || cur === null || cur === undefined || typeof cur !== 'object') return undefined;
      if (!Object.prototype.hasOwnProperty.call(cur, part)) return undefined;
      cur = cur[part];
    }
    return cur;
  }
  function formatValue(value) {
    if (value === null || value === undefined) return '';
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value);
    try { return JSON.stringify(value); } catch (_) { return ''; }
  }
  function applyData(data) {
    var nodes = document.querySelectorAll('[data-bind]');
    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      var val = resolvePath(data, el.getAttribute('data-bind'));
      if (val !== undefined) el.textContent = formatValue(val);
    }
    try {
      window.dispatchEvent(new CustomEvent('canvas:data', { detail: data }));
    } catch (_) {}
  }
  var uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  var gameIdRe = /^[A-Za-z0-9._-]{1,64}$/;
  var squareRe = /^[a-h][1-8]$/;
  function cleanTypedEvent(ev) {
    if (!ev || typeof ev !== 'object' || Array.isArray(ev)) return null;
    var keys = Object.keys(ev);
    if (keys.length !== 9) return null;
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      if (k !== 'v' && k !== 'type' && k !== 'eventId' && k !== 'gameId' && k !== 'ply'
          && k !== 'baseDataRevision' && k !== 'from' && k !== 'to' && k !== 'promotion') return null;
    }
    if (ev.v !== 1 || ev.type !== 'chess.move') return null;
    if (typeof ev.eventId !== 'string' || !uuidRe.test(ev.eventId)) return null;
    if (typeof ev.gameId !== 'string' || !gameIdRe.test(ev.gameId)) return null;
    if (!Number.isSafeInteger(ev.ply) || ev.ply < 0) return null;
    if (!Number.isSafeInteger(ev.baseDataRevision) || ev.baseDataRevision < 0) return null;
    if (typeof ev.from !== 'string' || !squareRe.test(ev.from)
        || typeof ev.to !== 'string' || !squareRe.test(ev.to) || ev.from === ev.to) return null;
    if (ev.promotion !== null && ev.promotion !== 'q' && ev.promotion !== 'r'
        && ev.promotion !== 'b' && ev.promotion !== 'n') return null;
    return {
      v: 1, type: ev.type, eventId: ev.eventId.toLowerCase(), gameId: ev.gameId,
      ply: ev.ply, baseDataRevision: ev.baseDataRevision,
      from: ev.from, to: ev.to, promotion: ev.promotion,
    };
  }
  try {
    Object.defineProperty(window, 'consoleCanvas', {
      value: Object.freeze({
        emit: function(typedEvent) {
          var clean = cleanTypedEvent(typedEvent);
          if (!clean) return false;
          window.parent.postMessage({ type: 'canvas:interaction', event: clean }, '*');
          return true;
        },
        getDataRevision: function() {
          return currentDataRevision;
        },
      }),
      configurable: false,
      writable: false,
      enumerable: true,
    });
  } catch (_) {}
  window.addEventListener('message', function(event) {
    if (event.source !== window.parent) return;
    var msg = event.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'canvas:ping' && Number.isInteger(msg.seq)) {
      window.parent.postMessage({ type: 'canvas:pong', seq: msg.seq }, '*');
      return;
    }
    if (msg.type === 'canvas:action-status') {
      if (msg.status && typeof msg.status === 'object' && !Array.isArray(msg.status)) {
        try {
          window.dispatchEvent(new CustomEvent('canvas:action-status', { detail: msg.status }));
        } catch (_) {}
      }
      return;
    }
    if (msg.type === 'canvas:navigate') {
      if (Object.keys(msg).some(function(key) { return key !== 'type' && key !== 'page' && key !== 'navSeq'; })) return;
      if (!Number.isSafeInteger(msg.page) || msg.page < 1 || msg.page > 200
          || !Number.isSafeInteger(msg.navSeq) || msg.navSeq <= lastNavigationSeq) return;
      lastNavigationSeq = msg.navSeq;
      window.dispatchEvent(new CustomEvent('canvas:navigate', { detail: { page: msg.page, navSeq: msg.navSeq } }));
      // Older radio paginators already wire change to go(); keep them usable without a rebuild.
      var radios = document.querySelectorAll('input.pg-r');
      if (radios.length && radios.length <= 200 && msg.page <= radios.length) {
        var target = radios[msg.page - 1];
        if (!target.checked) { target.checked = true; target.dispatchEvent(new Event('change', { bubbles: true })); }
        if (target.checked) window.parent.postMessage({ type: 'canvas:page', page: msg.page, total: radios.length, navSeq: msg.navSeq }, '*');
      }
      return;
    }
    if (msg.type === 'canvas:data-revision') {
      if (Number.isSafeInteger(msg.dataRevision) && msg.dataRevision >= 0) {
        currentDataRevision = msg.dataRevision;
      }
      return;
    }
    if (msg.type !== 'canvas:set-data') return;
    applyData(msg.data);
  });
})();`;

export function wrapCanvasFrameHtml(rawHtml: unknown): string {
  const html = typeof rawHtml === 'string' ? rawHtml : '';
  const tag = `<script>${CANVAS_FRAME_HELPER_SOURCE}</script>`;
  if (/<\/body>/i.test(html)) return html.replace(/<\/body>/i, match => `${tag}${match}`);
  if (/<\/html>/i.test(html)) return html.replace(/<\/html>/i, match => `${tag}${match}`);
  return `${html}${tag}`;
}
