export const CANVAS_PARTITION = 'canvas-sandbox';
export const CANVAS_HOST_ORIGIN = 'app://canvas-host';
export const CANVAS_HOST_URL = 'app://canvas-host/';
export const CANVAS_FRAME_ORIGIN = 'app://canvas-frame';
export const CANVAS_FRAME_PREFIX = 'app://canvas-frame/';
export const CANVAS_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;

export const CANVAS_HOST_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; frame-src app://canvas-frame; connect-src 'none'; img-src 'none'; font-src 'none'; media-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
export const CANVAS_FRAME_CSP = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-src 'none'; object-src 'none'; webrtc 'block'";

// Proxy rule without scheme prefixes covers every protocol in Chromium;
// <-loopback> removes Chromium's implicit loopback bypass for localhost/127.0.0.1.
export const CANVAS_DEAD_PROXY = Object.freeze({
  mode: 'fixed_servers',
  proxyRules: '127.0.0.1:0',
  proxyBypassRules: '<-loopback>',
});
export const CANVAS_WEBRTC_POLICY = 'disable_non_proxied_udp';

const CANVAS_HOST_ASSETS = new Set([
  CANVAS_HOST_URL,
  `${CANVAS_HOST_URL}index.html`,
  `${CANVAS_HOST_URL}canvas-host.css`,
  `${CANVAS_HOST_URL}canvas-host.js`,
]);

const FORBIDDEN_BIND_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function isValidCanvasInstanceId(value) {
  return typeof value === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
}

export function isValidCanvasId(value) {
  return typeof value === 'string' && CANVAS_ID_RE.test(value);
}

export function isCanvasHostUrl(value) {
  return typeof value === 'string' && CANVAS_HOST_ASSETS.has(value);
}

export function parseCanvasFrameUrl(value) {
  if (typeof value !== 'string') return null;
  let url;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== 'app:' || url.hostname !== 'canvas-frame' || url.port || url.username || url.password || url.hash) {
    return null;
  }
  const match = url.pathname.match(/^\/([a-z0-9][a-z0-9_-]{0,47})$/);
  if (!match) return null;
  let rev = null;
  if (url.search) {
    const revMatch = url.search.match(/^\?rev=(\d{1,12})$/);
    if (!revMatch) return null;
    rev = Number(revMatch[1]);
  }
  return { id: match[1], rev };
}

export function isAllowedCanvasRequest(value) {
  return isCanvasHostUrl(value) || parseCanvasFrameUrl(value) !== null;
}

export function isTrustedCanvasIpc(event, canvasContents) {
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

export function installCanvasSessionGuards(canvasSession, { allowRequest = /** @type {(details: any) => boolean} */ (_details => true) } = {}) {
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

export function installCanvasViewGuards(contents, { hasCanvasId } = {}) {
  if (typeof contents.setWebRTCIPHandlingPolicy === 'function') {
    contents.setWebRTCIPHandlingPolicy(CANVAS_WEBRTC_POLICY);
  }
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-attach-webview', event => event.preventDefault());
  contents.on('will-navigate', event => {
    if (event?.url !== CANVAS_HOST_URL) event.preventDefault();
  });
  contents.on('will-redirect', event => event.preventDefault());

  const loadedFrames = new WeakSet();
  const loadedFrameIds = new Set();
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
    // Allow only the host main frame's initial load of each iframe; block self-navigation
    // (including meta-refresh and location assignments on the same FrameTreeNode).
    if (event.initiator && event.initiator !== contents.mainFrame) {
      event.preventDefault();
      return;
    }
    if (event.frame && typeof event.frame === 'object') {
      const nodeId = event.frame.frameTreeNodeId;
      if (Number.isInteger(nodeId)) {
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

export function resolveDataPath(data, pathExpr) {
  if (typeof pathExpr !== 'string' || !pathExpr.trim()) return undefined;
  const parts = pathExpr.trim().split('.');
  let current = data;
  for (const part of parts) {
    if (!part || FORBIDDEN_BIND_KEYS.has(part) || current === null || current === undefined || typeof current !== 'object') {
      return undefined;
    }
    if (!Object.prototype.hasOwnProperty.call(current, part)) return undefined;
    current = current[part];
  }
  return current;
}

export function formatBoundValue(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value);
  try { return JSON.stringify(value); } catch { return ''; }
}

export function applyCanvasData(root, data, targetWindow = null) {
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
  window.addEventListener('message', function(event) {
    if (event.source !== window.parent) return;
    var msg = event.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'canvas:ping' && Number.isInteger(msg.seq)) {
      window.parent.postMessage({ type: 'canvas:pong', seq: msg.seq }, '*');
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
    if (msg.type !== 'canvas:set-data') return;
    applyData(msg.data);
  });
})();`;

export function wrapCanvasFrameHtml(rawHtml) {
  const html = typeof rawHtml === 'string' ? rawHtml : '';
  const tag = `<script>${CANVAS_FRAME_HELPER_SOURCE}</script>`;
  if (/<\/body>/i.test(html)) return html.replace(/<\/body>/i, match => `${tag}${match}`);
  if (/<\/html>/i.test(html)) return html.replace(/<\/html>/i, match => `${tag}${match}`);
  return `${html}${tag}`;
}
