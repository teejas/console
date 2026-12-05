import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import {
  applyCanvasData,
  CANVAS_DEAD_PROXY,
  CANVAS_FRAME_CSP,
  CANVAS_FRAME_HELPER_SOURCE,
  CANVAS_HOST_CSP,
  CANVAS_HOST_ORIGIN,
  CANVAS_HOST_URL,
  CANVAS_PARTITION,
  CANVAS_WEBRTC_POLICY,
  installCanvasSessionGuards,
  installCanvasViewGuards,
  isAllowedCanvasRequest,
  isTrustedCanvasIpc,
  parseCanvasFrameUrl,
  validateCanvasActionStatus,
  validateCanvasInteractionEvent,
  validateCanvasInteractionsMeta,
  wrapCanvasFrameHtml,
} from '../src/canvas-security.mjs';
import {
  COLLAPSED_WIDTH,
  DETACHED_RAIL_WIDTH,
  CANVAS_DRAG_TIMEOUT_MS,
  computeCanvasBounds,
  computePanelLayout,
  createCanvasClient,
  createCanvasManager,
  createCanvasProtocolHandler,
  createCanvasViewController,
  createSseParser,
  loadCanvasHostAssets,
} from '../src/canvas-view.mjs';
import {
  CANVAS_TRANSFER_TIMEOUT_MS,
  clampDetachedBounds,
  computeDetachedInitialBounds,
  createCanvasWindowManager,
  DEFAULT_DETACHED_HEIGHT,
  DEFAULT_DETACHED_WIDTH,
  DETACHED_CRASH_WINDOW_MS,
  GEOMETRY_SAVE_DEBOUNCE_MS,
  resolveTargetDisplay,
} from '../src/canvas-windows.mjs';
import { DEFAULT_PANEL_WIDTH, MIN_PANEL_WIDTH, normalizePanelWidth } from '../src/canvas-layout.mjs';
import { loadConfig, mergeSettings, saveConfig } from '../src/config.mjs';

const INSTANCE_A = '00000000-0000-4000-8000-000000000001';
const INSTANCE_B = '00000000-0000-4000-8000-000000000002';
const INSTANCE_C = '00000000-0000-4000-8000-000000000003';

test('SSE parser treats CRLF split across chunks as one line ending', () => {
  const events = [];
  const parser = createSseParser(event => events.push(event));
  parser.push('event: render\r\ndata: first\r');
  parser.push('\ndata: second\r\n');
  assert.deepEqual(events, []);
  parser.push('\r');
  parser.push('\n');
  assert.deepEqual(events, [{ event: 'render', data: 'first\nsecond' }]);
});

test('SSE parser discards half-received events when the stream ends', () => {
  for (const tail of ['data: partial', 'data: partial\n', 'event: render\ndata: partial\n']) {
    const events = [];
    const parser = createSseParser(event => events.push(event));
    parser.push('data: complete\n\n');
    parser.push(tail);
    parser.end();
    assert.deepEqual(events, [{ event: 'message', data: 'complete' }], tail);
  }
});

function makeMockSession() {
  let proxyConfig = null;
  let webrtcPolicy = null;
  let protocolHandler = null;
  const session = Object.assign(new EventEmitter(), {
    setPermissionCheckHandler(fn) { this.check = fn; },
    setPermissionRequestHandler(fn) { this.request = fn; },
    setDisplayMediaRequestHandler(fn) { this.display = fn; },
    setWebRTCIPHandlingPolicy(policy) { webrtcPolicy = policy; },
    async setProxy(cfg) { proxyConfig = cfg; },
    webRequest: {
      onBeforeRequest(fn) { this.beforeRequest = fn; },
    },
    protocol: {
      handle(scheme, fn) {
        assert.equal(scheme, 'app');
        protocolHandler = fn;
      },
    },
    getProxyConfig: () => proxyConfig,
    getWebrtcPolicy: () => webrtcPolicy,
    getProtocolHandler: () => protocolHandler,
  });
  return session;
}

function makeMockContents(id = 77) {
  let currentUrl = CANVAS_HOST_URL;
  let destroyed = false;
  let webrtcPolicy = null;
  const sent = [];
  const insertedCss = new Map();
  let nextCssKey = 0;
  const mainFrame = { origin: CANVAS_HOST_ORIGIN, url: CANVAS_HOST_URL };
  const contents = Object.assign(new EventEmitter(), {
    id,
    mainFrame,
    getURL: () => currentUrl,
    setURL: url => { currentUrl = url; },
    isDestroyed: () => destroyed,
    markDestroyed: () => { destroyed = true; },
    close: () => { destroyed = true; },
    setWindowOpenHandler(fn) { this.open = fn; },
    setWebRTCIPHandlingPolicy(policy) { webrtcPolicy = policy; },
    getWebrtcPolicy: () => webrtcPolicy,
    send: (...args) => sent.push(args),
    sent,
    insertedCss,
    async insertCSS(css) { const key = `css-${++nextCssKey}`; insertedCss.set(key, css); return key; },
    async removeInsertedCSS(key) { insertedCss.delete(key); },
    reloaded: 0,
    reloadIgnoringCache() { this.reloaded++; },
    async loadURL(url) {
      currentUrl = url;
      this.loadedUrl = url;
    },
  });
  return contents;
}

function makeMockIpcMain() {
  const handlers = new Map();
  const emitter = new EventEmitter();
  return Object.assign(emitter, {
    handle(channel, fn) { handlers.set(channel, fn); },
    removeHandler(channel) { handlers.delete(channel); },
    invoke(channel, event, ...args) {
      const fn = handlers.get(channel);
      if (!fn) throw new Error(`No handler for ${channel}`);
      return fn(event, ...args);
    },
  });
}

class FakeView {
  constructor() {
    this.children = [];
    this.bounds = null;
  }
  addChildView(v) { this.children.push(v); }
  removeChildView(v) {
    const idx = this.children.indexOf(v);
    if (idx >= 0) this.children.splice(idx, 1);
  }
  setBounds(b) { this.bounds = b; }
  setVisible(visible) { this.visible = visible; }
  setBackgroundColor(color) { this.backgroundColor = color; }
}

function makeMockWindow(width = 1100, height = 800) {
  const voiceView = new FakeView();
  const voiceContents = makeMockContents(10);
  voiceContents.setURL('https://voice.example/');
  voiceView.webContents = voiceContents;
  const win = Object.assign(new EventEmitter(), {
    webContents: voiceContents,
    voiceView,
    // Like Electron 45, the root contentView is not the dashboard renderer.
    contentView: new FakeView(),
    isDestroyed: () => false,
    bounds: { x: 100, y: 50, width, height },
    frameWidth: 0,
    frameHeight: 0,
    fixed: null,
    normalBounds: null,
    changes: [],
    getBounds() { return { ...this.bounds }; },
    getNormalBounds() { return { ...(this.normalBounds || this.bounds) }; },
    getContentBounds() {
      return { ...this.bounds, width: this.bounds.width - this.frameWidth, height: this.bounds.height - this.frameHeight };
    },
    isMaximized() { return this.fixed === 'maximized'; },
    isFullScreen() { return this.fixed === 'fullscreen'; },
    isSimpleFullScreen() { return this.fixed === 'simple-fullscreen'; },
    setBounds(bounds, animate) {
      this.changes.push({ bounds: { ...bounds }, animate });
      this.bounds = { ...bounds };
      this.emit('resize');
      this.emit('move');
    },
  });
  win.contentView.addChildView(voiceView);
  return win;
}

function makeMockScreen(workArea = { x: 0, y: 0, width: 2400, height: 1400 }) {
  return Object.assign(new EventEmitter(), { getDisplayMatching: () => ({ workArea }) });
}

async function layoutFixture(options = {}) {
  const win = options.win || makeMockWindow();
  const ipcMain = makeMockIpcMain();
  class CanvasView extends FakeView {
    webContents = makeMockContents();
    setVisible(visible) { this.visible = visible; }
  }
  const controller = createCanvasViewController({
    parentWindow: win, voiceView: win.voiceView, screen: makeMockScreen(),
    canvasSession: makeMockSession(), WebContentsViewClass: CanvasView,
    preloadPath: '/fake/preload-canvas.cjs', ipcMain, subframePollMs: 0,
    ...options,
  });
  await controller.init();
  const render = id => controller.applyRender({ id, html: '<p>Canvas</p>', htmlRevision: 1 });
  const send = (channel, payload) => {
    const wc = controller.getView().webContents;
    ipcMain.emit(channel, { sender: wc, senderFrame: wc.mainFrame }, payload);
  };
  return { win, controller, render, send, ipcMain };
}

test('canvas session guards enforce deny-all permissions, dead proxy, WebRTC policy and block all external URLs', async () => {
  assert.equal(CANVAS_PARTITION, 'canvas-sandbox');
  assert.deepEqual(CANVAS_DEAD_PROXY, { mode: 'fixed_servers', proxyRules: '127.0.0.1:0', proxyBypassRules: '<-loopback>' });
  const session = makeMockSession();
  await installCanvasSessionGuards(session);

  assert.deepEqual(session.getProxyConfig(), { mode: 'fixed_servers', proxyRules: '127.0.0.1:0', proxyBypassRules: '<-loopback>' });
  assert.equal(session.getWebrtcPolicy(), CANVAS_WEBRTC_POLICY);
  assert.equal(session.check({}, 'media', CANVAS_HOST_ORIGIN, { mediaType: 'audio', isMainFrame: true }), false);
  let reqGranted;
  session.request({}, 'media', val => { reqGranted = val; });
  assert.equal(reqGranted, false);
  let displayResult;
  session.display({}, val => { displayResult = val; });
  assert.deepEqual(displayResult, {});

  let downloadPrevented = false;
  session.emit('will-download', { preventDefault() { downloadPrevented = true; } });
  assert.equal(downloadPrevented, true);

  for (const allowed of [
    CANVAS_HOST_URL,
    `${CANVAS_HOST_URL}index.html`,
    `${CANVAS_HOST_URL}canvas-host.css`,
    `${CANVAS_HOST_URL}canvas-host.js`,
    'app://canvas-frame/todos',
    'app://canvas-frame/top-5_items?rev=3',
  ]) {
    let decision;
    session.webRequest.beforeRequest({ url: allowed }, res => { decision = res; });
    assert.deepEqual(decision, { cancel: false }, allowed);
    assert.equal(isAllowedCanvasRequest(allowed), true, allowed);
  }

  for (const blocked of [
    'http://127.0.0.1:4791/api/canvas',
    'https://example.com/leak',
    'ws://127.0.0.1:4791/',
    'wss://example.com/',
    'file:///etc/passwd',
    'app://offline/',
    'app://settings/',
    'app://canvas-frame/UPPERCASE',
    'app://canvas-frame/../etc/passwd',
    'app://canvas-frame/todos?x=1',
    'app://canvas-frame/todos#hash',
    'data:text/html,<script>alert(1)</script>',
    'blob:app://canvas-host/123',
    '',
    null,
  ]) {
    let decision;
    session.webRequest.beforeRequest({ url: blocked }, res => { decision = res; });
    assert.deepEqual(decision, { cancel: true }, String(blocked));
    assert.equal(isAllowedCanvasRequest(blocked), false, String(blocked));
  }

  assert.deepEqual(parseCanvasFrameUrl('app://canvas-frame/todos?rev=12'), { id: 'todos', rev: 12 });
  assert.equal(parseCanvasFrameUrl('app://canvas-frame/todos?rev=abc'), null);
});

test('canvas view guards allow iframe first load of app://canvas-frame/<id> and block self-navigation and external URLs', () => {
  const contents = makeMockContents(51);
  installCanvasViewGuards(contents, { hasCanvasId: id => id === 'todos' });

  assert.equal(contents.getWebrtcPolicy(), 'disable_non_proxied_udp');
  assert.deepEqual(contents.open({ url: 'https://example.com' }), { action: 'deny' });

  let webviewBlocked = false;
  contents.emit('will-attach-webview', { preventDefault() { webviewBlocked = true; } });
  assert.equal(webviewBlocked, true);

  // Main frame navigation locked to app://canvas-host/
  for (const [url, blocked] of [
    [CANVAS_HOST_URL, false],
    ['https://example.com/', true],
    ['app://canvas-frame/todos', true],
  ]) {
    let prevented = false;
    contents.emit('will-navigate', { url, preventDefault() { prevented = true; } });
    assert.equal(prevented, blocked, `will-navigate ${url}`);
  }

  let redirectBlocked = false;
  contents.emit('will-redirect', { url: CANVAS_HOST_URL, preventDefault() { redirectBlocked = true; } });
  assert.equal(redirectBlocked, true);

  // will-frame-navigate: allow first load of known canvas iframe initiated by host mainFrame
  const childFrame = { frameId: 2, origin: 'null' };
  let firstLoadPrevented = false;
  contents.emit('will-frame-navigate', {
    url: 'app://canvas-frame/todos?rev=1',
    isMainFrame: false,
    frame: childFrame,
    initiator: contents.mainFrame,
    preventDefault() { firstLoadPrevented = true; },
  });
  assert.equal(firstLoadPrevented, false, 'iframe first load of app://canvas-frame/<id> must be allowed');

  // Subsequent navigation of the same iframe is blocked (including meta-refresh with a fresh frame wrapper sharing frameTreeNodeId)
  let secondLoadPrevented = false;
  contents.emit('will-frame-navigate', {
    url: 'app://canvas-frame/todos?rev=2',
    isMainFrame: false,
    frame: childFrame,
    initiator: contents.mainFrame,
    preventDefault() { secondLoadPrevented = true; },
  });
  assert.equal(secondLoadPrevented, true, 'subsequent navigation on same iframe must be blocked');

  let nodeFirstPrevented = false;
  contents.emit('will-frame-navigate', {
    url: 'app://canvas-frame/todos?rev=1',
    isMainFrame: false,
    frame: { frameTreeNodeId: 404 },
    initiator: contents.mainFrame,
    preventDefault() { nodeFirstPrevented = true; },
  });
  assert.equal(nodeFirstPrevented, false);

  let metaRefreshPrevented = false;
  contents.emit('will-frame-navigate', {
    url: 'app://canvas-frame/todos?rev=1',
    isMainFrame: false,
    frame: { frameTreeNodeId: 404 },
    initiator: null,
    preventDefault() { metaRefreshPrevented = true; },
  });
  assert.equal(metaRefreshPrevented, true, 'meta-refresh on same frameTreeNodeId must be blocked');

  // Self-navigation initiated by a non-mainFrame initiator is blocked even on a fresh frame
  let childInitiatedPrevented = false;
  contents.emit('will-frame-navigate', {
    url: 'app://canvas-frame/todos',
    isMainFrame: false,
    frame: { frameId: 3 },
    initiator: childFrame,
    preventDefault() { childInitiatedPrevented = true; },
  });
  assert.equal(childInitiatedPrevented, true);

  // Unknown canvas id or external URL in child frame is blocked
  for (const url of ['app://canvas-frame/unknown', 'https://evil.example/', 'javascript:alert(1)', 'about:blank']) {
    let prevented = false;
    contents.emit('will-frame-navigate', {
      url,
      isMainFrame: false,
      frame: { frameId: 99 },
      initiator: contents.mainFrame,
      preventDefault() { prevented = true; },
    });
    assert.equal(prevented, true, `should block child nav to ${url}`);
  }
});

test('canvas protocol serves app://canvas-host with script-src self and app://canvas-frame/<id> with sandbox + webrtc block CSP', async () => {
  const assets = await loadCanvasHostAssets();
  const handler = createCanvasProtocolHandler({
    getHostAssets: () => assets,
    getCanvasHtml: id => (id === 'todos' ? '<html><body><h1 data-bind="title">Hi</h1></body></html>' : null),
  });

  const hostRes = handler({ url: CANVAS_HOST_URL });
  assert.equal(hostRes.status, 200);
  const hostCsp = hostRes.headers.get('content-security-policy');
  assert.equal(hostCsp, CANVAS_HOST_CSP);
  assert.equal(hostRes.headers.get('x-dns-prefetch-control'), 'off');
  assert.match(hostCsp, /script-src 'self'(?:;|$)/);
  assert.doesNotMatch(hostCsp, /unsafe-inline/);
  const hostHtml = await hostRes.text();
  assert.doesNotMatch(hostHtml, /Generated view \(untrusted\)/);
  assert.doesNotMatch(hostHtml, /<style\b|\bstyle=|\bon\w+=/i);
  assert.doesNotMatch(hostHtml, /<script(?![^>]*\bsrc="canvas-host\.js")[^>]*>/i);

  const frameRes = handler({ url: 'app://canvas-frame/todos?rev=1' });
  assert.equal(frameRes.status, 200);
  const frameCsp = frameRes.headers.get('content-security-policy');
  assert.equal(frameCsp, CANVAS_FRAME_CSP);
  assert.equal(frameRes.headers.get('x-dns-prefetch-control'), 'off');
  assert.match(frameCsp, /sandbox allow-scripts(?:;|$)/);
  assert.doesNotMatch(frameCsp, /allow-same-origin/);
  assert.match(frameCsp, /webrtc 'block'(?:;|$)/);
  assert.match(frameCsp, /connect-src 'none'(?:;|$)/);
  const frameHtml = await frameRes.text();
  assert.ok(frameHtml.includes('canvas:set-data'));
  assert.ok(frameHtml.includes('textContent'));
  assert.doesNotMatch(CANVAS_FRAME_HELPER_SOURCE, /\beval\b|\binnerHTML\b|\bFunction\b/);

  assert.equal(handler({ url: 'app://canvas-frame/missing' }).status, 404);
  assert.equal(handler({ url: 'app://other/' }).status, 404);
});

test('strip actions share fixed button and SVG sizes, centring, and transparent backgrounds in every state', async () => {
  const assets = await loadCanvasHostAssets();
  const html = assets.get(CANVAS_HOST_URL).body;
  const css = assets.get(`${CANVAS_HOST_URL}canvas-host.css`).body;
  for (const id of ['reloadButton', 'detachButton', 'reattachButton', 'fullScreenButton', 'collapseButton']) {
    const button = html.match(new RegExp(`<button id="${id}"([^>]+)>([\\s\\S]*?)</button>`));
    assert.ok(button, `${id} exists`);
    assert.match(button[1], /class="icon-button"/);
    assert.match(button[2], /<svg class="strip-icon" viewBox="0 0 24 24"/);
  }
  const buttonRule = css.match(/\.icon-button\s*\{([^}]+)\}/)[1];
  for (const declaration of ['width: 26px', 'height: 26px', 'display: inline-flex',
    'align-items: center', 'justify-content: center', 'appearance: none', 'background: transparent']) assert.ok(buttonRule.includes(declaration));
  const iconRule = css.match(/\.strip-icon\s*\{([^}]+)\}/)[1];
  for (const declaration of ['width: 17px', 'height: 17px', 'display: block', 'fill: none']) assert.ok(iconRule.includes(declaration));
  for (const [, selector, declarations] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!selector.includes('.icon-button')) continue;
    for (const [, background] of declarations.matchAll(/background(?:-color)?:\s*([^;]+)/g)) assert.equal(background.trim(), 'transparent');
  }
});

test('canvas IPC trust check requires exact canvas webContents, id, mainFrame and app://canvas-host origin', () => {
  const contents = makeMockContents(88);
  const validEvent = { sender: contents, senderFrame: contents.mainFrame };
  assert.equal(isTrustedCanvasIpc(validEvent, contents), true);
  assert.equal(isTrustedCanvasIpc({ sender: { ...contents, id: 88 }, senderFrame: contents.mainFrame }, contents), false);
  assert.equal(isTrustedCanvasIpc({ sender: contents, senderFrame: { origin: CANVAS_HOST_ORIGIN, url: CANVAS_HOST_URL } }, contents), false);
  assert.equal(isTrustedCanvasIpc({ sender: contents, senderFrame: null }, contents), false);

  contents.mainFrame.origin = 'null';
  assert.equal(isTrustedCanvasIpc(validEvent, contents), false);
  contents.mainFrame.origin = CANVAS_HOST_ORIGIN;

  contents.setURL('app://canvas-frame/todos');
  assert.equal(isTrustedCanvasIpc(validEvent, contents), false);
  contents.setURL(CANVAS_HOST_URL);

  contents.markDestroyed();
  assert.equal(isTrustedCanvasIpc(validEvent, contents), false);
});

test('preload-canvas exposes frozen M3a host bridge without actions/patch and strips IPC events', async () => {
  let bridge;
  const sent = [];
  const invoked = [];
  const ipc = Object.assign(new EventEmitter(), {
    send: (...args) => sent.push(args),
    invoke: async (channel, arg) => {
      invoked.push([channel, arg]);
      if (channel === 'canvas:interaction') {
        return { ok: true, status: 'queued', canvasId: 'todos', actionId: 'ca_00000000-0000-4000-8000-000000000001', eventId: arg.eventId, extra: 'drop' };
      }
      assert.equal(channel, 'canvas:snapshot');
      return {
        type: 'snapshot',
        canvases: [{
          id: 'todos', instanceId: null, revision: 3, title: 'Todos', pinned: true, htmlRevision: 1, dataRevision: 2,
          data: { n: 1 }, html: '<should-be-dropped>',
          interactions: { enabled: true, allowedTypes: ['chess.move'], mode: 'single_pending' },
        }],
        activeId: 'todos',
        collapsed: false,
        panelWidth: 531, windowWidth: 1100, fullScreen: false, dragging: false,
      };
    },
  });
  const preloadPath = fileURLToPath(new URL('../src/preload-canvas.cjs', import.meta.url));
  vm.runInNewContext(readFileSync(preloadPath, 'utf8'), {
    require(name) {
      assert.equal(name, 'electron');
      return {
        contextBridge: {
          exposeInMainWorld(key, value) {
            assert.equal(key, 'consoleCanvasHost');
            bridge = value;
          },
        },
        ipcRenderer: ipc,
      };
    },
  }, { filename: preloadPath });

  assert.equal(Object.isFrozen(bridge), true);
  assert.deepEqual(Object.keys(bridge).sort(), [
    'closeCanvas', 'detachCanvas', 'focusCanvas', 'getSnapshot', 'onCanvasUpdate',
    'reattachCanvas', 'reportState', 'reportTransferReady', 'retryCanvas', 'setCollapsed', 'setPanelWidth',
    'submitInteraction', 'togglePin',
  ]);
  assert.equal('sendAction' in bridge, false, 'M3a preload must not expose M3b actions');

  const snap = await bridge.getSnapshot();
  assert.equal(snap.canvases.length, 1);
  assert.equal(snap.canvases[0].id, 'todos');
  assert.equal('html' in snap.canvases[0], false, 'raw HTML must not cross IPC');
  assert.deepEqual(JSON.parse(JSON.stringify(snap.canvases[0].interactions)), { enabled: true, allowedTypes: ['chess.move'], mode: 'single_pending' });
  assert.equal(snap.hostRole, 'attached');
  assert.deepEqual(JSON.parse(JSON.stringify(snap.detached)), []);
  assert.equal(snap.panelWidth, 531);
  assert.equal(snap.fullScreen, false);

  const badReceipt = await bridge.submitInteraction({ v: 1, type: 'shell.exec' });
  assert.equal(badReceipt.ok, false);
  assert.equal(badReceipt.reason, 'invalid_interaction');
  const validMove = {
    v: 1, type: 'chess.move', eventId: INSTANCE_A, gameId: 'game-1', ply: 0, baseDataRevision: 1, from: 'e2', to: 'e4', promotion: null,
  };
  for (const bad of [
    null, [],
    { ...validMove, v: 2 },
    { ...validMove, eventId: 'not-uuid' },
    { ...validMove, gameId: 'bad space' },
    { ...validMove, ply: -1 },
    { ...validMove, baseDataRevision: -1 },
    { ...validMove, from: 'e2', to: 'e2' },
    { ...validMove, promotion: 'k' },
    { ...validMove, extra: 1 },
  ]) {
    assert.equal((await bridge.submitInteraction(bad)).reason, 'invalid_interaction');
  }
  const goodReceipt = await bridge.submitInteraction(validMove);
  assert.deepEqual(JSON.parse(JSON.stringify(goodReceipt)), {
    ok: true, status: 'queued', canvasId: 'todos', actionId: 'ca_00000000-0000-4000-8000-000000000001', eventId: INSTANCE_A,
  });
  assert.equal(invoked.filter(([ch]) => ch === 'canvas:interaction').length, 1);

  const received = [];
  const stop = bridge.onCanvasUpdate((...args) => received.push(args));
  ipc.emit('canvas:update', { sender: 'secret-ipc-event' }, { type: 'set-data', id: 'todos', instanceId: null, revision: 4, data: { count: 5 }, dataRevision: 3 });
  ipc.emit('canvas:update', { sender: 'secret' }, { type: 'patch', id: 'todos', selector: 'body', html: '<x>' });
  ipc.emit('canvas:update', { sender: 'secret' }, { type: 'set-data', id: 'BAD ID', data: {}, dataRevision: 4 });
  assert.equal(received.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(received[0])), [{ type: 'set-data', id: 'todos', instanceId: null, revision: 4, data: { count: 5 }, dataRevision: 3 }]);
  ipc.emit('canvas:update', {}, { type: 'layout', panelWidth: 700, windowWidth: 1100, fullScreen: false, dragging: true });
  ipc.emit('canvas:update', {}, { type: 'layout', panelWidth: '700', windowWidth: 1100, fullScreen: false, dragging: true });
  assert.equal(received.length, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(received[1])), [{ type: 'layout', panelWidth: 700, windowWidth: 1100, fullScreen: false, dragging: true }]);
  ipc.emit('canvas:update', {}, { type: 'drag-ended', dragId: 1 });
  for (const dragId of [0, '1', -1, 1.5]) ipc.emit('canvas:update', {}, { type: 'drag-ended', dragId });
  assert.equal(received.length, 3);
  assert.deepEqual(JSON.parse(JSON.stringify(received[2])), [{ type: 'drag-ended', dragId: 1 }]);
  ipc.emit('canvas:update', {}, { type: 'navigate', id: 'todos', htmlRevision: 1, page: 2, navSeq: 1 });
  for (const bad of [{ page: '2' }, { page: 201 }, { navSeq: 0 }, { htmlRevision: 0 }, { text: 'drop' }]) {
    ipc.emit('canvas:update', {}, { type: 'navigate', id: 'todos', htmlRevision: 1, page: 2, navSeq: 1, ...bad });
  }
  assert.equal(received.length, 4);
  assert.deepEqual(JSON.parse(JSON.stringify(received[3])), [{ type: 'navigate', id: 'todos', htmlRevision: 1, page: 2, navSeq: 1 }]);
  ipc.emit('canvas:update', {}, {
    type: 'prepare-attach',
    canvas: { id: 'chess', instanceId: INSTANCE_A, revision: 2, title: 'Chess', pinned: false, htmlRevision: 1, dataRevision: 1, data: { fen: 'start' }, html: '<drop>' },
    transferGeneration: 3,
  });
  ipc.emit('canvas:update', {}, { type: 'prepare-attach', canvas: { id: 'chess' }, transferGeneration: 0 });
  ipc.emit('canvas:update', {}, { type: 'prepare-attach', canvas: { id: 'chess', instanceId: null, revision: 1, title: 'C', pinned: false, htmlRevision: 1, dataRevision: 0 }, transferGeneration: 1, extra: true });
  assert.equal(received.length, 5);
  assert.equal(received[4][0].type, 'prepare-attach');
  assert.equal('html' in received[4][0].canvas, false);
  assert.equal(received[4][0].transferGeneration, 3);
  ipc.emit('canvas:update', {}, { type: 'cancel-prepare', id: 'chess', transferGeneration: 3 });
  ipc.emit('canvas:update', {}, { type: 'cancel-prepare', id: 'BAD', transferGeneration: 3 });
  ipc.emit('canvas:update', {}, { type: 'cancel-prepare', id: 'chess', transferGeneration: 0 });
  ipc.emit('canvas:update', {}, { type: 'cancel-prepare', id: 'chess', transferGeneration: 3, extra: 1 });
  assert.equal(received.length, 6);
  assert.deepEqual(JSON.parse(JSON.stringify(received[5])), [{ type: 'cancel-prepare', id: 'chess', transferGeneration: 3 }]);
  ipc.emit('canvas:update', {}, {
    type: 'snapshot',
    hostRole: 'attached',
    canvases: [],
    detached: [
      { id: 'chess', instanceId: INSTANCE_A, title: 'Chess', pinned: true, moving: false, html: '<drop>', data: { drop: true } },
      { id: 'BAD', instanceId: null, title: 'Bad', pinned: false, moving: false },
    ],
    activeId: null,
    selectActive: true,
    collapsed: false,
    panelWidth: 531, windowWidth: 1100, fullScreen: false, dragging: false,
  });
  assert.equal(received.length, 7);
  assert.deepEqual(JSON.parse(JSON.stringify(received[6][0].detached)), [
    { id: 'chess', instanceId: INSTANCE_A, title: 'Chess', pinned: true, moving: false },
  ]);
  assert.equal(received[6][0].selectActive, true);
  ipc.emit('canvas:update', {}, { type: 'action-status', canvasId: 'todos', actionId: `ca_${INSTANCE_A}`, eventId: INSTANCE_A, status: 'delivered', reason: 'ok' });
  for (const bad of [
    { type: 'action-status', canvasId: 'BAD', status: 'delivered' },
    { type: 'action-status', canvasId: 'todos', status: 'bogus' },
    { type: 'action-status', canvasId: 'todos', status: 'delivered', actionId: 'bad' },
    { type: 'action-status', canvasId: 'todos', status: 'delivered', eventId: 'bad' },
    { type: 'action-status', canvasId: 'todos', status: 'delivered', reason: 'bad\nline' },
    { type: 'action-status', canvasId: 'todos', status: 'delivered', extra: 1 },
  ]) ipc.emit('canvas:update', {}, bad);
  assert.equal(received.length, 8);
  assert.deepEqual(JSON.parse(JSON.stringify(received[7][0])), {
    type: 'action-status', canvasId: 'todos', actionId: `ca_${INSTANCE_A}`, eventId: INSTANCE_A, status: 'delivered', reason: 'ok',
  });
  stop();
  assert.equal(ipc.listenerCount('canvas:update'), 0);

  bridge.setCollapsed(true);
  bridge.setCollapsed('yes');
  bridge.setPanelWidth(600);
  bridge.setPanelWidth(Number.NaN);
  bridge.setPanelWidth('600');
  bridge.setPanelWidth(650, { dragging: true, dragId: 1 });
  bridge.setPanelWidth(650, { dragging: true });
  for (const dragId of [0, -1, '1', Infinity, 1.5]) bridge.setPanelWidth(650, { dragging: true, dragId });
  bridge.setPanelWidth(650, { toggleFullScreen: true });
  bridge.setPanelWidth(650, { dragging: 'true' });
  bridge.setPanelWidth(650, { toggleFullScreen: 1 });
  bridge.togglePin('todos');
  bridge.togglePin('../bad');
  bridge.closeCanvas('todos');
  bridge.closeCanvas('');
  bridge.detachCanvas('todos');
  bridge.detachCanvas('BAD ID');
  bridge.reattachCanvas('todos');
  bridge.reattachCanvas('');
  bridge.focusCanvas('todos');
  bridge.focusCanvas('../bad');
  bridge.retryCanvas('todos');
  bridge.retryCanvas('BAD');
  bridge.reportTransferReady({ id: 'todos', instanceId: INSTANCE_A, htmlRevision: 1, transferGeneration: 2 });
  bridge.reportTransferReady({ id: 'todos', instanceId: null, htmlRevision: 1, transferGeneration: 3 });
  for (const bad of [
    null,
    { id: 'BAD', instanceId: null, htmlRevision: 1, transferGeneration: 1 },
    { id: 'todos', instanceId: 'not-a-uuid', htmlRevision: 1, transferGeneration: 1 },
    { id: 'todos', instanceId: null, htmlRevision: 0, transferGeneration: 1 },
    { id: 'todos', instanceId: null, htmlRevision: 1, transferGeneration: 0 },
    { id: 'todos', instanceId: null, htmlRevision: 1, transferGeneration: 1, extra: true },
  ]) bridge.reportTransferReady(bad);
  bridge.reportState({ id: 'todos', htmlRevision: 1, page: 2, navSeq: 1, autoNarrate: false });
  bridge.reportState({ id: null, htmlRevision: null, page: null, navSeq: null, autoNarrate: false });
  bridge.reportState({ id: 'todos', htmlRevision: 1, page: '2' });
  bridge.reportState({ id: 'todos', htmlRevision: 1, page: 2, extra: 'drop-me' });
  bridge.reportState({ id: 'todos', htmlRevision: 0, page: 2 });
  bridge.reportState({ id: 'todos', htmlRevision: 1, page: 201 });
  bridge.reportState({ id: '../bad', htmlRevision: 1, page: 1 });
  bridge.reportState({ id: null, htmlRevision: 1, page: null });
  bridge.reportState({ id: 'todos', htmlRevision: 1, page: 1, autoNarrate: 'yes' });
  assert.deepEqual(JSON.parse(JSON.stringify(sent)), [
    ['canvas:collapse', { collapsed: true }],
    ['canvas:resize', { width: 600 }],
    ['canvas:resize', { width: 650, dragging: true, dragId: 1 }],
    ['canvas:resize', { width: 650, toggleFullScreen: true }],
    ['canvas:pin', { id: 'todos' }],
    ['canvas:close', { id: 'todos' }],
    ['canvas:detach', { id: 'todos' }],
    ['canvas:reattach', { id: 'todos' }],
    ['canvas:focus', { id: 'todos' }],
    ['canvas:retry', { id: 'todos' }],
    ['canvas:transfer-ready', { id: 'todos', instanceId: INSTANCE_A, htmlRevision: 1, transferGeneration: 2 }],
    ['canvas:transfer-ready', { id: 'todos', instanceId: null, htmlRevision: 1, transferGeneration: 3 }],
    ['canvas:state', { id: 'todos', htmlRevision: 1, page: 2, navSeq: 1, autoNarrate: false }],
    ['canvas:state', { id: null, htmlRevision: null, page: null, navSeq: null, autoNarrate: false }],
  ]);
});

test('eval-free set_data updates [data-bind] via textContent only, prevents HTML injection and dispatches canvas:data', () => {
  const nodes = [
    { bind: 'user.name', textContent: '', innerHTML: '', getAttribute(k) { return k === 'data-bind' ? this.bind : null; } },
    { bind: 'stats.count', textContent: '', innerHTML: '', getAttribute(k) { return k === 'data-bind' ? this.bind : null; } },
    { bind: '__proto__.polluted', textContent: 'safe', innerHTML: '', getAttribute(k) { return k === 'data-bind' ? this.bind : null; } },
    { bind: 'missing.key', textContent: 'unchanged', innerHTML: '', getAttribute(k) { return k === 'data-bind' ? this.bind : null; } },
  ];
  const dispatched = [];
  class FakeCustomEvent {
    constructor(type, opts) { this.type = type; this.detail = opts?.detail; }
  }
  const fakeRoot = { querySelectorAll: sel => (sel === '[data-bind]' ? nodes : []) };
  const fakeWindow = { CustomEvent: FakeCustomEvent, dispatchEvent: ev => dispatched.push(ev) };

  const count = applyCanvasData(fakeRoot, { user: { name: '<img src=x onerror=alert(1)>' }, stats: { count: 42 } }, fakeWindow);
  assert.equal(count, 2);
  assert.equal(nodes[0].textContent, '<img src=x onerror=alert(1)>');
  assert.equal(nodes[0].innerHTML, '');
  assert.equal(nodes[1].textContent, '42');
  assert.equal(nodes[2].textContent, 'safe');
  assert.equal(nodes[3].textContent, 'unchanged');
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].type, 'canvas:data');
  assert.deepEqual(dispatched[0].detail, { user: { name: '<img src=x onerror=alert(1)>' }, stats: { count: 42 } });

  // Also execute the actual injected CANVAS_FRAME_HELPER_SOURCE inside vm
  const wrapped = wrapCanvasFrameHtml('<!doctype html><html><body><span data-bind="a.b"></span></body></html>');
  const scriptMatch = wrapped.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'wrapped HTML must inject helper script');
  const listeners = new Map();
  const vmNodes = [{ textContent: '', innerHTML: '', getAttribute: () => 'a.b' }];
  const vmDispatched = [];
  const pongs = [];
  const fakeParent = { role: 'parent', postMessage(msg, target) { pongs.push({ msg, target }); } };
  const sandboxWindow = {
    parent: fakeParent,
    CustomEvent: FakeCustomEvent,
    addEventListener(type, fn) { listeners.set(type, fn); },
    dispatchEvent(ev) { vmDispatched.push(ev); },
  };
  vm.runInNewContext(scriptMatch[1], {
    window: sandboxWindow,
    document: { querySelectorAll: () => vmNodes },
    CustomEvent: FakeCustomEvent,
  });
  const onMessage = listeners.get('message');
  assert.equal(typeof onMessage, 'function');

  // Foreign source is ignored
  onMessage({ source: {}, data: { type: 'canvas:set-data', data: { a: { b: 'spoofed' } } } });
  onMessage({ source: {}, data: { type: 'canvas:ping', seq: 7 } });
  assert.equal(vmNodes[0].textContent, '');
  assert.equal(pongs.length, 0);

  // Parent ping receives pong with exact seq
  onMessage({ source: fakeParent, data: { type: 'canvas:ping', seq: 7 } });
  assert.deepEqual(JSON.parse(JSON.stringify(pongs)), [{ msg: { type: 'canvas:pong', seq: 7 }, target: '*' }]);

  // Parent postMessage updates textContent and dispatches canvas:data
  onMessage({ source: fakeParent, data: { type: 'canvas:set-data', data: { a: { b: '<b>hello</b>' } } } });
  assert.equal(vmNodes[0].textContent, '<b>hello</b>');
  assert.equal(vmNodes[0].innerHTML, '');
  assert.equal(vmDispatched.length, 1);
  assert.deepEqual(vmDispatched[0].detail, { a: { b: '<b>hello</b>' } });
});

test('render-process-gone recreates only canvasView and keeps Voice window alive with restored state', async () => {
  const win = makeMockWindow(1100, 800);
  const session = makeMockSession();
  const ipcMain = makeMockIpcMain();
  let viewSeq = 100;
  const createdViews = [];

  class FakeWebContentsView {
    constructor(options) {
      this.options = options;
      this.webContents = makeMockContents(++viewSeq);
      this.bounds = null;
      this.visible = null;
      createdViews.push(this);
    }
    setBounds(b) { this.bounds = b; }
    setVisible(v) { this.visible = v; }
  }

  const timers = [];
  const logs = [];
  const controller = createCanvasViewController({
    parentWindow: win,
    canvasSession: session,
    WebContentsViewClass: FakeWebContentsView,
    voiceView: win.voiceView,
    screen: makeMockScreen(),
    preloadPath: '/fake/preload-canvas.cjs',
    ipcMain,
    getAppMetrics: () => [{ pid: 9001 }],
    subframePollMs: 0,
    onLog: msg => logs.push(msg),
    setTimer: (fn, ms) => { const entry = { fn, ms, cleared: false }; timers.push(entry); return entry; },
    clearTimer: t => { if (t) t.cleared = true; },
  });

  await controller.init();
  assert.equal(createdViews.length, 1);
  const firstView = createdViews[0];
  assert.equal(firstView.options.webPreferences.contextIsolation, true);
  assert.equal(firstView.options.webPreferences.sandbox, true);
  assert.equal(firstView.options.webPreferences.nodeIntegration, false);
  assert.equal(firstView.options.webPreferences.webviewTag, false);
  assert.equal(firstView.visible, false, 'panel starts hidden when empty');
  assert.equal(firstView.bounds.width, 0, 'panel is 0px when empty');
  assert.deepEqual(win.voiceView.bounds, { x: 0, y: 0, width: 1100, height: 800 }, 'voice view occupies full width when empty');

  // Render a canvas over the dashboard without changing either window or Voice bounds.
  controller.applyRender({ id: 'todos', title: 'Top 5 Todos', html: '<p data-bind="n"></p>', data: { n: 5 }, pinned: true, htmlRevision: 1, dataRevision: 1 });
  assert.equal(firstView.visible, true);
  assert.equal(firstView.bounds.width, DEFAULT_PANEL_WIDTH);
  assert.equal(win.voiceView.bounds.x, 0);
  assert.equal(firstView.bounds.x, 1100 - DEFAULT_PANEL_WIDTH);
  assert.equal(win.voiceView.bounds.width, 1100);
  assert.equal(win.getBounds().width, 1100);

  // Crashed OOPIF iframe process triggers immediate recover-frame without waiting for next render
  firstView.webContents.mainFrame.frames = [{ url: 'app://canvas-frame/todos?rev=1', osProcessId: 9999, isDestroyed: () => false }];
  assert.equal(controller.checkSubframeHealth(), true);
  assert.deepEqual(firstView.webContents.sent.at(-1), ['canvas:update', { type: 'recover-frame', id: 'todos' }]);

  const firstWc = firstView.webContents;
  ipcMain.emit('canvas:resize', { sender: firstWc, senderFrame: firstWc.mainFrame }, { width: 640, dragging: true, dragId: 1 });
  assert.equal(firstView.bounds.width, 1100);
  // Crash canvas host renderer
  const voiceUrlBefore = win.webContents.getURL();
  firstView.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
  assert.equal(win.contentView.children.includes(firstView), false, 'crashed view is detached');
  assert.equal(win.contentView.children.includes(win.voiceView), true, 'voice view stays attached');
  assert.equal(win.webContents.isDestroyed(), false, 'Voice webContents stays alive');
  assert.equal(win.webContents.getURL(), voiceUrlBefore, 'Voice view is untouched');
  assert.equal(firstView.webContents.isDestroyed(), true, 'detached canvas contents must be closed');
  assert.equal(timers[0].cleared, true, 'crash clears the capture timeout');
  const recovery = timers.find(timer => !timer.cleared && timer.ms === 0);
  assert.ok(recovery, 'first crash recovers immediately');

  // Execute recovery timer
  recovery.fn();
  assert.equal(createdViews.length, 2);
  const secondView = createdViews[1];
  assert.equal(win.contentView.children.includes(secondView), true);
  assert.equal(secondView.visible, true);
  assert.equal(secondView.bounds.width, DEFAULT_PANEL_WIDTH);
  assert.equal(controller.getSnapshot().dragging, false);

  // Old crashed view IPC is rejected; new view IPC succeeds and restores snapshot
  assert.throws(() => ipcMain.invoke('canvas:snapshot', { sender: firstView.webContents, senderFrame: firstView.webContents.mainFrame }), /Untrusted/);
  const restored = ipcMain.invoke('canvas:snapshot', { sender: secondView.webContents, senderFrame: secondView.webContents.mainFrame });
  assert.equal(restored.canvases.length, 1);
  assert.equal(restored.canvases[0].id, 'todos');
  assert.equal(restored.canvases[0].pinned, true);

  // Collapse, pin, and close via trusted IPC -> voice view expands back cleanly
  ipcMain.emit('canvas:collapse', { sender: secondView.webContents, senderFrame: secondView.webContents.mainFrame }, { collapsed: true });
  assert.equal(secondView.bounds.width, COLLAPSED_WIDTH);
  assert.equal(win.voiceView.bounds.width, 1100);
  ipcMain.emit('canvas:close', { sender: secondView.webContents, senderFrame: secondView.webContents.mainFrame }, { id: 'todos' });
  assert.equal(secondView.visible, false, 'closing last canvas hides panel to 0px');
  assert.equal(secondView.bounds.width, 0);
  assert.deepEqual(win.voiceView.bounds, { x: 0, y: 0, width: 1100, height: 800 }, 'voice view restores full width');
  assert.ok(logs.some(line => line.includes('crashed')));

  // Overlay layout invariant
  const layout = computePanelLayout({ width: 1100, height: 800, openCount: 1, collapsed: false });
  assert.equal(layout.voiceBounds.x, 0);
  assert.equal(layout.canvasBounds.x + layout.canvasBounds.width, 1100);
  assert.equal(layout.voiceBounds.width, 1100);

  controller.destroy();
});

test('opening, tab updates, collapse and last close keep window and dashboard bounds unchanged', async () => {
  const { win, controller, render, send } = await layoutFixture();
  const original = win.getBounds();
  const dashboard = { ...win.voiceView.bounds };
  render('one');
  render('two');
  controller.applySnapshot([{ id: 'one', html: 'One' }, { id: 'two', html: 'Two' }]);
  assert.equal(controller.getView().bounds.width, 531);
  send('canvas:collapse', { collapsed: true });
  assert.equal(controller.getView().bounds.width, COLLAPSED_WIDTH);
  send('canvas:collapse', { collapsed: false });
  controller.applyClose('one');
  controller.applyClose('two');
  assert.equal(controller.getView().visible, false);
  assert.deepEqual(win.getBounds(), original);
  assert.deepEqual(win.voiceView.bounds, dashboard);
  assert.deepEqual(win.changes, []);
  controller.destroy();
});

test('overlay stays within the content area at screen edges and below the panel minimum', async () => {
  for (const width of [320, 360, 500, 1100]) {
    const win = makeMockWindow(width + 20, 830);
    win.bounds.x = -1800;
    win.frameWidth = 20;
    win.frameHeight = 30;
    const original = win.getBounds();
    const { controller, render } = await layoutFixture({ win });
    render('one');
    const panel = controller.getView().bounds;
    assert.equal(panel.width, Math.min(width, DEFAULT_PANEL_WIDTH));
    assert.equal(panel.x + panel.width, width);
    assert.equal(panel.y, 0);
    assert.equal(panel.height, 800);
    assert.deepEqual(win.voiceView.bounds, { x: 0, y: 0, width, height: 800 });
    controller.applyMissing();
    assert.deepEqual(win.getBounds(), original);
    controller.destroy();
  }
});

test('maximized and native full-screen windows also overlay and never resize the dashboard', async () => {
  for (const mode of ['maximized', 'fullscreen', 'simple-fullscreen']) {
    const { win, controller, render, send } = await layoutFixture();
    render('one');
    win.fixed = mode;
    win.bounds = { x: 0, y: 0, width: 2400, height: 1400 };
    win.emit('enter-full-screen');
    assert.equal(win.voiceView.bounds.width, 2400);
    assert.equal(controller.getView().bounds.x, 2400 - DEFAULT_PANEL_WIDTH);
    send('canvas:collapse', { collapsed: true });
    win.fixed = null;
    win.bounds = { x: 100, y: 50, width: 1100, height: 800 };
    win.emit('leave-full-screen');
    assert.equal(win.voiceView.bounds.width, 1100);
    assert.deepEqual(win.changes, []);
    controller.destroy();
  }
});

test('widths clamp to the window and snap only within 40 px of full width', () => {
  for (const [requested, expected] of [[-1, 360], [360, 360], [531.4, 531], [1059, 1059], [1060, 1100], [1099, 1100], [1e9, 1100], [NaN, 531]]) {
    assert.equal(normalizePanelWidth(requested, 1100), expected);
  }
  assert.equal(normalizePanelWidth(531, 300), 300);
  assert.equal(normalizePanelWidth(531, 0), 0);
});

test('trusted resize IPC clamps and persists while rejecting malformed payloads and foreign frames', async () => {
  const saved = [];
  const { win, controller, render, send, ipcMain } = await layoutFixture({ panelWidth: 620, onPanelWidthChange: width => saved.push(width) });
  render('one');
  const wc = controller.getView().webContents;
  ipcMain.emit('canvas:resize', { sender: wc, senderFrame: { ...wc.mainFrame } }, { width: 800 });
  for (const width of [null, '800', NaN, Infinity]) send('canvas:resize', { width });
  send('canvas:resize', { width: 800, dragging: 'true' });
  send('canvas:resize', { width: 800, toggleFullScreen: 1, dragging: false });
  for (const dragId of [0, -1, '1', Infinity, 1.5]) send('canvas:resize', { width: 800, dragging: true, dragId });
  assert.equal(controller.getSnapshot().dragging, false);
  assert.deepEqual(saved, []);
  send('canvas:resize', { width: 680, dragging: false });
  send('canvas:resize', { width: -100, dragging: false });
  assert.equal(controller.getView().bounds.width, MIN_PANEL_WIDTH);
  send('canvas:resize', { width: 1e9, dragging: false });
  assert.equal(controller.getView().bounds.width, 1100);
  assert.deepEqual(saved, [680, MIN_PANEL_WIDTH, MIN_PANEL_WIDTH]);
  assert.equal(win.voiceView.bounds.width, 1100);
  send('canvas:collapse', { collapsed: true });
  send('canvas:resize', { width: 600, dragging: true, dragId: 1 });
  assert.equal(controller.getView().bounds.width, COLLAPSED_WIDTH);
  controller.destroy();
  assert.equal(ipcMain.listenerCount('canvas:resize'), 0);
});

test('full-screen toggle and snapped widths restore the previous non-full width', async () => {
  const { controller, render, send } = await layoutFixture({ panelWidth: 640 });
  render('one');
  const toggle = () => send('canvas:resize', { width: controller.getSnapshot().panelWidth, toggleFullScreen: true, dragging: false });
  toggle();
  assert.equal(controller.getView().bounds.width, 1100);
  assert.equal(controller.getSnapshot().fullScreen, true);
  toggle();
  assert.equal(controller.getView().bounds.width, 640);
  send('canvas:resize', { width: 800, dragging: false });
  send('canvas:resize', { width: 1060, dragging: false });
  toggle();
  assert.equal(controller.getView().bounds.width, 800);
  controller.destroy();
});

test('scrim draws inside the dashboard, passes through clicks, and removes stale CSS after collapse or navigation', async () => {
  const { win, controller, render, send } = await layoutFixture();
  render('one');
  for (const [width, expected] of [[900, false], [901, true], [1000, true], [1100, false], [700, false]]) {
    send('canvas:resize', { width, dragging: false });
    await Promise.resolve();
    assert.equal(win.webContents.insertedCss.size, Number(expected));
    for (const css of win.webContents.insertedCss.values()) assert.match(css, /pointer-events: none/);
    assert.deepEqual(win.contentView.children, [win.voiceView, controller.getView()], 'no native scrim can intercept dashboard clicks');
  }
  send('canvas:resize', { width: 1000, dragging: false });
  send('canvas:collapse', { collapsed: true });
  await Promise.resolve();
  assert.equal(win.webContents.insertedCss.size, 0, 'an insertion resolving after collapse is removed');
  send('canvas:collapse', { collapsed: false });
  await Promise.resolve();
  win.webContents.emit('did-finish-load');
  await Promise.resolve();
  assert.equal(win.webContents.insertedCss.size, 1, 'navigation reapplies only one scrim');
  controller.destroy();
  assert.equal(win.webContents.insertedCss.size, 0);
  assert.equal(win.webContents.listenerCount('did-finish-load'), 0);
});

test('drag capture expands the trusted host across the window and ends on stop and collapse', async () => {
  const { win, controller, render, send } = await layoutFixture();
  render('one');
  send('canvas:resize', { width: 640, dragging: true, dragId: 1 });
  assert.deepEqual(controller.getView().bounds, win.voiceView.bounds);
  assert.equal(controller.getSnapshot().panelWidth, 640);
  send('canvas:resize', { width: 700, dragging: false, dragId: 1 });
  assert.equal(controller.getView().bounds.width, 700);
  send('canvas:resize', { width: 700, dragging: true, dragId: 2 });
  send('canvas:collapse', { collapsed: true });
  assert.equal(controller.getSnapshot().dragging, false);
  assert.equal(controller.getView().bounds.width, COLLAPSED_WIDTH);
  controller.destroy();
});

test('chosen width and explicit full-screen mode survive settings saves and controller restarts', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'console-canvas-width-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filename = join(dir, 'config.json');
  saveConfig(filename, { allowedOrigin: 'https://voice.example' });
  const persist = (panelWidth, fullScreen) => saveConfig(filename, { ...loadConfig(filename), canvas: { panelWidth, fullScreen } });
  const first = await layoutFixture({ panelWidth: loadConfig(filename).canvas.panelWidth, onPanelWidthChange: persist });
  first.render('one');
  first.send('canvas:resize', { width: 720, dragging: false });
  first.controller.destroy();
  saveConfig(filename, mergeSettings(loadConfig(filename), { appearance: { translucency: 0.5 } }));
  const second = await layoutFixture({ ...loadConfig(filename).canvas, onPanelWidthChange: persist });
  second.render('one');
  assert.equal(second.controller.getView().bounds.width, 720);
  second.send('canvas:resize', { width: 720, toggleFullScreen: true, dragging: false });
  second.controller.destroy();
  const third = await layoutFixture(loadConfig(filename).canvas);
  third.render('one');
  assert.equal(third.controller.getView().bounds.width, 1100);
  third.send('canvas:resize', { width: 1100, toggleFullScreen: true, dragging: false });
  assert.equal(third.controller.getView().bounds.width, 720);
  third.controller.destroy();
});

test('window resize clamps only the display, preserves the chosen width and mode, and never writes config', async () => {
  const saved = [];
  const { win, controller, render, send } = await layoutFixture({ onPanelWidthChange: (...value) => saved.push(value) });
  render('one');
  for (const width of [500, 400, 1400, 550]) {
    win.bounds.width = width;
    win.emit('resize');
    assert.equal(controller.getView().bounds.width, Math.min(width, 531));
    assert.equal(controller.getSnapshot().preferredWidth, 531);
    assert.equal(controller.getSnapshot().fullScreen, false);
    assert.deepEqual(saved, []);
  }
  send('canvas:resize', { width: 531, toggleFullScreen: true });
  assert.deepEqual(saved, [[531, true]]);
  for (const width of [500, 1400]) {
    win.bounds.width = width;
    win.emit('resize');
    assert.equal(controller.getView().bounds.width, width);
    assert.equal(controller.getSnapshot().preferredWidth, 531);
    assert.equal(controller.getSnapshot().fullScreen, true);
    assert.equal(saved.length, 1);
  }
  send('canvas:resize', { width: 1400, toggleFullScreen: true });
  assert.equal(controller.getView().bounds.width, 531);
  controller.destroy();
});

test('drag previews never change the preference or full-screen mode; only the final drag end persists and snaps', async () => {
  const saved = [];
  const { controller, render, send } = await layoutFixture({ panelWidth: 640, onPanelWidthChange: (...value) => saved.push(value) });
  render('one');
  send('canvas:resize', { width: 800, dragging: true, dragId: 1 });
  send('canvas:resize', { width: 1070, dragging: true, dragId: 1 });
  assert.equal(controller.getSnapshot().fullScreen, false);
  assert.equal(controller.getSnapshot().preferredWidth, 640);
  assert.equal(controller.getSnapshot().panelWidth, 1070);
  assert.deepEqual(saved, []);
  send('canvas:resize', { width: 1070, dragging: false, dragId: 1 });
  assert.equal(controller.getSnapshot().fullScreen, true);
  assert.deepEqual(saved, [[640, true]]);
  send('canvas:resize', { width: 1100, toggleFullScreen: true });
  assert.equal(controller.getView().bounds.width, 640);
  controller.destroy();
});

test('host reload cancels capture and allows a fresh renderer to restart gesture numbering', async () => {
  const { controller, render, send } = await layoutFixture();
  render('one');
  send('canvas:resize', { width: 800, dragging: true, dragId: 1 });
  await controller.reloadAssets();
  assert.equal(controller.getSnapshot().dragging, false);
  assert.equal(controller.getView().bounds.width, 531);
  controller.getView().webContents.emit('did-finish-load');
  send('canvas:resize', { width: 700, dragging: true, dragId: 1 });
  assert.equal(controller.getSnapshot().dragging, true);
  controller.destroy();
});

function fakeTimers() {
  let time = 0;
  const timers = new Map();
  let sequence = 0;
  return {
    setTimer(fn, delay) { const id = ++sequence; timers.set(id, { fn, due: time + delay }); return id; },
    clearTimer(id) { timers.delete(id); },
    advance(delay) {
      time += delay;
      for (const [id, timer] of [...timers]) {
        if (timer.due <= time && timers.delete(id)) timer.fn();
      }
    },
    get size() { return timers.size; },
  };
}

for (const ending of ['blur', 'unresponsive', 'timeout', 'render-process-gone']) {
  test(`native drag capture clears on ${ending}, even when renderer cleanup cannot run`, async () => {
    const clock = fakeTimers();
    const saved = [];
    const { win, controller, render, send } = await layoutFixture({
      setTimer: clock.setTimer, clearTimer: clock.clearTimer, onPanelWidthChange: (...value) => saved.push(value),
    });
    render('one');
    const view = controller.getView();
    send('canvas:resize', { width: 800, dragging: true, dragId: 1 });
    assert.deepEqual(view.bounds, win.voiceView.bounds);
    if (ending === 'blur') win.emit('blur');
    else if (ending === 'timeout') {
      clock.advance(CANVAS_DRAG_TIMEOUT_MS - 1);
      assert.equal(controller.getSnapshot().dragging, true);
      send('canvas:resize', { width: 810, dragging: true, dragId: 1 });
      clock.advance(CANVAS_DRAG_TIMEOUT_MS - 1);
      assert.equal(controller.getSnapshot().dragging, true, 'movement renews the inactivity deadline');
      clock.advance(1);
    } else view.webContents.emit(ending, {}, { reason: 'crashed' });
    assert.equal(controller.getSnapshot().dragging, false);
    assert.equal(controller.getSnapshot().preferredWidth, 531);
    assert.deepEqual(saved, [], 'an aborted preview must not persist');
    if (ending === 'render-process-gone') {
      assert.equal(win.contentView.children.includes(view), false);
      assert.equal(view.webContents.isDestroyed(), true);
    } else {
      assert.equal(view.bounds.width, 531);
      assert.ok(view.webContents.sent.some(([, update]) => update.type === 'drag-ended' && update.dragId === 1));
      send('canvas:resize', { width: 900, dragging: true, dragId: 1 });
      send('canvas:resize', { width: 900, dragging: false, dragId: 1 });
      assert.equal(controller.getSnapshot().dragging, false, 'queued events cannot revive an aborted drag');
      send('canvas:resize', { width: 700, dragging: true, dragId: 2 });
      assert.equal(controller.getSnapshot().dragging, true, 'a new gesture can start');
    }
    controller.destroy();
    assert.equal(clock.size, 0);
    assert.equal(win.listenerCount('blur'), 0);
  });
}

test('canvas-host keeps user selected tab across snapshots and recovers a dead iframe without waiting for next render', async () => {
  class FakeElement {
    constructor(tag = 'div', id = '') {
      this.tag = tag;
      this.id = id;
      this.className = '';
      this.hidden = false;
      this.textContent = '';
      this.title = '';
      this.src = '';
      this.style = {};
      this.firstElementChild = { textContent: '' };
      this.attrs = new Map();
      this.children = [];
      this.listeners = new Map();
      this.contentWindow = tag === 'iframe' ? { posted: [], postMessage(msg, target) { this.posted.push({ msg, target }); } } : null;
    }
    setAttribute(k, v) { this.attrs.set(k, v); }
    getAttribute(k) { return this.attrs.get(k) ?? null; }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    emit(type, ev = {}) {
      for (const fn of this.listeners.get(type) || []) fn(ev);
    }
    append(...nodes) { this.children.push(...nodes); for (const node of nodes) node.parentElement = this; }
    remove() { this.parentElement.children = this.parentElement.children.filter(node => node !== this); this.parentElement = null; }
    replaceChildren(...nodes) { this.children = [...nodes]; }
    setPointerCapture(id) { this.capturedPointer = id; }
    hasPointerCapture(id) { return this.capturedPointer === id; }
    releasePointerCapture(id) { if (this.capturedPointer === id) this.capturedPointer = null; }
  }

  const body = new FakeElement('body');
  const byId = new Map([
    ['panel', new FakeElement('section', 'panel')],
    ['collapsedRail', new FakeElement('div', 'collapsedRail')],
    ['railCount', new FakeElement('span', 'railCount')],
    ['reloadButton', new FakeElement('button', 'reloadButton')],
    ['collapseButton', new FakeElement('button', 'collapseButton')],
    ['expandButton', new FakeElement('button', 'expandButton')],
    ['tabBar', new FakeElement('nav', 'tabBar')],
    ['stage', new FakeElement('main', 'stage')],
    ['resizeHandle', new FakeElement('div', 'resizeHandle')],
    ['fullScreenButton', new FakeElement('button', 'fullScreenButton')],
    ['fullScreenIcon', new FakeElement('path', 'fullScreenIcon')],
  ]);
  const windowListeners = new Map();
  let updateCb;
  const intervals = new Map();
  let nextIntervalId = 0;
  const resized = [];

  const initialSnapshot = {
    type: 'snapshot',
    canvases: [
      { id: 'alpha', title: 'Alpha', pinned: false, htmlRevision: 1, dataRevision: 0, data: null },
      { id: 'beta', title: 'Beta', pinned: false, htmlRevision: 1, dataRevision: 1, data: { x: 1 } },
    ],
    activeId: 'alpha',
    collapsed: false,
    panelWidth: 531, windowWidth: 1100, fullScreen: false, dragging: false,
  };

  const hostJsPath = fileURLToPath(new URL('../src/canvas-host.js', import.meta.url));
  vm.runInNewContext(readFileSync(hostJsPath, 'utf8'), {
    document: {
      body,
      getElementById: id => byId.get(id) || null,
      createElement: tag => new FakeElement(tag),
    },
    window: {
      consoleCanvasHost: {
        onCanvasUpdate: fn => { updateCb = fn; return () => {}; },
        getSnapshot: async () => initialSnapshot,
        setCollapsed() {},
        togglePin() {},
        closeCanvas() {},
        setPanelWidth: (width, options) => resized.push({ width, ...options }),
      },
      innerWidth: 531,
      addEventListener(type, fn) {
        if (!windowListeners.has(type)) windowListeners.set(type, []);
        windowListeners.get(type).push(fn);
      },
    },
    setInterval: (fn, ms) => { const id = ++nextIntervalId; intervals.set(id, { fn, ms }); return id; },
    clearInterval: id => { intervals.delete(id); },
  }, { filename: hostJsPath });

  await Promise.resolve();
  const handle = byId.get('resizeHandle');
  const emitWindow = (type, event = {}) => { for (const listener of windowListeners.get(type) || []) listener(event); };
  handle.emit('pointerdown', { button: 0, pointerId: 1, screenX: 100, preventDefault() {} });
  assert.equal(body.children.length, 1);
  assert.equal(body.children[0].className, 'drag-capture');
  emitWindow('pointermove', { pointerId: 2, screenX: 50 });
  emitWindow('pointermove', { pointerId: 1, screenX: 50 });
  emitWindow('pointerup');
  assert.equal(body.children.length, 0);
  assert.equal(handle.capturedPointer, null);
  emitWindow('pointermove', { pointerId: 1, screenX: 0 });
  handle.emit('keydown', { key: 'ArrowRight', preventDefault() {} });
  assert.deepEqual(resized, [{ width: 531, dragging: true, dragId: 1 }, { width: 581, dragging: true, dragId: 1 },
    { width: 581, dragging: false, dragId: 1 }, { width: 511, dragging: false }]);
  for (const ending of ['pointerleave', 'pointercancel', 'blur', 'pagehide', 'pointerout', 'lostpointercapture']) {
    handle.emit('pointerdown', { button: 0, pointerId: 1, screenX: 100, preventDefault() {} });
    assert.equal(body.children.length, 1);
    assert.equal(body.children[0].className, 'drag-capture');
    if (ending === 'lostpointercapture') handle.emit(ending, { pointerId: 1 });
    else emitWindow(ending, { relatedTarget: null });
    assert.equal(body.children.length, 0);
    assert.equal(resized.at(-1).dragging, false);
  }
  handle.emit('pointerdown', { button: 0, pointerId: 1, screenX: 100, preventDefault() {} });
  const activeDragId = resized.at(-1).dragId;
  updateCb({ type: 'layout', panelWidth: 531, windowWidth: 1100, fullScreen: false, dragging: false });
  assert.equal(body.children.length, 1, 'an earlier layout message cannot cancel a newly started drag');
  updateCb({ type: 'drag-ended', dragId: activeDragId - 1 });
  assert.equal(body.children.length, 1, 'an earlier cancellation cannot end the current drag');
  const beforeCancel = resized.length;
  updateCb({ type: 'drag-ended', dragId: activeDragId });
  assert.equal(body.children.length, 0);
  assert.equal(resized.length, beforeCancel, 'forced cleanup must not commit a stale preview');
  const fullScreenButton = byId.get('fullScreenButton');
  fullScreenButton.emit('click');
  assert.equal(resized.at(-1).toggleFullScreen, true);
  updateCb({ type: 'layout', panelWidth: 1100, windowWidth: 1100, fullScreen: true, dragging: false });
  assert.equal(fullScreenButton.getAttribute('aria-label'), 'Exit full screen');
  assert.equal(fullScreenButton.getAttribute('aria-pressed'), 'true');
  assert.equal(byId.get('fullScreenIcon').getAttribute('d'), 'M3 8h5V3m8 0v5h5M8 21v-5H3m13 5v-5h5');
  handle.emit('dblclick');
  assert.equal(resized.at(-1).toggleFullScreen, true);
  updateCb({ type: 'layout', panelWidth: 531, windowWidth: 1100, fullScreen: false, dragging: false });
  assert.equal(fullScreenButton.getAttribute('aria-label'), 'Full screen');
  assert.equal(fullScreenButton.getAttribute('aria-pressed'), 'false');
  assert.equal(byId.get('tabBar').children[0].children.length, 3, 'active tab has pin and close');
  assert.equal(byId.get('tabBar').children[1].children.length, 1, 'inactive tab is plain text');
  const stage = byId.get('stage');
  const tabBar = byId.get('tabBar');
  assert.equal(stage.children[0].src, 'app://canvas-frame/alpha?rev=1');

  // User clicks Beta tab
  tabBar.children[1].children[0].emit('click');
  const betaFrame1 = stage.children[0];
  assert.equal(betaFrame1.src, 'app://canvas-frame/beta?rev=1');
  betaFrame1.emit('load');
  assert.deepEqual(JSON.parse(JSON.stringify(betaFrame1.contentWindow.posted[0].msg)), { type: 'canvas:set-data', data: { x: 1 } });

  // A new snapshot arrives with activeId: 'alpha' -> Beta stays selected!
  updateCb({
    type: 'snapshot',
    canvases: [
      { id: 'alpha', title: 'Alpha', pinned: true, htmlRevision: 1, dataRevision: 0, data: null },
      { id: 'beta', title: 'Beta', pinned: false, htmlRevision: 1, dataRevision: 1, data: { x: 1 } },
    ],
    activeId: 'alpha',
    collapsed: false,
  });
  assert.equal(stage.children[0], betaFrame1, 'user-selected Beta tab must not jump back to Alpha');

  // Simulate dead iframe (misses 2 consecutive heartbeat pongs without any new render)
  const tickHeartbeat = () => { for (const entry of [...intervals.values()]) entry.fn(); };
  tickHeartbeat(); // sends ping 1
  tickHeartbeat(); // misses pong 1, sends ping 2
  tickHeartbeat(); // misses pong 2 -> triggers automatic remount!
  const betaFrame2 = stage.children[0];
  assert.notEqual(betaFrame2, betaFrame1, 'crashed iframe must be remounted automatically without waiting for next render');
  assert.equal(betaFrame2.src, 'app://canvas-frame/beta?rev=1');
  betaFrame2.emit('load');
  assert.deepEqual(JSON.parse(JSON.stringify(betaFrame2.contentWindow.posted[0].msg)), { type: 'canvas:set-data', data: { x: 1 } });

  // Also test main-initiated recover-frame
  updateCb({ type: 'recover-frame', id: 'beta' });
  const betaFrame3 = stage.children[0];
  assert.notEqual(betaFrame3, betaFrame2);

  // When Beta closes, selection falls back cleanly to Alpha
  updateCb({
    type: 'snapshot',
    canvases: [{ id: 'alpha', title: 'Alpha', pinned: true, htmlRevision: 1, dataRevision: 0, data: null }],
    activeId: 'alpha',
    collapsed: false,
  });
  assert.equal(stage.children[0].src, 'app://canvas-frame/alpha?rev=1');
});

test('canvas client handles 404 endpoints quietly and syncs live HTTP + SSE updates from a mock server', async t => {
  // 1. Missing endpoints (404): hidden and quiet
  const missingServer = http.createServer((_req, res) => {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });
  await new Promise(resolve => missingServer.listen(0, '127.0.0.1', resolve));
  t.after(() => missingServer.close());
  const missingOrigin = `http://127.0.0.1:${missingServer.address().port}`;

  let missingCount = 0;
  let errorCount = 0;
  const missingDone = new Promise(resolve => {
    const client = createCanvasClient({
      origin: missingOrigin,
      missingRetryMs: 60_000,
      onMissing: () => { missingCount++; client.stop(); resolve(); },
      onError: () => { errorCount++; },
    });
    client.start();
  });
  await missingDone;
  assert.equal(missingCount, 1);
  assert.equal(errorCount, 0, '404 must stay quiet and not trigger errors');

  // 2. Live HTTP GET /api/canvas + SSE /api/canvas/events
  let sseRes;
  const liveServer = http.createServer((req, res) => {
    if (req.url === '/api/canvas') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        canvases: [{ id: 'init', title: 'Initial', html: '<p>Hi</p>', data: null, pinned: false, htmlRevision: 1, dataRevision: 0 }],
      }));
      return;
    }
    if (req.url === '/api/canvas/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store' });
      res.flushHeaders();
      sseRes = res;
      res.write(`event: snapshot\ndata: ${JSON.stringify({ canvases: [{ id: 'init' }] })}\n\n`);
      res.write(`event: render\ndata: ${JSON.stringify({ canvas: { id: 'todos', title: 'Todos', html: '<b data-bind="n"></b>', data: null, pinned: true, htmlRevision: 1, dataRevision: 0 }, evicted: null })}\n\n`);
      res.write(`event: set-data\ndata: ${JSON.stringify({ id: 'todos', data: { n: 3 }, dataRevision: 1 })}\n\n`);
      res.write(`event: navigate\ndata: ${JSON.stringify({ id: 'todos', htmlRevision: 1, page: 2, navSeq: 4 })}\n\n`);
      res.write(`event: close\ndata: ${JSON.stringify({ id: 'init' })}\n\n`);
      return;
    }
    res.writeHead(404); res.end();
  });
  await new Promise(resolve => liveServer.listen(0, '127.0.0.1', resolve));
  t.after(() => { try { sseRes?.end(); } catch {} liveServer.close(); });
  const liveOrigin = `http://127.0.0.1:${liveServer.address().port}`;

  const events = [];
  const allReceived = new Promise(resolve => {
    const client = createCanvasClient({
      origin: liveOrigin,
      onSnapshot: list => events.push(['snapshot', list.map(c => c.id)]),
      onRender: c => events.push(['render', c.id]),
      onSetData: p => events.push(['set-data', p.id, p.data]),
      onNavigate: p => events.push(['navigate', p.id, p.page, p.navSeq]),
      onClose: id => {
        events.push(['close', id]);
        client.stop();
        resolve();
      },
    });
    t.after(() => client.stop());
    client.start();
  });
  await allReceived;
  assert.deepEqual(events, [
    ['snapshot', ['init']],
    ['render', 'todos'],
    ['set-data', 'todos', { n: 3 }],
    ['navigate', 'todos', 2, 4],
    ['close', 'init'],
  ]);

  // Bounds sanity check
  assert.deepEqual(computeCanvasBounds({ width: 1100, height: 800, openCount: 0, collapsed: false }),
    { visible: false, bounds: { x: 1100, y: 0, width: 0, height: 800 } });
  assert.deepEqual(computeCanvasBounds({ width: 1100, height: 800, openCount: 2, collapsed: true }),
    { visible: true, bounds: { x: 1100 - COLLAPSED_WIDTH, y: 0, width: COLLAPSED_WIDTH, height: 800 } });
});

test('canvas-host debounces integer-only canvas:page, rate-limits at 5/s, drops frame strings, and syncs tab switch and collapse', async () => {
  const hostHtml = readFileSync(new URL('../src/canvas-host.html', import.meta.url), 'utf8');
  assert.doesNotMatch(hostHtml, /narrate|readButton/i, 'PR 1b must not ship dead narration buttons');

  class FakeElement {
    constructor(tag, id = '') {
      this.tagName = tag.toUpperCase();
      this.id = id;
      this.className = '';
      this.hidden = false;
      this.textContent = '';
      this.title = '';
      this.src = '';
      this.style = {};
      this.attrs = new Map();
      this.listeners = new Map();
      this.children = [];
      this.contentWindow = { posted: [], postMessage(msg) { this.posted.push(JSON.parse(JSON.stringify(msg))); } };
    }
    setAttribute(k, v) { this.attrs.set(k, String(v)); }
    getAttribute(k) { return this.attrs.get(k) ?? null; }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    emit(type, ev = {}) { for (const fn of this.listeners.get(type) || []) fn(ev); }
    append(...nodes) { this.children.push(...nodes); }
    replaceChildren(...nodes) { this.children = [...nodes]; }
  }

  const byId = new Map([
    ['panel', new FakeElement('section', 'panel')],
    ['collapsedRail', new FakeElement('div', 'collapsedRail')],
    ['railCount', new FakeElement('span', 'railCount')],
    ['reloadButton', new FakeElement('button', 'reloadButton')],
    ['collapseButton', new FakeElement('button', 'collapseButton')],
    ['expandButton', new FakeElement('button', 'expandButton')],
    ['tabBar', new FakeElement('nav', 'tabBar')],
    ['stage', new FakeElement('main', 'stage')],
    ['resizeHandle', new FakeElement('div', 'resizeHandle')],
    ['fullScreenButton', new FakeElement('button', 'fullScreenButton')],
    ['fullScreenIcon', new FakeElement('path', 'fullScreenIcon')],
  ]);
  const windowListeners = new Map();
  let updateCb;
  const reported = [];
  const timeouts = new Map();
  let nextTimerId = 0;
  let fakeNow = 10_000;

  const snapshot = {
    type: 'snapshot',
    canvases: [
      { id: 'wt', title: 'Walkthrough', pinned: false, htmlRevision: 2, dataRevision: 0, data: null, hasManifest: true, pageCount: 6 },
      { id: 'plain', title: 'Plain', pinned: false, htmlRevision: 1, dataRevision: 0, data: null, hasManifest: false, pageCount: 0 },
    ],
    activeId: 'wt',
    collapsed: false,
    panelWidth: 531, windowWidth: 1100, fullScreen: false, dragging: false,
  };

  const hostJsPath = fileURLToPath(new URL('../src/canvas-host.js', import.meta.url));
  vm.runInNewContext(readFileSync(hostJsPath, 'utf8'), {
    document: {
      body: new FakeElement('body'),
      getElementById: id => byId.get(id) || null,
      createElement: tag => new FakeElement(tag),
    },
    window: {
      consoleCanvasHost: {
        onCanvasUpdate: fn => { updateCb = fn; return () => {}; },
        getSnapshot: async () => snapshot,
        setCollapsed() {},
        togglePin() {},
        closeCanvas() {},
        setPanelWidth() {},
        reportState: state => reported.push(JSON.parse(JSON.stringify(state))),
      },
      innerWidth: 531,
      addEventListener(type, fn) {
        if (!windowListeners.has(type)) windowListeners.set(type, []);
        windowListeners.get(type).push(fn);
      },
    },
    Date: { now: () => fakeNow },
    setTimeout: (fn, ms) => { const id = ++nextTimerId; timeouts.set(id, { fn, at: fakeNow + ms }); return id; },
    clearTimeout: id => { timeouts.delete(id); },
    setInterval: () => 0,
    clearInterval: () => {},
  }, { filename: hostJsPath });

  await Promise.resolve();
  const emitMessage = (source, data) => {
    for (const fn of windowListeners.get('message') || []) fn({ source, data });
  };
  const flushTimers = advanceMs => {
    fakeNow += advanceMs;
    for (const [id, timer] of [...timeouts.entries()]) {
      if (timer.at <= fakeNow) {
        timeouts.delete(id);
        timer.fn();
      }
    }
  };

  // Initial snapshot reports active tab with page: null
  assert.deepEqual(reported, [{ id: 'wt', htmlRevision: 2, page: null, navSeq: null, autoNarrate: false }]);
  const frameWin = byId.get('stage').children[0].contentWindow;

  // Frame strings, extra fields, out-of-range ints, oversized payloads, and foreign source are dropped
  emitMessage({ foreign: true }, { type: 'canvas:page', page: 2, total: 6, navSeq: null });
  emitMessage(frameWin, { type: 'canvas:page', page: '2', total: 6, navSeq: null });
  emitMessage(frameWin, { type: 'canvas:page', page: 2, total: '6', navSeq: null });
  emitMessage(frameWin, { type: 'canvas:page', page: 2, total: 6, navSeq: '1' });
  emitMessage(frameWin, { type: 'canvas:page', page: 2, total: 6, text: 'hostile'.repeat(5000) });
  emitMessage(frameWin, { type: 'canvas:page', page: 7, total: 7, navSeq: null });
  emitMessage(frameWin, { type: 'canvas:page', page: 0, total: 6, navSeq: null });
  flushTimers(500);
  assert.equal(reported.length, 1, 'malformed and foreign canvas:page messages must be dropped');

  // Rapid valid flips coalesce via 150 ms trailing debounce
  emitMessage(frameWin, { type: 'canvas:page', page: 2, total: 6, navSeq: null });
  flushTimers(50);
  emitMessage(frameWin, { type: 'canvas:page', page: 4, total: 6, navSeq: null });
  assert.equal(reported.length, 1);
  flushTimers(150);
  assert.equal(reported.length, 2);
  assert.deepEqual(reported.at(-1), { id: 'wt', htmlRevision: 2, page: 4, navSeq: null, autoNarrate: false });

  // Rate limit caps page reports at max 5 per 1 s window
  const baseCount = reported.length;
  for (let i = 0; i < 6; i++) {
    const p = (i % 6) + 1;
    emitMessage(frameWin, { type: 'canvas:page', page: p, total: 6, navSeq: null });
    flushTimers(150);
  }
  assert.equal(reported.length - baseCount, 4, 'already used 1 slot in this 1s window; 4 more reach 5/s cap');
  flushTimers(400);
  assert.equal(reported.length - baseCount, 5, 'deferred 6th report flushes once 1s window advances');

  // Tab switch to plain canvas reports immediately with page: null and ignores frame canvas:page
  byId.get('tabBar').children[1].children[0].emit('click');
  assert.deepEqual(reported.at(-1), { id: 'plain', htmlRevision: 1, page: null, navSeq: null, autoNarrate: false });
  const plainWin = byId.get('stage').children[0].contentWindow;
  emitMessage(plainWin, { type: 'canvas:page', page: 1, total: 1, navSeq: null });
  flushTimers(200);
  assert.equal(reported.at(-1).id, 'plain');
  assert.equal(reported.at(-1).page, null);

  // Switching back to walkthrough remembers last page
  byId.get('tabBar').children[0].children[0].emit('click');
  assert.equal(reported.at(-1).id, 'wt');
  assert.equal(reported.at(-1).page, 6);

  // Collapse clears active state; expand restores active walkthrough + page
  updateCb({ ...snapshot, collapsed: true });
  assert.deepEqual(reported.at(-1), { id: null, htmlRevision: null, page: null, navSeq: null, autoNarrate: false });
  updateCb({ ...snapshot, collapsed: false });
  assert.equal(reported.at(-1).id, 'wt');
  assert.equal(reported.at(-1).page, 6);

  const secondDeck = { ...snapshot.canvases[0], id: 'second', title: 'Second' };
  const nextSnapshot = { ...snapshot, canvases: [...snapshot.canvases, secondDeck] };
  updateCb({ ...nextSnapshot, collapsed: true });
  updateCb({ type: 'navigate', id: 'second', htmlRevision: 2, page: 3, navSeq: 20 });
  assert.equal(byId.get('panel').hidden, false, 'navigation uncollapses the target');
  let frame = byId.get('stage').children[0];
  assert.match(frame.src, /second\?rev=2$/);
  assert.equal(frame.contentWindow.posted.length, 0, 'wait for frame load before delivery');
  emitMessage(frame.contentWindow, { type: 'canvas:page', page: 1, total: 6, navSeq: null });
  flushTimers(200);
  assert.equal(reported.at(-1).id, null, 'initial default page is not an acknowledgment');
  frame.emit('load');
  assert.deepEqual(frame.contentWindow.posted, [{ type: 'canvas:navigate', page: 3, navSeq: 20 }]);
  for (const bad of [{ page: '2', navSeq: 21 }, { page: 7, navSeq: 21 }, { htmlRevision: 1, navSeq: 21 }, { navSeq: 19 }]) {
    updateCb({ type: 'navigate', id: 'second', htmlRevision: 2, page: 3, navSeq: 20, ...bad });
  }
  assert.equal(frame.contentWindow.posted.length, 1);
  emitMessage(frame.contentWindow, { type: 'canvas:page', page: 2, total: 6, navSeq: 20 });
  emitMessage(frame.contentWindow, { type: 'canvas:page', page: 3, total: 6, navSeq: 19 });
  flushTimers(200);
  assert.equal(reported.at(-1).id, null);
  emitMessage(frame.contentWindow, { type: 'canvas:page', page: 3, total: 6, navSeq: 20 });
  emitMessage(frame.contentWindow, { type: 'canvas:page', page: 3, total: 6, navSeq: 20 });
  flushTimers(200);
  assert.deepEqual(reported.at(-1), { id: 'second', htmlRevision: 2, page: 3, navSeq: 20, autoNarrate: false });
  const count = reported.length;
  emitMessage(frame.contentWindow, { type: 'canvas:page', page: 3, total: 6, navSeq: 20 });
  flushTimers(1000);
  assert.equal(reported.length, count, 'duplicate acks never produce another report');
  updateCb({ type: 'navigate', id: 'wt', htmlRevision: 2, page: 2, navSeq: 21 });
  const obsoleteFrame = byId.get('stage').children[0];
  updateCb({ type: 'navigate', id: 'second', htmlRevision: 2, page: 5, navSeq: 22 });
  frame = byId.get('stage').children[0];
  obsoleteFrame.emit('load');
  assert.equal(obsoleteFrame.contentWindow.posted.length, 0);
  frame.emit('load');
  assert.deepEqual(frame.contentWindow.posted.at(-1), { type: 'canvas:navigate', page: 5, navSeq: 22 });
  byId.get('reloadButton').emit('click');
  const recovered = byId.get('stage').children[0]; recovered.emit('load');
  assert.deepEqual(recovered.contentWindow.posted.at(-1), { type: 'canvas:navigate', page: 5, navSeq: 22 });

  // F1: a non-acking target must not suppress reports on a different user-selected tab.
  byId.get('tabBar').children[0].children[0].emit('click');
  frame = byId.get('stage').children[0]; frame.emit('load');
  assert.equal(reported.at(-1).id, 'wt');
  emitMessage(frame.contentWindow, { type: 'canvas:page', page: 2, total: 6, navSeq: null });
  flushTimers(1000);
  assert.equal(reported.at(-1).page, 2);
  assert.equal(reported.at(-1).navSeq, null);

  // No ack even after load: only this tab is gated, and the gate expires at 2.5 s.
  updateCb({ type: 'navigate', id: 'wt', htmlRevision: 2, page: 3, navSeq: 30 });
  const beforeTimeout = reported.length;
  emitMessage(frame.contentWindow, { type: 'canvas:page', page: 4, total: 6, navSeq: null });
  flushTimers(2499);
  assert.equal(reported.length, beforeTimeout);
  flushTimers(1);
  assert.equal(reported.length, beforeTimeout + 1, 'timeout forces even the last-known state upstream to retire delivery');
  assert.equal(reported.at(-1).page, 2);
  emitMessage(frame.contentWindow, { type: 'canvas:page', page: 4, total: 6, navSeq: null });
  flushTimers(150);
  assert.equal(reported.at(-1).page, 4, 'manual reporting resumes on the non-acking target');
  emitMessage(frame.contentWindow, { type: 'canvas:page', page: 3, total: 6, navSeq: 30 });
  flushTimers(1000);
  assert.equal(reported.at(-1).page, 4, 'late ack cannot undo the manual flip');

  // An immediate manual flip may coalesce away an ack; it must still report normally.
  updateCb({ type: 'navigate', id: 'wt', htmlRevision: 2, page: 3, navSeq: 31 });
  emitMessage(frame.contentWindow, { type: 'canvas:page', page: 3, total: 6, navSeq: 31 });
  flushTimers(50);
  emitMessage(frame.contentWindow, { type: 'canvas:page', page: 2, total: 6, navSeq: null });
  flushTimers(150);
  assert.equal(reported.at(-1).page, 2);
  assert.equal(reported.at(-1).navSeq, null);

  // Returning to the exact previously reported state still sends retirement upstream.
  updateCb({ type: 'navigate', id: 'second', htmlRevision: 2, page: 4, navSeq: 32 });
  const beforeReturn = reported.length;
  byId.get('tabBar').children[0].children[0].emit('click');
  assert.equal(reported.length, beforeReturn + 1);
  assert.deepEqual(reported.at(-1), { id: 'wt', htmlRevision: 2, page: 2, navSeq: null, autoNarrate: false });

  // A frame that never loads also releases the reporting gate, even before its overdue timer runs.
  updateCb({ type: 'navigate', id: 'second', htmlRevision: 2, page: 4, navSeq: 33 });
  frame = byId.get('stage').children[0];
  const postsBeforeTimeout = frame.contentWindow.posted.length;
  fakeNow += 2500; // Simulate a delayed timer task; the load path checks its own deadline.
  frame.emit('load');
  assert.equal(frame.contentWindow.posted.length, postsBeforeTimeout, 'expired delivery is not sent after late frame load');
  emitMessage(frame.contentWindow, { type: 'canvas:page', page: 1, total: 6, navSeq: null });
  flushTimers(150);
  assert.equal(reported.at(-1).id, 'second');
  assert.equal(reported.at(-1).page, 1);
});

test('canvas view controller validates canvas:state IPC, clears on collapse/close, and canvas client posts Origin to /api/canvas/state', async t => {
  const states = [];
  const { controller, ipcMain, send } = await layoutFixture({
    onStateChange: state => states.push(state),
  });
  controller.applyRender({
    id: 'wt',
    title: 'Walkthrough',
    html: '<p>wt</p>',
    data: null,
    pinned: false,
    htmlRevision: 2,
    dataRevision: 0,
    hasManifest: true,
    pageCount: 4,
  });

  // Untrusted frame IPC rejected
  ipcMain.emit('canvas:state', { sender: { id: 999 }, senderFrame: null }, { id: 'wt', htmlRevision: 2, page: 2, navSeq: null, autoNarrate: false });
  assert.equal(states.length, 0);

  // Stale revision, out-of-range page, and extra keys rejected
  send('canvas:state', { id: 'wt', htmlRevision: 1, page: 2, navSeq: null, autoNarrate: false });
  send('canvas:state', { id: 'wt', htmlRevision: 2, page: 5, navSeq: null, autoNarrate: false });
  send('canvas:state', { id: 'wt', htmlRevision: 2, page: 2, extra: 'bad' });
  assert.equal(states.length, 0);

  // Valid trusted state accepted and deduplicated
  send('canvas:state', { id: 'wt', htmlRevision: 2, page: 3, navSeq: 1, autoNarrate: false });
  send('canvas:state', { id: 'wt', htmlRevision: 2, page: 3, navSeq: 1, autoNarrate: false });
  assert.deepEqual(states, [{ id: 'wt', htmlRevision: 2, page: 3, navSeq: 1, autoNarrate: false }]);

  // Collapse clears server state
  send('canvas:collapse', { collapsed: true });
  assert.deepEqual(states.at(-1), { id: null, htmlRevision: null, page: null, navSeq: null, autoNarrate: false });

  // Uncollapse and close clears state; server-side close and missing also clear state
  send('canvas:collapse', { collapsed: false });
  send('canvas:state', { id: 'wt', htmlRevision: 2, page: 2, navSeq: null, autoNarrate: false });
  send('canvas:close', { id: 'wt' });
  assert.deepEqual(states.at(-1), { id: null, htmlRevision: null, page: null, navSeq: null, autoNarrate: false });

  controller.applyRender({
    id: 'wt2', title: 'W2', html: '<p>2</p>', data: null, pinned: false, htmlRevision: 1, dataRevision: 0, hasManifest: true, pageCount: 2,
  });
  send('canvas:state', { id: 'wt2', htmlRevision: 1, page: 1, navSeq: null, autoNarrate: false });
  controller.applyClose('wt2');
  assert.deepEqual(states.at(-1), { id: null, htmlRevision: null, page: null, navSeq: null, autoNarrate: false });
  controller.applyRender({
    id: 'wt3', title: 'W3', html: '<p>3</p>', data: null, pinned: false, htmlRevision: 1, dataRevision: 0, hasManifest: true, pageCount: 2,
  });
  send('canvas:state', { id: 'wt3', htmlRevision: 1, page: 2, navSeq: null, autoNarrate: false });
  controller.applyMissing();
  assert.deepEqual(states.at(-1), { id: null, htmlRevision: null, page: null, navSeq: null, autoNarrate: false });

  // createCanvasClient.reportState posts JSON with explicit Origin header and returns false on 429/error
  let receivedReq = null;
  let nextStatus = 200;
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    receivedReq = {
      method: req.method,
      url: req.url,
      origin: req.headers.origin,
      body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
    };
    res.writeHead(nextStatus, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: nextStatus === 200, ignored: false }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.address().port}`;
  const client = createCanvasClient({ origin });
  t.after(() => client.stop());
  const ok = await client.reportState({ id: 'wt', htmlRevision: 2, page: 3, navSeq: 1, autoNarrate: false });
  assert.equal(ok, true);
  assert.deepEqual(receivedReq, {
    method: 'POST',
    url: '/api/canvas/state',
    origin,
    body: { id: 'wt', htmlRevision: 2, page: 3, navSeq: 1, autoNarrate: false },
  });
  nextStatus = 429;
  assert.equal(await client.reportState({ id: 'wt', htmlRevision: 2, page: 3, navSeq: 1, autoNarrate: false }), false);
});

test('canvas view controller retries failed state reports (429/timeout) and re-syncs state on SSE reconnect snapshot', async () => {
  const attempts = [];
  const outcomes = [
    () => Promise.resolve(false), // 429 on first attempt
    () => Promise.reject(new Error('timeout')), // timeout on first retry
    () => Promise.resolve(true), // succeeds on second retry
    () => Promise.resolve(true), // reconnect re-sync
    () => Promise.resolve(true), // clear on empty reconnect
  ];
  const timers = new Map();
  let nextTimerId = 0;
  const { controller, send } = await layoutFixture({
    onStateChange: state => {
      attempts.push(JSON.parse(JSON.stringify(state)));
      return (outcomes.shift() ?? (() => Promise.resolve(true)))();
    },
    stateRetryBaseMs: 100,
    stateRetryMaxMs: 1000,
    setTimer: (fn, ms) => { const id = ++nextTimerId; timers.set(id, { fn, ms }); return id; },
    clearTimer: id => { timers.delete(id); },
  });
  const canvasRecord = {
    id: 'wt', title: 'Walkthrough', html: '<p>wt</p>', data: null, pinned: false,
    htmlRevision: 2, dataRevision: 0, hasManifest: true, pageCount: 4,
  };
  controller.applyRender(canvasRecord);

  // First attempt fails (429) -> schedules retry at 100 ms, does NOT dedup away
  send('canvas:state', { id: 'wt', htmlRevision: 2, page: 3, navSeq: 1, autoNarrate: false });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(attempts.length, 1);
  assert.equal(timers.size, 1);
  const [retry1Id, retry1] = [...timers.entries()][0];
  assert.equal(retry1.ms, 100);

  // First retry times out (rejected promise) -> schedules second retry at 200 ms
  timers.delete(retry1Id);
  retry1.fn();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(attempts.length, 2);
  assert.equal(timers.size, 1);
  const [retry2Id, retry2] = [...timers.entries()][0];
  assert.equal(retry2.ms, 200);

  // Second retry succeeds -> synced, no more retries, duplicate state is deduped
  timers.delete(retry2Id);
  retry2.fn();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(attempts.length, 3);
  assert.equal(timers.size, 0);
  send('canvas:state', { id: 'wt', htmlRevision: 2, page: 3, navSeq: 1, autoNarrate: false });
  assert.equal(attempts.length, 3, 'synced state must be deduplicated');

  // Simulated server restart / SSE reconnect (applySnapshot) re-sends current state even though page did not change
  controller.applySnapshot([canvasRecord]);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(attempts.length, 4);
  assert.deepEqual(attempts[3], { id: 'wt', htmlRevision: 2, page: 3, navSeq: 1, autoNarrate: false });

  // Server restart with empty canvas list clears state
  controller.applySnapshot([]);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(attempts.length, 5);
  assert.deepEqual(attempts[4], { id: null, htmlRevision: null, page: null, navSeq: null, autoNarrate: false });
});

test('canvases open only on demand: load and reconnect snapshots never open unopened or user-closed canvases', async () => {
  const { controller, send } = await layoutFixture();
  const old1 = { id: 'old-1', title: 'Old One', html: '<p>1</p>', data: null, pinned: true, htmlRevision: 1, dataRevision: 0 };
  const old2 = { id: 'old-2', title: 'Old Two', html: '<p>2</p>', data: null, pinned: false, htmlRevision: 1, dataRevision: 0 };

  // Initial load snapshot with pre-existing (even pinned) canvases opens nothing
  controller.applySnapshot([old1, old2]);
  assert.equal(controller.getSnapshot().canvases.length, 0);
  assert.equal(controller.getView().visible, false);
  assert.equal(controller.getView().bounds.width, 0);

  // set-data on an unopened canvas stays silent
  controller.applySetData({ id: 'old-1', data: { n: 9 }, dataRevision: 1 });
  assert.equal(controller.getSnapshot().canvases.length, 0);
  assert.equal(controller.getView().visible, false);

  // Live render while connected opens ONLY the newly rendered canvas
  const live1 = { id: 'live-1', title: 'Live One', html: '<p>live</p>', data: { n: 1 }, pinned: false, htmlRevision: 1, dataRevision: 0 };
  controller.applyRender(live1);
  assert.deepEqual(controller.getSnapshot().canvases.map(c => c.id), ['live-1']);
  assert.equal(controller.getView().visible, true);

  // Reconnect snapshot refreshes only the already-open canvas and still never opens old-1/old-2
  controller.applySnapshot([old1, old2, { ...live1, data: { n: 2 }, dataRevision: 1 }]);
  assert.deepEqual(controller.getSnapshot().canvases.map(c => c.id), ['live-1']);
  assert.deepEqual(controller.getSnapshot().canvases[0].data, { n: 2 });

  // Closing the tab via UI x removes it; reconnect snapshot does not reopen it
  send('canvas:close', { id: 'live-1' });
  assert.equal(controller.getSnapshot().canvases.length, 0);
  assert.equal(controller.getView().visible, false);
  controller.applySnapshot([old1, old2, live1]);
  assert.equal(controller.getSnapshot().canvases.length, 0);
  assert.equal(controller.getView().visible, false);

  // Explicitly rendering an older canvas on demand opens only that canvas
  controller.applyRender({ ...old1, htmlRevision: 2, revision: 3 });
  assert.deepEqual(controller.getSnapshot().canvases.map(c => c.id), ['old-1']);
  assert.equal(controller.getView().visible, true);

  // If the open canvas expired/closed on the server while disconnected, reconnect hides it
  controller.applySnapshot([old2]);
  assert.equal(controller.getSnapshot().canvases.length, 0);
  assert.equal(controller.getView().visible, false);

  controller.destroy();
});


test('navigation selects an open tab and rejects closed or never-opened tabs until live re-render', async t => {
  const { controller, send } = await layoutFixture(); t.after(() => controller.destroy());
  for (const id of ['a', 'b']) controller.applyRender({ id, html: '<p>Deck</p>', htmlRevision: 1, hasManifest: true, pageCount: 3 });
  send('canvas:close', { id: 'a' });
  send('canvas:collapse', { collapsed: true });
  controller.applyNavigate({ id: 'a', htmlRevision: 1, page: 3, navSeq: 1 });
  assert.equal(controller.getSnapshot().collapsed, true, 'navigation never reopens a user-closed tab');
  assert.equal(controller.getSnapshot().canvases.some(c => c.id === 'a'), false);
  assert.equal(controller.getSnapshot().navigation, undefined);
  controller.applySnapshot([{ id: 'a', html: '<p>Stored</p>', htmlRevision: 1, hasManifest: true, pageCount: 3 },
    { id: 'b', html: '<p>Open</p>', htmlRevision: 1, hasManifest: true, pageCount: 3 },
    { id: 'never', html: '<p>Never opened</p>', htmlRevision: 1, hasManifest: true, pageCount: 3 }]);
  controller.applyNavigate({ id: 'never', htmlRevision: 1, page: 2, navSeq: 1 });
  assert.deepEqual(controller.getOpenCanvases(), [{ id: 'b', htmlRevision: 1 }]);
  controller.applyRender({ id: 'a', html: '<p>Live render</p>', htmlRevision: 2, hasManifest: true, pageCount: 3 });
  send('canvas:collapse', { collapsed: true });
  controller.applyNavigate({ id: 'a', htmlRevision: 2, page: 3, navSeq: 1 });
  const first = controller.getSnapshot();
  assert.equal(first.collapsed, false);
  assert.equal(first.activeId, 'a');
  assert.equal(first.canvases.some(c => c.id === 'a'), true);
  assert.deepEqual(first.navigation, { type: 'navigate', id: 'a', htmlRevision: 2, page: 3, navSeq: 1 });
  const contents = controller.getView().webContents;
  const count = contents.sent.length;
  for (const bad of [{ id: 'missing' }, { htmlRevision: 2 }, { page: 4 }, { page: '2' }, { navSeq: 1 }, { navSeq: 0 }, { text: 'drop' }]) {
    controller.applyNavigate({ id: 'b', htmlRevision: 1, page: 2, navSeq: 2, ...bad });
  }
  assert.equal(contents.sent.length, count);
  controller.applyNavigate({ id: 'b', htmlRevision: 1, page: 2, navSeq: 2 });
  assert.equal(controller.getSnapshot().activeId, 'b');
  send('canvas:state', { id: 'b', htmlRevision: 1, page: 2, navSeq: 2 });
  assert.equal(controller.getSnapshot().navigation, undefined, 'frame ack clears the recovery command');
  controller.applyNavigate({ id: 'a', htmlRevision: 2, page: 2, navSeq: 3 });
  controller.applyRender({ id: 'a', html: '<p>New deck</p>', htmlRevision: 3, hasManifest: true, pageCount: 3 });
  assert.equal(controller.getSnapshot().navigation, undefined, 'HTML replacement invalidates pending delivery');
});

test('sandbox helper accepts only integer navigation from its parent and supports existing radio paginator change handlers', () => {
  const listeners = new Map(), dispatched = [], posted = [];
  let changes = 0;
  const radios = Array.from({ length: 3 }, (_, i) => ({ checked: i === 0, dispatchEvent() { changes++; } }));
  const parent = { postMessage: data => posted.push(JSON.parse(JSON.stringify(data))) };
  class CustomEvent { constructor(type, options) { this.type = type; this.detail = options.detail; } }
  class Event { constructor(type) { this.type = type; } }
  vm.runInNewContext(CANVAS_FRAME_HELPER_SOURCE, {
    window: { parent, addEventListener: (type, fn) => listeners.set(type, fn), dispatchEvent: event => dispatched.push(event) },
    document: { querySelectorAll: selector => selector === 'input.pg-r' ? radios : [] }, CustomEvent, Event,
  });
  const message = listeners.get('message');
  const navigation = { type: 'canvas:navigate', page: 2, navSeq: 3 };
  message({ source: {}, data: navigation });
  for (const bad of [{ page: '2' }, { page: 201 }, { navSeq: 0 }, { text: 'drop' }]) message({ source: parent, data: { ...navigation, ...bad } });
  assert.equal(dispatched.length, 0);
  message({ source: parent, data: navigation });
  assert.equal(dispatched[0].type, 'canvas:navigate');
  assert.deepEqual(JSON.parse(JSON.stringify(dispatched[0].detail)), { page: 2, navSeq: 3 });
  assert.equal(radios[1].checked, true);
  assert.equal(changes, 1);
  assert.deepEqual(posted, [{ type: 'canvas:page', page: 2, total: 3, navSeq: 3 }]);
  message({ source: parent, data: navigation });
  message({ source: parent, data: { ...navigation, navSeq: 2 } });
  assert.equal(dispatched.length, 1, 'old/duplicate commands cannot page again');
});


test('abandoned navigation leaves no replay command after manual tab state, collapse or delivery timeout', async t => {
  let clock = 1000;
  const timers = new Map(); let nextTimer = 0; const states = [];
  const { controller, send } = await layoutFixture({ now: () => clock,
    setTimer: (fn, ms) => { const id = ++nextTimer; timers.set(id, { fn, at: clock + ms }); return id; },
    clearTimer: id => timers.delete(id), onStateChange: state => states.push(state) });
  t.after(() => controller.destroy());
  for (const id of ['a', 'b']) controller.applyRender({ id, html: '<p>Custom shell without navigation handler</p>',
    htmlRevision: 1, hasManifest: true, pageCount: 3 });
  const manual = { id: 'b', htmlRevision: 1, page: 2, navSeq: null, autoNarrate: false };
  send('canvas:state', manual);
  controller.applyNavigate({ id: 'a', htmlRevision: 1, page: 3, navSeq: 1 });
  const count = states.length;
  send('canvas:state', manual);
  assert.equal(states.length, count + 1, 'unchanged manual state must still retire pending delivery on the server');
  assert.equal(controller.getSnapshot().navigation, undefined);
  controller.applyNavigate({ id: 'a', htmlRevision: 1, page: 3, navSeq: 2 });
  clock += 2500;
  for (const [id, timer] of [...timers]) if (timer.at <= clock) { timers.delete(id); timer.fn(); }
  assert.equal(controller.getSnapshot().navigation, undefined, 'host reload after timeout cannot replay the command');
  controller.applyNavigate({ id: 'a', htmlRevision: 1, page: 3, navSeq: 3 });
  clock += 2500;
  assert.equal(controller.getSnapshot().navigation, undefined, 'snapshot expiry works even if its timer has not run yet');
  send('canvas:collapse', { collapsed: true });
  controller.applyNavigate({ id: 'a', htmlRevision: 1, page: 3, navSeq: 4 });
  const beforeCollapse = states.length;
  send('canvas:collapse', { collapsed: true });
  assert.equal(states.length, beforeCollapse + 1, 'a repeated collapsed state still retires a newer pending command');
  assert.equal(states.at(-1).id, null);
  assert.equal(controller.getSnapshot().navigation, undefined);
});

test('desktop open inventories are serialized, bound to SSE, and refreshed after report failure without reopening closed tabs', async t => {
  const reports = [], streams = new Set();
  let firstResponse = null, failNext = false, streamCount = 0;
  const record = id => ({ id, title: id, html: '<p>Synthetic canvas</p>', htmlRevision: 1, dataRevision: 0, hasManifest: true, pageCount: 3 });
  let origin;
  const server = http.createServer((req, res) => { void (async () => {
    if (req.url === '/api/canvas') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ canvases: [record('a'), record('b')] })); return; }
    if (req.url === '/api/canvas/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.flushHeaders(); streams.add(res);
      res.once('close', () => streams.delete(res));
      res.write(`event: snapshot\ndata: ${JSON.stringify({ viewId: (++streamCount).toString(16).padStart(32, '0'), canvases: [record('a'), record('b')] })}\n\n`); return;
    }
    if (req.url === '/api/canvas/open') {
      let raw = ''; for await (const chunk of req) raw += chunk;
      assert.equal(req.headers.origin, origin);
      const payload = JSON.parse(raw); reports.push(payload);
      assert.deepEqual(Object.keys(payload).sort(), ['canvases', 'viewId']);
      for (const canvas of payload.canvases) assert.deepEqual(Object.keys(canvas).sort(), ['htmlRevision', 'id']);
      if (reports.length === 1) { firstResponse = res; return; }
      res.writeHead(failNext ? 429 : 200); failNext = false; res.end('{}'); return;
    }
    res.writeHead(404); res.end();
  })().catch(error => { if (!res.destroyed) { res.writeHead(500); res.end(); } throw error; }); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  let client = null;
  const { controller, send } = await layoutFixture({ onOpenChange: canvases => { if (client) void client.reportOpenCanvases(canvases); } });
  t.after(() => { client?.stop(); controller.destroy(); firstResponse?.end('{}'); for (const res of streams) res.end(); server.close(); server.closeAllConnections(); });
  client = createCanvasClient({ origin, retryBaseMs: 10, retryMaxMs: 20,
    getOpenCanvases: () => controller.getOpenCanvases(), onSnapshot: list => controller.applySnapshot(list),
    onRender: canvas => controller.applyRender(canvas) });
  const until = async check => {
    for (let i = 0; i < 400; i++) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 5)); }
    assert.fail('Timed out waiting for the mock open-inventory lifecycle');
  };
  client.start(); await until(() => firstResponse !== null);
  assert.deepEqual(reports[0].canvases, [], 'stored snapshots never prove an open canvas');
  [...streams][0].write(`event: render\ndata: ${JSON.stringify({ canvas: { ...record('a'), revision: 2, htmlRevision: 2 } })}\n\n`);
  await until(() => controller.getOpenCanvases().some(c => c.id === 'a'));
  send('canvas:close', { id: 'a' });
  assert.equal(reports.length, 1, 'new inventory requests wait for earlier ones to complete');
  firstResponse.writeHead(200); firstResponse.end('{}'); firstResponse = null;
  await until(() => reports.length >= 3);
  assert.deepEqual(reports.slice(0, 3).map(report => report.canvases.map(c => c.id)), [[], ['a'], []]);
  failNext = true;
  [...streams][0].write(`event: render\ndata: ${JSON.stringify({ canvas: { ...record('b'), revision: 2, htmlRevision: 2 } })}\n\n`);
  await until(() => reports.some(report => report.viewId === '2'.padStart(32, '0') && report.canvases.some(c => c.id === 'b')));
  assert.deepEqual(controller.getOpenCanvases().map(c => c.id), ['b'], 'reconnect cannot resurrect the user-closed a');
  client.stop(); await until(() => streams.size === 0);
});

const identifiedRecord = (overrides = {}) => ({ id: 'board', instanceId: INSTANCE_A, html: '<p>Board</p>',
  revision: 1, htmlRevision: 1, dataRevision: 0, ...overrides });

test('shared manager fences instances and revisions without opening from snapshots or data', async t => {
  const { controller, send } = await layoutFixture();
  t.after(() => controller.destroy());
  const first = identifiedRecord();
  controller.applySnapshot([first]);
  assert.deepEqual(controller.getOpenCanvases(), []);
  controller.applyRender({ ...first, revision: 2, htmlRevision: 2 });
  controller.applyRender(first); // older render must not replace the current HTML
  assert.equal(controller.getSnapshot().canvases[0].revision, 2);
  controller.applySetData({ id: 'board', instanceId: INSTANCE_A, revision: 3, dataRevision: 1, data: { n: 3 } });
  controller.applySetData({ id: 'board', instanceId: INSTANCE_A, revision: 2, dataRevision: 0, data: { n: 2 } });
  controller.applySetData({ id: 'board', instanceId: INSTANCE_B, revision: 99, dataRevision: 99, data: {} });
  assert.deepEqual(controller.getSnapshot().canvases[0].data, { n: 3 });
  controller.applySnapshot([{ ...first, revision: 2, htmlRevision: 2 }]);
  assert.equal(controller.getSnapshot().canvases[0].revision, 3);
  const replacement = identifiedRecord({ instanceId: INSTANCE_B });
  controller.applySnapshot([replacement]);
  assert.deepEqual(controller.getOpenCanvases(), [], 'recreated snapshot retires the old presentation');
  controller.applySetData({ id: 'board', instanceId: INSTANCE_B, revision: 2, dataRevision: 1, data: {} });
  assert.deepEqual(controller.getOpenCanvases(), []);
  controller.applyRender({ ...replacement, revision: 3, htmlRevision: 2, dataRevision: 1 });
  assert.equal(controller.getSnapshot().canvases[0].instanceId, INSTANCE_B);
  send('canvas:close', { id: 'board' });
  controller.applyRender({ ...replacement, revision: 3, htmlRevision: 2, dataRevision: 1 });
  controller.applySnapshot([{ ...replacement, revision: 4, htmlRevision: 2, dataRevision: 2 }]);
  assert.deepEqual(controller.getOpenCanvases(), [], 'duplicate render and snapshot preserve dismissal');
  controller.applyRender({ ...replacement, revision: 5, htmlRevision: 3, dataRevision: 2 });
  assert.equal(controller.getSnapshot().canvases.length, 1);
});

test('shared protocol and IPC register once across host generations and revoke stale senders', async t => {
  const session = makeMockSession(), ipcMain = makeMockIpcMain();
  let registrations = 0;
  const handle = session.protocol.handle;
  session.protocol.handle = (...args) => { registrations++; return handle(...args); };
  const manager = createCanvasManager({ canvasSession: session, ipcMain });
  t.after(() => manager.destroy());
  await Promise.all([manager.init(), manager.init()]);
  assert.equal(registrations, 1);
  for (const channel of ['collapse', 'resize', 'pin', 'close', 'state']) assert.equal(ipcMain.listenerCount(`canvas:${channel}`), 1);
  const old = makeMockContents(11), current = makeMockContents(11), sibling = makeMockContents(12);
  const revokeOld = manager.registerHost(old, { snapshot: () => 'old' });
  manager.registerHost(sibling, { snapshot: () => 'sibling' });
  manager.registerHost(current, { snapshot: () => 'current' }, { role: 'attached' });
  revokeOld(); // an old cleanup must not revoke the replacement lease
  const event = wc => ({ sender: wc, senderFrame: wc.mainFrame });
  assert.throws(() => ipcMain.invoke('canvas:snapshot', event(old)), /Untrusted/);
  assert.equal(ipcMain.invoke('canvas:snapshot', event(current)), 'current');
  assert.equal(ipcMain.invoke('canvas:snapshot', event(sibling)), 'sibling');
  assert.throws(() => ipcMain.invoke('canvas:snapshot', { sender: current, senderFrame: sibling.mainFrame }), /Untrusted/);
  manager.applyRender(identifiedRecord());
  const allowed = details => { let decision; session.webRequest.beforeRequest(details, value => { decision = value; }); return !decision.cancel; };
  assert.equal(allowed({ url: 'app://canvas-frame/board?rev=1' }), false, 'missing request context fails closed');
  assert.equal(allowed({ webContentsId: 99, url: 'app://canvas-frame/board?rev=1' }), false);
  assert.equal(allowed({ webContentsId: current.id, url: 'app://canvas-frame/board?rev=1' }), true);
  assert.equal(allowed({ webContentsId: sibling.id, url: 'app://canvas-frame/board?rev=1' }), false, 'same-origin sibling is not the owner');
  assert.equal(allowed({ webContentsId: current.id, url: 'app://canvas-frame/board?rev=2' }), false);
  manager.dismiss('board');
  assert.equal(allowed({ webContentsId: current.id, url: 'app://canvas-frame/board?rev=1' }), false);
  manager.destroy();
  assert.throws(() => ipcMain.invoke('canvas:snapshot', event(current)), /No handler/);
  assert.equal(ipcMain.listenerCount('canvas:close'), 0);
});

test('canvas client uses only stream snapshots and ignores callbacks after abort or stop', async () => {
  let enqueue, calls = [], snapshots = [], renders = [];
  const body = new ReadableStream({ start(controller) { enqueue = text => controller.enqueue(new TextEncoder().encode(text)); } });
  let retry;
  const client = createCanvasClient({ origin: 'http://fixture.invalid',
    fetchImpl: async (url, options) => {
      calls.push(url);
      if (options.method === 'POST') return new Response('', { status: 503 });
      return new Response(body);
    },
    onSnapshot: list => snapshots.push(list), onRender: record => renders.push(record),
    getOpenCanvases: () => [], setTimer: fn => { retry = fn; }, clearTimer: () => {},
  });
  client.start();
  await new Promise(resolve => setImmediate(resolve));
  enqueue('event: snapshot\ndata: {"viewId":"00000000000000000000000000000001","canvases":[]}\n\n');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(snapshots.length, 1);
  assert.ok(retry, 'failed open report aborted this connection');
  enqueue('event: render\ndata: {"canvas":{"id":"board"}}\n\n');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(renders, []);
  client.stop();
  enqueue('event: snapshot\ndata: {"canvases":[{"id":"late"}]}\n\n');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(snapshots.length, 1);
  assert.ok(calls.every(url => !url.endsWith('/api/canvas')), 'no preliminary list snapshot');
});

test('host replacement shares the sandbox and registrations while retaining one presentation owner', async t => {
  const session = makeMockSession(), ipcMain = makeMockIpcMain();
  const manager = createCanvasManager({ canvasSession: session, ipcMain });
  let nextId = 100;
  class HostView extends FakeView {
    constructor(options) { super(); this.options = options; this.webContents = makeMockContents(++nextId); }
  }
  const host = () => {
    const win = makeMockWindow();
    return createCanvasViewController({ manager, parentWindow: win, voiceView: win.voiceView, screen: makeMockScreen(),
      WebContentsViewClass: HostView, preloadPath: '/fake/preload.cjs', subframePollMs: 0 });
  };
  const first = host(), second = host();
  t.after(() => { first.destroy(); second.destroy(); manager.destroy(); });
  await first.init();
  manager.applyRender(identifiedRecord());
  const generation = manager.getPresentation('board').placementGeneration;
  assert.equal(first.getSnapshot().canvases.length, 1);
  await second.init();
  assert.equal(first.getSnapshot().canvases.length, 0);
  const oldContents = first.getView().webContents;
  assert.throws(() => ipcMain.invoke('canvas:snapshot', { sender: oldContents, senderFrame: oldContents.mainFrame }), /Untrusted/);
  assert.equal(second.getSnapshot().canvases.length, 1);
  const sentBefore = oldContents.sent.length;
  manager.applySetData({ id: 'board', instanceId: INSTANCE_A, revision: 2, dataRevision: 1, data: { n: 2 } });
  assert.equal(oldContents.sent.length, sentBefore, 'data goes only to the owner');
  assert.equal(second.getView().options.webPreferences.session, session);
  const placement = manager.getPresentation('board');
  assert.equal(placement.instanceId, INSTANCE_A);
  assert.equal(placement.ownerHostId, second.getView().webContents.id);
  assert.ok(placement.placementGeneration > generation);
  assert.equal(ipcMain.listenerCount('canvas:close'), 1);
  first.destroy();
  const wc = second.getView().webContents;
  assert.equal(ipcMain.invoke('canvas:snapshot', { sender: wc, senderFrame: wc.mainFrame }).canvases.length, 1);
});

test('a late missing-service response from a stopped canvas connection cannot clear ownership', async () => {
  let resolveResponse, missing = 0;
  const response = new Promise(resolve => { resolveResponse = resolve; });
  const client = createCanvasClient({ origin: 'http://fixture.invalid', fetchImpl: () => response, onMissing: () => missing++ });
  client.start(); client.stop();
  resolveResponse(new Response('', { status: 404 }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(missing, 0);
});

test('cached preseeded records never change local tab order or pin ordering', async t => {
  const { controller, send } = await layoutFixture();
  t.after(() => controller.destroy());
  const preseed = identifiedRecord({ id: 'preseed' });
  const live = identifiedRecord({ id: 'live', instanceId: INSTANCE_B });
  controller.applySnapshot([preseed]);
  controller.applyRender(live);
  const opened = { ...preseed, htmlRevision: 2, revision: 2 };
  controller.applyRender(opened);
  const ids = () => controller.getSnapshot().canvases.map(record => record.id);
  assert.deepEqual(ids(), ['live', 'preseed']);
  send('canvas:pin', { id: 'preseed' });
  assert.deepEqual(ids(), ['preseed', 'live']);
  controller.applySnapshot([opened, live]);
  send('canvas:pin', { id: 'preseed' });
  assert.deepEqual(ids(), ['live', 'preseed'], 'unpin restores the original local order after reconnect');
});

async function windowedFixture(options = {}) {
  const session = makeMockSession();
  const ipcMain = makeMockIpcMain();
  const win = options.win || makeMockWindow();
  win.shown = 0;
  win.focused = 0;
  win.restored = 0;
  win.minimized = false;
  win.show = () => { win.shown++; };
  win.focus = () => { win.focused++; };
  win.restore = () => { win.minimized = false; win.restored++; };
  win.isMinimized = () => win.minimized;
  const screen = options.screen || makeMockScreen();
  let nextWcId = 200;
  const detachedWindows = [];
  class FakeDetachedWindow extends EventEmitter {
    constructor(opts) {
      super();
      this.options = opts;
      this.bounds = { x: opts.x ?? 100, y: opts.y ?? 100, width: opts.width, height: opts.height };
      this.normalBounds = { ...this.bounds };
      this.title = opts.title || '';
      this.contentView = new FakeView();
      this.visible = Boolean(opts.show);
      this.destroyed = false;
      this.minimized = false;
      this.maximized = false;
      this.fullScreen = false;
      this.focusedFlag = false;
      this.shows = 0;
      this.focuses = 0;
      this.restores = 0;
      this.maximizes = 0;
      this.closes = 0;
      detachedWindows.push(this);
    }
    getBounds() { return { ...this.bounds }; }
    getNormalBounds() { return { ...this.normalBounds }; }
    getContentBounds() { return { ...this.bounds }; }
    setBounds(next) {
      this.bounds = { ...next };
      if (!this.maximized && !this.fullScreen) this.normalBounds = { ...next };
      this.emit('move');
      this.emit('resize');
    }
    setTitle(t) { this.title = t; }
    isDestroyed() { return this.destroyed; }
    isVisible() { return this.visible; }
    isMinimized() { return this.minimized; }
    isMaximized() { return this.maximized; }
    isFullScreen() { return this.fullScreen; }
    isSimpleFullScreen() { return false; }
    isFocused() { return this.focusedFlag; }
    maximize() {
      this.maximized = true;
      this.maximizes++;
      const display = screen.getDisplayMatching?.(this.bounds);
      if (display?.workArea) this.bounds = { ...display.workArea };
      this.emit('maximize');
    }
    unmaximize() {
      this.maximized = false;
      this.bounds = { ...this.normalBounds };
      this.emit('unmaximize');
    }
    restore() { this.minimized = false; this.restores++; this.emit('restore'); }
    show() { this.visible = true; this.shows++; this.emit('show'); }
    focus() { this.focusedFlag = true; this.focuses++; this.emit('focus'); }
    close() {
      this.closes++;
      let prevented = false;
      this.emit('close', { preventDefault() { prevented = true; } });
      if (prevented) return;
      this.destroyed = true;
      this.visible = false;
      this.emit('closed');
    }
  }
  class HostView extends FakeView {
    constructor(opts) {
      super();
      this.options = opts;
      this.webContents = makeMockContents(++nextWcId);
    }
  }
  const manager = createCanvasManager({ canvasSession: session, ipcMain });
  const controller = createCanvasViewController({
    manager,
    parentWindow: win,
    voiceView: win.voiceView,
    screen,
    WebContentsViewClass: HostView,
    preloadPath: '/fake/preload-canvas.cjs',
    subframePollMs: 0,
    ...(options.controllerOptions || {}),
  });
  await controller.init();
  const logs = [];
  const windows = createCanvasWindowManager({
    manager,
    parentWindow: win,
    BaseWindowClass: FakeDetachedWindow,
    WebContentsViewClass: HostView,
    screen,
    preloadPath: '/fake/preload-canvas.cjs',
    onRevealAttached: id => controller.revealCanvas(id),
    onLog: msg => logs.push(msg),
    ...(options.windowOptions || {}),
  });
  const sendFrom = (wc, channel, payload) => {
    ipcMain.emit(channel, { sender: wc, senderFrame: wc.mainFrame }, payload);
  };
  const completeDetach = (id, shell = windows.getShell(id)) => {
    const wc = shell.view.webContents;
    const snap = ipcMain.invoke('canvas:snapshot', { sender: wc, senderFrame: wc.mainFrame });
    assert.equal(snap.hostRole, 'detached');
    assert.equal(snap.canvases.length, 1);
    assert.equal(snap.canvases[0].preparing, true);
    sendFrom(wc, 'canvas:transfer-ready', {
      id,
      instanceId: snap.canvases[0].instanceId,
      htmlRevision: snap.canvases[0].htmlRevision,
      transferGeneration: snap.canvases[0].transferGeneration,
    });
    return snap;
  };
  const completeReattach = id => {
    const wc = controller.getView().webContents;
    const msg = [...wc.sent].reverse().find(([, update]) => update.type === 'prepare-attach' && update.canvas.id === id);
    assert.ok(msg, `expected prepare-attach for ${id}`);
    const { canvas, transferGeneration } = msg[1];
    sendFrom(wc, 'canvas:transfer-ready', {
      id: canvas.id,
      instanceId: canvas.instanceId,
      htmlRevision: canvas.htmlRevision,
      transferGeneration,
    });
    return msg[1];
  };
  const allowed = details => {
    let decision;
    session.webRequest.beforeRequest(details, value => { decision = value; });
    return !decision.cancel;
  };
  return {
    session, ipcMain, win, screen, manager, controller, windows, detachedWindows, logs,
    sendFrom, completeDetach, completeReattach, allowed,
    cleanup() { windows.destroy(); controller.destroy(); manager.destroy(); },
  };
}

test('detach uses hidden prepare/commit, double detach focuses existing window, and reattach closes shell with canonical data', async t => {
  const fx = await windowedFixture();
  t.after(() => fx.cleanup());
  fx.manager.applyRender(identifiedRecord({ id: 'notes', instanceId: INSTANCE_A, title: 'Notes', data: { text: 'v1' }, dataRevision: 1, revision: 2 }));
  fx.manager.applyRender(identifiedRecord({ id: 'chess', instanceId: INSTANCE_B, title: 'Chess', data: { fen: 'start' }, dataRevision: 1, revision: 2 }));

  // Start detach via trusted IPC from attached host
  const detachPromise = fx.windows.detach('chess');
  const shell = fx.windows.getShell('chess');
  assert.ok(shell, 'hidden shell created during prepare');
  assert.equal(shell.committed, false);
  assert.equal(shell.window.visible, false, 'detached window stays hidden until commit');
  assert.equal(shell.window.options.parent, undefined, 'detached window is independent, not parent-attached');
  assert.equal(shell.window.options.modal, undefined);
  assert.equal(shell.window.options.alwaysOnTop, undefined);
  assert.equal(shell.view.options.webPreferences.session, fx.session, 'reuses shared sandbox session');
  assert.equal(shell.view.options.webPreferences.contextIsolation, true);
  assert.equal(shell.view.options.webPreferences.sandbox, true);
  assert.equal(shell.view.options.webPreferences.nodeIntegration, false);
  assert.equal(fx.controller.getSnapshot().canvases.find(c => c.id === 'chess').moving, true, 'source marked moving');

  // Rapid duplicate detach while preparing coalesces onto one window
  const duplicateDuringPrepare = fx.windows.detach('chess');
  assert.equal(fx.detachedWindows.length, 1);

  // Server data update arrives during preparation -> must be delivered at commit before enabling
  fx.manager.applySetData({ id: 'chess', instanceId: INSTANCE_B, revision: 3, dataRevision: 2, data: { fen: 'e2e4' } });

  fx.completeDetach('chess', shell);
  assert.deepEqual(await detachPromise, { ok: true, status: 'detached' });
  assert.deepEqual(await duplicateDuringPrepare, { ok: true, status: 'detached' });
  assert.equal(fx.windows.getShell('chess').committed, true);
  assert.equal(shell.window.visible, true, 'detached window shows on commit');
  assert.equal(shell.window.focuses, 1);

  // Main host now owns only Notes and lists Chess in detached placeholders; open inventory still has both
  const mainSnap = fx.controller.getSnapshot();
  assert.deepEqual(mainSnap.canvases.map(c => c.id), ['notes']);
  assert.deepEqual(mainSnap.detached.map(d => d.id), ['chess']);
  assert.deepEqual(fx.manager.getOpenCanvases().map(c => c.id).sort(), ['chess', 'notes']);

  // Detached host received latest dataRevision: 2 before enabling
  const detachedSnap = fx.ipcMain.invoke('canvas:snapshot', { sender: shell.view.webContents, senderFrame: shell.view.webContents.mainFrame });
  assert.equal(detachedSnap.canvases[0].preparing, false);
  assert.deepEqual(detachedSnap.canvases[0].data, { fen: 'e2e4' });
  assert.equal(detachedSnap.canvases[0].dataRevision, 2);

  // Double detach on already detached canvas restores/focuses existing window without creating another
  shell.window.minimized = true;
  assert.deepEqual(await fx.windows.detach('chess'), { ok: true, status: 'focused' });
  assert.equal(fx.detachedWindows.length, 1);
  assert.equal(shell.window.restores, 1);
  assert.equal(shell.window.focuses, 2);

  // Live data update while detached routes only to detached owner
  const mainSentBefore = fx.controller.getView().webContents.sent.length;
  fx.manager.applySetData({ id: 'chess', instanceId: INSTANCE_B, revision: 4, dataRevision: 3, data: { fen: 'e2e4 e7e5' } });
  assert.equal(fx.controller.getView().webContents.sent.length, mainSentBefore, 'main host receives no data for detached canvas');
  assert.deepEqual(shell.view.webContents.sent.at(-1)[1], {
    type: 'set-data', id: 'chess', instanceId: INSTANCE_B, revision: 4, data: { fen: 'e2e4 e7e5' }, dataRevision: 3,
  });

  // Reattach via IPC from detached window: hidden prepare -> commit -> reveals main -> closes shell once
  fx.sendFrom(fx.controller.getView().webContents, 'canvas:collapse', { collapsed: true });
  const reattachPromise = fx.windows.reattach('chess', { revealMain: true });
  fx.completeReattach('chess');
  assert.deepEqual(await reattachPromise, { ok: true, status: 'reattached' });
  assert.equal(shell.window.destroyed, true, 'detached shell closes after commit');
  assert.equal(shell.view.webContents.isDestroyed(), true, 'detached webContents disposed');
  assert.equal(shell.window.closes, 1, 'programmatic close does not trigger second reattach');
  assert.equal(fx.win.shown, 1, 'explicit reattach reveals main window');
  assert.equal(fx.controller.getSnapshot().collapsed, false, 'explicit reattach expands panel');
  assert.equal(fx.controller.getSnapshot().activeId, 'chess');
  assert.deepEqual(fx.controller.getSnapshot().canvases.find(c => c.id === 'chess').data, { fen: 'e2e4 e7e5' });
  assert.deepEqual(fx.controller.getSnapshot().detached, []);
});

test('prepare failures roll back cleanly across window throw, load rejection, did-fail-load, crash, timeout, and reattach failure', async t => {
  const clock = fakeTimers();
  let throwNextWindow = true;
  const fx = await windowedFixture({
    windowOptions: {
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      transferTimeoutMs: CANVAS_TRANSFER_TIMEOUT_MS,
      createWindow: opts => {
        if (throwNextWindow) { throwNextWindow = false; throw new Error('synthetic window error'); }
        return null;
      },
    },
  });
  t.after(() => fx.cleanup());
  fx.manager.applyRender(identifiedRecord({ id: 'chess', instanceId: INSTANCE_A, title: 'Chess', data: { move: 1 }, dataRevision: 1, revision: 2 }));

  // 1. Synchronous window creation throw rolls back
  assert.deepEqual(await fx.windows.detach('chess'), { ok: false, status: 'rolled_back', reason: 'window_create_failed' });
  assert.equal(fx.manager.getPresentation('chess').placement, 'attached');
  assert.equal(fx.manager.getPresentation('chess').transfer, null);
  assert.equal(fx.controller.getSnapshot().canvases[0].moving, false);

  // Use a fresh fixture without createWindow override for remaining failure modes
  const clock2 = fakeTimers();
  const fx2 = await windowedFixture({
    windowOptions: { setTimer: clock2.setTimer, clearTimer: clock2.clearTimer, transferTimeoutMs: 3000 },
  });
  t.after(() => fx2.cleanup());
  fx2.manager.applyRender(identifiedRecord({ id: 'chess', instanceId: INSTANCE_A, title: 'Chess', data: { move: 1 }, dataRevision: 1, revision: 2 }));

  // 2. did-fail-load during detach prepare rolls back and destroys hidden shell
  let p = fx2.windows.detach('chess');
  let shell = fx2.windows.getShell('chess');
  shell.view.webContents.emit('did-fail-load', {}, -20, 'ERR_BLOCKED_BY_CLIENT', 'app://canvas-frame/chess?rev=1', false);
  assert.deepEqual(await p, { ok: false, status: 'rolled_back', reason: 'load_failed_-20' });
  assert.equal(shell.window.destroyed, true);
  assert.equal(shell.view.webContents.isDestroyed(), true);
  assert.equal(fx2.manager.getPresentation('chess').placement, 'attached');

  // 3. render-process-gone during detach prepare rolls back
  p = fx2.windows.detach('chess');
  shell = fx2.windows.getShell('chess');
  shell.view.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
  assert.deepEqual(await p, { ok: false, status: 'rolled_back', reason: 'renderer_gone_crashed' });
  assert.equal(shell.window.destroyed, true);
  assert.equal(fx2.manager.getPresentation('chess').placement, 'attached');

  // 4. Timeout during detach prepare rolls back at 3000 ms
  p = fx2.windows.detach('chess');
  shell = fx2.windows.getShell('chess');
  clock2.advance(2999);
  assert.equal(shell.window.destroyed, false);
  clock2.advance(1);
  assert.deepEqual(await p, { ok: false, status: 'rolled_back', reason: 'timeout' });
  assert.equal(shell.window.destroyed, true);
  assert.equal(fx2.manager.getPresentation('chess').placement, 'attached');

  // 5. Commit detach, then fail reattach prepare via did-fail-load on attached host -> detached stays open and enabled
  p = fx2.windows.detach('chess');
  shell = fx2.windows.getShell('chess');
  fx2.completeDetach('chess', shell);
  assert.deepEqual(await p, { ok: true, status: 'detached' });

  const rp = fx2.windows.reattach('chess');
  fx2.controller.getView().webContents.emit('did-fail-load', {}, -6, 'ERR_FILE_NOT_FOUND', 'app://canvas-frame/chess?rev=1', false);
  assert.deepEqual(await rp, { ok: false, status: 'rolled_back', reason: 'did_fail_load_-6' });
  assert.equal(shell.window.destroyed, false, 'detached window preserved on reattach rollback');
  assert.equal(fx2.manager.getPresentation('chess').placement, 'detached');
  assert.ok(fx2.controller.getView().webContents.sent.some(([, u]) => u.type === 'cancel-prepare' && u.id === 'chess'));

  // 6. Reattach prepare timeout also rolls back cleanly
  const rp2 = fx2.windows.reattach('chess');
  clock2.advance(3000);
  assert.deepEqual(await rp2, { ok: false, status: 'rolled_back', reason: 'timeout' });
  assert.equal(shell.window.destroyed, false);
  assert.equal(clock2.size, 0);
});

test('rapid detach/reattach and render/close/eviction during transfer maintain strict single ownership', async t => {
  const fx = await windowedFixture();
  t.after(() => fx.cleanup());
  fx.manager.applyRender(identifiedRecord({ id: 'chess', instanceId: INSTANCE_A, title: 'Chess', htmlRevision: 1, revision: 1 }));

  // Reattach while detach is still preparing cancels detach and leaves canvas attached
  const d1 = fx.windows.detach('chess');
  const shell1 = fx.windows.getShell('chess');
  const gen1 = fx.manager.getPresentation('chess').transfer.generation;
  const r1 = await fx.windows.reattach('chess', { revealMain: true });
  assert.deepEqual(await d1, { ok: false, status: 'rolled_back', reason: 'cancelled_by_reattach' });
  assert.deepEqual(r1, { ok: true, status: 'reattached' });
  assert.equal(shell1.window.destroyed, true);
  assert.equal(fx.manager.getPresentation('chess').placement, 'attached');

  // Stale transfer-ready from gen1 is rejected
  fx.sendFrom(shell1.view.webContents, 'canvas:transfer-ready', { id: 'chess', instanceId: INSTANCE_A, htmlRevision: 1, transferGeneration: gen1 });
  assert.equal(fx.manager.getPresentation('chess').placement, 'attached');

  // Detach commits, then rapid detach during reattach prepare cancels reattach and focuses detached shell
  const d2 = fx.windows.detach('chess');
  const shell2 = fx.windows.getShell('chess');
  fx.completeDetach('chess', shell2);
  await d2;
  const r2 = fx.windows.reattach('chess');
  const d3 = await fx.windows.detach('chess');
  assert.deepEqual(await r2, { ok: false, status: 'rolled_back', reason: 'superseded_by_detach' });
  assert.deepEqual(d3, { ok: true, status: 'focused' });
  assert.equal(shell2.window.destroyed, false);
  assert.equal(fx.manager.getPresentation('chess').placement, 'detached');

  // HTML replacement during reattach prepare aborts obsolete prepare and updates detached shell in place without uncollapsing main
  fx.sendFrom(fx.controller.getView().webContents, 'canvas:collapse', { collapsed: true });
  const r3 = fx.windows.reattach('chess');
  fx.manager.applyRender(identifiedRecord({ id: 'chess', instanceId: INSTANCE_A, title: 'Chess v2', html: '<p>v2</p>', htmlRevision: 2, revision: 2 }));
  assert.deepEqual(await r3, { ok: false, status: 'cancelled', reason: 'html_changed' });
  assert.equal(fx.manager.getPresentation('chess').placement, 'detached');
  assert.equal(fx.controller.getSnapshot().collapsed, true, 'in-place detached render must not uncollapse main');
  assert.equal(shell2.window.title, 'Chess v2');

  // New incarnation (new instanceId) destroys detached shell and opens attached
  fx.manager.applyRender(identifiedRecord({ id: 'chess', instanceId: INSTANCE_B, title: 'Chess New', html: '<p>new</p>', htmlRevision: 1, revision: 1 }));
  assert.equal(shell2.window.destroyed, true);
  assert.equal(fx.manager.getPresentation('chess').placement, 'attached');
  assert.equal(fx.controller.getSnapshot().collapsed, false);

  // Close during detach prepare cancels transfer without restoring deleted content
  const d4 = fx.windows.detach('chess');
  const shell4 = fx.windows.getShell('chess');
  fx.manager.applyClose('chess');
  assert.deepEqual(await d4, { ok: false, status: 'cancelled', reason: 'closed' });
  assert.equal(shell4.window.destroyed, true);
  assert.equal(fx.manager.getPresentation('chess'), null);
  assert.deepEqual(fx.manager.getOpenCanvases(), []);

  // Eviction during detach prepare also cancels without restoring
  fx.manager.applyRender(identifiedRecord({ id: 'old', instanceId: INSTANCE_A, revision: 1 }));
  const d5 = fx.windows.detach('old');
  const shell5 = fx.windows.getShell('old');
  fx.manager.applyRender(identifiedRecord({ id: 'fresh', instanceId: INSTANCE_C, revision: 1 }), 'old');
  assert.deepEqual(await d5, { ok: false, status: 'cancelled', reason: 'evicted' });
  assert.equal(shell5.window.destroyed, true);
  assert.equal(fx.manager.getPresentation('old'), null);
});

test('owner-scoped frame loading enforces per-host isolation during attach, prepare, detach, and sibling windows', async t => {
  const fx = await windowedFixture();
  t.after(() => fx.cleanup());
  const mainWc = fx.controller.getView().webContents;
  fx.manager.applyRender(identifiedRecord({ id: 'chess', instanceId: INSTANCE_A, htmlRevision: 1, revision: 1 }));
  fx.manager.applyRender(identifiedRecord({ id: 'notes', instanceId: INSTANCE_B, htmlRevision: 1, revision: 1 }));

  assert.equal(fx.allowed({ webContentsId: mainWc.id, url: 'app://canvas-frame/chess?rev=1' }), true);
  assert.equal(fx.allowed({ webContentsId: mainWc.id, url: 'app://canvas-frame/notes?rev=1' }), true);

  // During detach prepare: chess target can load chess rev=1 only; cannot load notes or wrong rev
  const dChess = fx.windows.detach('chess');
  const chessShell = fx.windows.getShell('chess');
  const chessWc = chessShell.view.webContents;
  assert.equal(fx.allowed({ webContentsId: chessWc.id, url: 'app://canvas-frame/chess?rev=1' }), true);
  assert.equal(fx.allowed({ webContentsId: chessWc.id, url: 'app://canvas-frame/chess?rev=2' }), false);
  assert.equal(fx.allowed({ webContentsId: chessWc.id, url: 'app://canvas-frame/notes?rev=1' }), false);

  // Also verify will-frame-navigate on detached host blocks sibling canvas
  let blockedNotes = false;
  chessWc.emit('will-frame-navigate', {
    url: 'app://canvas-frame/notes?rev=1',
    isMainFrame: false,
    frame: { frameTreeNodeId: 10 },
    initiator: chessWc.mainFrame,
    preventDefault() { blockedNotes = true; },
  });
  assert.equal(blockedNotes, true);

  fx.completeDetach('chess', chessShell);
  await dChess;

  // After detach commit: main host can NO LONGER load chess; detached host owns chess only
  assert.equal(fx.allowed({ webContentsId: mainWc.id, url: 'app://canvas-frame/chess?rev=1' }), false, 'main no longer owns chess');
  assert.equal(fx.allowed({ webContentsId: mainWc.id, url: 'app://canvas-frame/notes?rev=1' }), true);
  assert.equal(fx.allowed({ webContentsId: chessWc.id, url: 'app://canvas-frame/chess?rev=1' }), true);
  assert.equal(fx.allowed({ webContentsId: chessWc.id, url: 'app://canvas-frame/notes?rev=1' }), false);

  // Detach notes too -> sibling detached windows cannot load each other's frames or send each other's IPC
  const dNotes = fx.windows.detach('notes');
  const notesShell = fx.windows.getShell('notes');
  const notesWc = notesShell.view.webContents;
  fx.completeDetach('notes', notesShell);
  await dNotes;
  assert.equal(fx.allowed({ webContentsId: notesWc.id, url: 'app://canvas-frame/chess?rev=1' }), false);
  assert.equal(fx.allowed({ webContentsId: chessWc.id, url: 'app://canvas-frame/notes?rev=1' }), false);
  // Cross-canvas IPC from sibling detached window is ignored
  fx.sendFrom(notesWc, 'canvas:close', { id: 'chess' });
  fx.sendFrom(notesWc, 'canvas:reattach', { id: 'chess' });
  assert.equal(fx.manager.getPresentation('chess').placement, 'detached');
  assert.equal(chessShell.window.destroyed, false);
});

test('pin/tab order and panel width/full-screen preference survive detach, all-detached rail, and reattach', async t => {
  const savedWidths = [];
  const fx = await windowedFixture({
    controllerOptions: {
      panelWidth: 720,
      onPanelWidthChange: (width, fullScreen) => savedWidths.push([width, fullScreen]),
    },
  });
  t.after(() => fx.cleanup());
  fx.manager.applyRender(identifiedRecord({ id: 'alpha', instanceId: INSTANCE_A, title: 'Alpha', revision: 1 }));
  fx.manager.applyRender(identifiedRecord({ id: 'beta', instanceId: INSTANCE_B, title: 'Beta', revision: 1 }));
  fx.manager.applyRender(identifiedRecord({ id: 'gamma', instanceId: INSTANCE_C, title: 'Gamma', revision: 1 }));
  fx.sendFrom(fx.controller.getView().webContents, 'canvas:pin', { id: 'gamma' });
  assert.deepEqual(fx.controller.getSnapshot().canvases.map(c => c.id), ['gamma', 'alpha', 'beta']);
  assert.equal(fx.controller.getView().bounds.width, 720);

  // Detach alpha -> panel stays 720, preference untouched
  const dAlpha = fx.windows.detach('alpha');
  fx.completeDetach('alpha');
  await dAlpha;
  assert.deepEqual(fx.controller.getSnapshot().canvases.map(c => c.id), ['gamma', 'beta']);
  assert.equal(fx.controller.getView().bounds.width, 720);
  assert.deepEqual(savedWidths, []);

  // Detach remaining two -> compact detached rail (240px), zero scrim, preferred width unchanged
  const dBeta = fx.windows.detach('beta');
  fx.completeDetach('beta');
  await dBeta;
  const dGamma = fx.windows.detach('gamma');
  const gammaShell = fx.windows.getShell('gamma');
  fx.completeDetach('gamma', gammaShell);
  await dGamma;
  await Promise.resolve();
  assert.equal(fx.controller.getSnapshot().canvases.length, 0);
  assert.equal(fx.controller.getSnapshot().detached.length, 3);
  assert.equal(fx.controller.getView().visible, true);
  assert.equal(fx.controller.getView().bounds.width, DETACHED_RAIL_WIDTH);
  assert.equal(fx.win.webContents.insertedCss.size, 0, 'all-detached rail must not dim dashboard');
  assert.equal(fx.controller.getSnapshot().preferredWidth, 720);
  assert.deepEqual(savedWidths, []);

  // Unpin gamma from its detached window, then reattach all three -> exact order & 720px restored
  fx.sendFrom(gammaShell.view.webContents, 'canvas:pin', { id: 'gamma' });
  for (const id of ['beta', 'alpha', 'gamma']) {
    const rp = fx.windows.reattach(id, { revealMain: true });
    fx.completeReattach(id);
    await rp;
  }
  assert.deepEqual(fx.controller.getSnapshot().canvases.map(c => c.id), ['alpha', 'beta', 'gamma'], 'remembered tab order restored with updated pin');
  assert.equal(fx.controller.getView().bounds.width, 720);
  assert.equal(fx.controller.getSnapshot().preferredWidth, 720);
  assert.deepEqual(savedWidths, []);
});

test('native close returns without surfacing hidden main, explicit Close canvas dismisses, and destroy suppresses reattach', async t => {
  const fx = await windowedFixture();
  t.after(() => fx.cleanup());
  fx.manager.applyRender(identifiedRecord({ id: 'chess', instanceId: INSTANCE_A, title: 'Chess', data: { turn: 'w' }, dataRevision: 1, revision: 2 }));
  fx.manager.applyRender(identifiedRecord({ id: 'notes', instanceId: INSTANCE_B, title: 'Notes', revision: 1 }));

  const dChess = fx.windows.detach('chess');
  const chessShell = fx.windows.getShell('chess');
  fx.completeDetach('chess', chessShell);
  await dChess;
  const dNotes = fx.windows.detach('notes');
  const notesShell = fx.windows.getShell('notes');
  fx.completeDetach('notes', notesShell);
  await dNotes;

  // 1. Native close on chess window prevents immediate close, reattaches WITHOUT calling win.show(), then closes shell
  const shownBefore = fx.win.shown;
  chessShell.window.close();
  assert.equal(chessShell.window.destroyed, false, 'native close waits for hidden prepare commit');
  fx.completeReattach('chess');
  assert.equal(chessShell.window.destroyed, true, 'shell closes after commit');
  assert.equal(fx.win.shown, shownBefore, 'native close must respect hidden main window');
  assert.equal(fx.manager.getPresentation('chess').placement, 'attached');
  assert.deepEqual(fx.controller.getSnapshot().canvases.find(c => c.id === 'chess').data, { turn: 'w' });

  // 2. Explicit Close canvas in detached notes window dismisses locally and suppresses reattach
  fx.sendFrom(notesShell.view.webContents, 'canvas:close', { id: 'notes' });
  assert.equal(notesShell.window.destroyed, true);
  assert.equal(fx.manager.getPresentation('notes'), null);
  assert.equal(fx.controller.getSnapshot().canvases.some(c => c.id === 'notes'), false);
  // Reconnect snapshot keeps notes dismissed
  fx.manager.applySnapshot([
    identifiedRecord({ id: 'chess', instanceId: INSTANCE_A, title: 'Chess', data: { turn: 'w' }, dataRevision: 1, revision: 2 }),
    identifiedRecord({ id: 'notes', instanceId: INSTANCE_B, title: 'Notes', revision: 1 }),
  ]);
  assert.equal(fx.manager.getPresentation('notes'), null);

  // 3. Re-detach chess and destroy window manager -> suppresses reattach and closes owned webContents
  const dChess2 = fx.windows.detach('chess');
  const chessShell2 = fx.windows.getShell('chess');
  fx.completeDetach('chess', chessShell2);
  await dChess2;
  fx.windows.destroy();
  assert.equal(chessShell2.window.destroyed, true);
  assert.equal(chessShell2.view.webContents.isDestroyed(), true);
  assert.equal(fx.manager.getPresentation('chess').placement, 'detached', 'destroy suppresses reattach');
});

test('computeDetachedInitialBounds clamps to work area and falls back cleanly without screen', () => {
  const noScreen = computeDetachedInitialBounds();
  assert.deepEqual(noScreen, { width: DEFAULT_DETACHED_WIDTH, height: DEFAULT_DETACHED_HEIGHT });
  const small = computeDetachedInitialBounds({
    parentWindow: { getBounds: () => ({ x: 500, y: 400, width: 600, height: 500 }) },
    screen: { getDisplayMatching: () => ({ workArea: { x: 0, y: 25, width: 500, height: 480 } }) },
  });
  assert.equal(small.width, 500);
  assert.equal(small.height, 480);
  assert.equal(small.x, 0);
  assert.equal(small.y, 25);
});

test('canvas-host supports detach toolbar, detached placeholders, detached host prepare/commit, and in-place reattach promotion', async () => {
  class HostElement {
    constructor(tag = 'div', id = '') {
      this.tag = tag;
      this.id = id;
      this.className = '';
      this.hidden = false;
      this.disabled = false;
      this.inert = false;
      this.textContent = '';
      this.title = '';
      this.src = '';
      this.style = {};
      this.attrs = new Map();
      this.children = [];
      this.listeners = new Map();
      this.parentElement = null;
      this.contentWindow = tag === 'iframe' ? { posted: [], postMessage(msg, target) { this.posted.push({ msg, target }); } } : null;
    }
    setAttribute(k, v) { this.attrs.set(k, String(v)); }
    getAttribute(k) { return this.attrs.get(k) ?? null; }
    removeAttribute(k) { this.attrs.delete(k); }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    emit(type, ev = {}) { for (const fn of this.listeners.get(type) || []) fn(ev); }
    append(...nodes) { this.children.push(...nodes); for (const node of nodes) node.parentElement = this; }
    remove() {
      if (this.parentElement) {
        this.parentElement.children = this.parentElement.children.filter(node => node !== this);
        this.parentElement = null;
      }
    }
    replaceChildren(...nodes) {
      for (const child of this.children) child.parentElement = null;
      this.children = [...nodes];
      for (const node of nodes) node.parentElement = this;
    }
  }

  function runHost(initialSnapshot) {
    const byId = new Map([
      ['panel', new HostElement('section', 'panel')],
      ['collapsedRail', new HostElement('div', 'collapsedRail')],
      ['railCount', new HostElement('span', 'railCount')],
      ['reloadButton', new HostElement('button', 'reloadButton')],
      ['detachButton', new HostElement('button', 'detachButton')],
      ['reattachButton', new HostElement('button', 'reattachButton')],
      ['collapseButton', new HostElement('button', 'collapseButton')],
      ['expandButton', new HostElement('button', 'expandButton')],
      ['tabBar', new HostElement('nav', 'tabBar')],
      ['detachedList', new HostElement('div', 'detachedList')],
      ['stage', new HostElement('main', 'stage')],
      ['resizeHandle', new HostElement('div', 'resizeHandle')],
      ['fullScreenButton', new HostElement('button', 'fullScreenButton')],
      ['fullScreenIcon', new HostElement('path', 'fullScreenIcon')],
    ]);
    let updateCb;
    const calls = [];
    const hostJsPath = fileURLToPath(new URL('../src/canvas-host.js', import.meta.url));
    vm.runInNewContext(readFileSync(hostJsPath, 'utf8'), {
      document: {
        body: new HostElement('body'),
        getElementById: id => byId.get(id) || null,
        createElement: tag => new HostElement(tag),
      },
      window: {
        consoleCanvasHost: {
          onCanvasUpdate: fn => { updateCb = fn; return () => {}; },
          getSnapshot: async () => initialSnapshot,
          setCollapsed: v => calls.push(['collapse', v]),
          togglePin: id => calls.push(['pin', id]),
          closeCanvas: id => calls.push(['close', id]),
          setPanelWidth: () => {},
          detachCanvas: id => calls.push(['detach', id]),
          reattachCanvas: id => calls.push(['reattach', id]),
          focusCanvas: id => calls.push(['focus', id]),
          reportTransferReady: p => calls.push(['ready', JSON.parse(JSON.stringify(p))]),
          reportState: s => calls.push(['state', JSON.parse(JSON.stringify(s))]),
        },
        innerWidth: 531,
        addEventListener() {},
      },
      setInterval: () => 0,
      clearInterval: () => {},
      setTimeout: () => 0,
      clearTimeout: () => {},
    }, { filename: hostJsPath });
    return { byId, calls, send: u => updateCb(u) };
  }

  // 1. Attached host: detach click, detached placeholder actions, and in-place prepare-attach promotion
  const attached = runHost({
    type: 'snapshot',
    hostRole: 'attached',
    canvases: [
      { id: 'notes', instanceId: INSTANCE_A, revision: 1, title: 'Notes', pinned: false, htmlRevision: 1, dataRevision: 0, data: null, moving: false, preparing: false, transferGeneration: null },
      { id: 'chess', instanceId: INSTANCE_B, revision: 2, title: 'Chess', pinned: false, htmlRevision: 1, dataRevision: 1, data: { fen: 'start' }, moving: false, preparing: false, transferGeneration: null },
    ],
    detached: [],
    activeId: 'chess',
    collapsed: false,
    panelWidth: 531, windowWidth: 1100, fullScreen: false, dragging: false,
  });
  await Promise.resolve();
  attached.byId.get('detachButton').emit('click');
  assert.deepEqual(attached.calls.find(([type]) => type === 'detach'), ['detach', 'chess']);

  // After chess detaches, placeholder renders with Bring forward + Reattach and stage has only Notes iframe
  attached.send({
    type: 'snapshot',
    hostRole: 'attached',
    canvases: [
      { id: 'notes', instanceId: INSTANCE_A, revision: 1, title: 'Notes', pinned: false, htmlRevision: 1, dataRevision: 0, data: null, moving: false, preparing: false, transferGeneration: null },
    ],
    detached: [{ id: 'chess', instanceId: INSTANCE_B, title: 'Chess', pinned: false, moving: false }],
    activeId: 'notes',
    collapsed: false,
    panelWidth: 531, windowWidth: 1100, fullScreen: false, dragging: false,
  });
  const list = attached.byId.get('detachedList');
  assert.equal(list.hidden, false);
  assert.equal(list.children.length, 1);
  assert.match(list.children[0].children[0].textContent, /Chess ↗ · Open in another window/);
  list.children[0].children[1].children[0].emit('click'); // Bring forward
  list.children[0].children[1].children[1].emit('click'); // Reattach
  assert.ok(attached.calls.some(([t, id]) => t === 'focus' && id === 'chess'));
  assert.ok(attached.calls.some(([t, id]) => t === 'reattach' && id === 'chess'));

  // Hidden prepare-attach mounts inert preparing iframe alongside Notes without disturbing Notes
  const stage = attached.byId.get('stage');
  const notesFrame = stage.children[0];
  attached.send({
    type: 'prepare-attach',
    canvas: { id: 'chess', instanceId: INSTANCE_B, revision: 3, title: 'Chess', pinned: false, htmlRevision: 1, dataRevision: 2, data: { fen: 'e2e4' } },
    transferGeneration: 9,
  });
  assert.equal(stage.children.length, 2);
  const preparingChessFrame = stage.children[1];
  assert.equal(preparingChessFrame.inert, true);
  assert.equal(preparingChessFrame.getAttribute('data-preparing'), 'true');
  preparingChessFrame.emit('load');
  assert.deepEqual(attached.calls.at(-1), ['ready', { id: 'chess', instanceId: INSTANCE_B, htmlRevision: 1, transferGeneration: 9 }]);

  // Commit promotes the SAME iframe node in place (no reload!) and delivers newer dataRevision
  attached.send({
    type: 'snapshot',
    hostRole: 'attached',
    canvases: [
      { id: 'notes', instanceId: INSTANCE_A, revision: 1, title: 'Notes', pinned: false, htmlRevision: 1, dataRevision: 0, data: null, moving: false, preparing: false, transferGeneration: null },
      { id: 'chess', instanceId: INSTANCE_B, revision: 4, title: 'Chess', pinned: false, htmlRevision: 1, dataRevision: 3, data: { fen: 'e2e4 e7e5' }, moving: false, preparing: false, transferGeneration: null },
    ],
    detached: [],
    activeId: 'chess',
    selectActive: true,
    collapsed: false,
    panelWidth: 531, windowWidth: 1100, fullScreen: false, dragging: false,
  });
  assert.equal(stage.children.length, 1);
  assert.equal(stage.children[0], preparingChessFrame, 'prepared iframe is promoted without reparenting/reloading');
  assert.notEqual(stage.children[0], notesFrame);
  assert.equal(preparingChessFrame.inert, false);
  assert.equal(preparingChessFrame.getAttribute('data-preparing'), null);
  assert.deepEqual(JSON.parse(JSON.stringify(preparingChessFrame.contentWindow.posted.at(-1).msg)), { type: 'canvas:set-data', data: { fen: 'e2e4 e7e5' } });

  // cancel-prepare removes only the preparing iframe
  attached.send({
    type: 'prepare-attach',
    canvas: { id: 'other', instanceId: INSTANCE_C, revision: 1, title: 'Other', pinned: false, htmlRevision: 1, dataRevision: 0, data: null },
    transferGeneration: 10,
  });
  assert.equal(stage.children.length, 2);
  attached.send({ type: 'cancel-prepare', id: 'other', transferGeneration: 10 });
  assert.equal(stage.children.length, 1);
  assert.equal(stage.children[0], preparingChessFrame);

  // 2. Detached host: prepares inert, reports ready on load, enables on commit, never reports global state
  const detachedHost = runHost({
    type: 'snapshot',
    hostRole: 'detached',
    canvases: [{ id: 'chess', instanceId: INSTANCE_B, revision: 2, title: 'Chess', pinned: false, htmlRevision: 1, dataRevision: 1, data: { fen: 'start' }, moving: false, preparing: true, transferGeneration: 4 }],
    detached: [],
    activeId: 'chess',
    collapsed: false,
    panelWidth: 640, windowWidth: 640, fullScreen: false, dragging: false,
  });
  await Promise.resolve();
  assert.equal(detachedHost.byId.get('detachButton').hidden, true);
  assert.equal(detachedHost.byId.get('reattachButton').hidden, false);
  assert.equal(detachedHost.byId.get('reattachButton').disabled, true, 'disabled while preparing');
  assert.equal(detachedHost.byId.get('resizeHandle').hidden, true);
  assert.equal(detachedHost.byId.get('fullScreenButton').hidden, true);
  assert.equal(detachedHost.byId.get('collapseButton').hidden, true);
  assert.equal(detachedHost.calls.some(([t]) => t === 'state'), false, 'detached host does not stomp global state');
  const detachedFrame = detachedHost.byId.get('stage').children[0];
  assert.equal(detachedFrame.inert, true);
  detachedFrame.emit('load');
  assert.deepEqual(detachedHost.calls.at(-1), ['ready', { id: 'chess', instanceId: INSTANCE_B, htmlRevision: 1, transferGeneration: 4 }]);

  // Commit snapshot enables iframe and reattach button
  detachedHost.send({
    type: 'snapshot',
    hostRole: 'detached',
    canvases: [{ id: 'chess', instanceId: INSTANCE_B, revision: 3, title: 'Chess', pinned: false, htmlRevision: 1, dataRevision: 2, data: { fen: 'e2e4' }, moving: false, preparing: false, transferGeneration: null }],
    detached: [],
    activeId: 'chess',
    collapsed: false,
    panelWidth: 640, windowWidth: 640, fullScreen: false, dragging: false,
  });
  assert.equal(detachedFrame.inert, false);
  assert.equal(detachedHost.byId.get('reattachButton').disabled, false);
  detachedHost.byId.get('reattachButton').emit('click');
  assert.deepEqual(detachedHost.calls.at(-1), ['reattach', 'chess']);
});

test('detached window lifecycle covers IPC role guards, resize, subframe recovery, load rejection, host crash rollback, and missing service', async t => {
  const fx = await windowedFixture();
  t.after(() => fx.cleanup());
  const mainWc = fx.controller.getView().webContents;
  fx.manager.applyRender(identifiedRecord({ id: 'chess', instanceId: INSTANCE_A, title: 'Chess', revision: 1 }));

  // Detach via IPC from attached host
  fx.sendFrom(mainWc, 'canvas:detach', { id: 'chess' });
  const shell = fx.windows.getShell('chess');
  assert.ok(shell);
  shell.view.webContents.emit('did-finish-load');
  fx.completeDetach('chess', shell);
  assert.deepEqual(fx.windows.getDetachedIds(), ['chess']);
  assert.equal(fx.windows.getFocusedCanvasId(), 'chess');

  // Detached host cannot call canvas:detach or canvas:focus; attached host can focus detached via IPC
  fx.sendFrom(shell.view.webContents, 'canvas:detach', { id: 'chess' });
  fx.sendFrom(shell.view.webContents, 'canvas:focus', { id: 'chess' });
  const focusesBefore = shell.window.focuses;
  fx.sendFrom(mainWc, 'canvas:focus', { id: 'chess' });
  assert.equal(shell.window.focuses, focusesBefore + 1);

  // Detached window resize updates child view bounds and sends layout; reloadAssets reloads detached webContents
  shell.window.bounds = { x: 100, y: 100, width: 800, height: 650 };
  shell.window.emit('resize');
  assert.deepEqual(shell.view.bounds, { x: 0, y: 0, width: 800, height: 650 });
  assert.equal(shell.view.webContents.sent.at(-1)[1].type, 'layout');
  fx.windows.reloadAssets();
  assert.equal(shell.view.webContents.reloaded, 1);

  // Committed detached subframe did-fail-load triggers bounded recovery (max 3)
  for (let i = 0; i < 4; i++) {
    shell.view.webContents.emit('did-fail-load', {}, -2, 'ERR_FAILED', 'app://canvas-frame/chess?rev=1', false);
  }
  const recoveries = shell.view.webContents.sent.filter(([, u]) => u.type === 'recover-frame' && u.id === 'chess');
  assert.equal(recoveries.length, 3);

  // Reattach prepare rolls back immediately if attached host crashes/unmounts
  const rp = fx.windows.reattach('chess');
  mainWc.emit('render-process-gone', {}, { reason: 'crashed' });
  assert.deepEqual(await rp, { ok: false, status: 'rolled_back', reason: 'attached_host_removed' });
  assert.equal(shell.window.destroyed, false);

  // Missing service destroys detached shells cleanly
  fx.manager.applyMissing();
  assert.equal(shell.window.destroyed, true);
  assert.deepEqual(fx.windows.getDetachedIds(), []);
  assert.equal(fx.windows.getFocusedCanvasId(), null);

  // Re-render attached canvas; already-attached reattach reveals main without transfer; loadURL rejection rolls back detach
  fx.controller.destroy();
  const fx2 = await windowedFixture();
  t.after(() => fx2.cleanup());
  fx2.manager.applyRender(identifiedRecord({ id: 'board', instanceId: INSTANCE_B, title: 'Board', revision: 1 }));
  assert.deepEqual(await fx2.windows.reattach('board', { revealMain: true }), { ok: true, status: 'already_attached' });
  assert.equal(fx2.win.shown, 1);
  // Force next detached view loadURL to reject
  const origRegister = fx2.manager.registerHost;
  const fx3 = await windowedFixture({
    windowOptions: {
      WebContentsViewClass: class RejectingView extends FakeView {
        constructor(opts) {
          super();
          this.options = opts;
          this.webContents = makeMockContents(999);
          this.webContents.loadURL = () => Promise.reject(new Error('ERR_BLOCKED'));
        }
      },
    },
  });
  t.after(() => fx3.cleanup());
  fx3.manager.applyRender(identifiedRecord({ id: 'board', instanceId: INSTANCE_B, title: 'Board', revision: 1 }));
  assert.deepEqual(await fx3.windows.detach('board'), { ok: false, status: 'rolled_back', reason: 'load_rejected' });
  assert.equal(fx3.manager.getPresentation('board').placement, 'attached');
  assert.equal(origRegister, fx2.manager.registerHost);
});

test('display clamp with fake screen API relocates off-screen windows, keeps preferred geometry across transient shrinks, and debounces user saves', async t => {
  const clock = fakeTimers();
  let displays = [
    { id: 1, workArea: { x: 0, y: 25, width: 1440, height: 875 } },
    { id: 2, workArea: { x: 1440, y: 25, width: 1920, height: 1055 } },
  ];
  const fakeScreen = Object.assign(new EventEmitter(), {
    getAllDisplays: () => displays,
    getPrimaryDisplay: () => displays[0],
    getDisplayMatching: bounds => resolveTargetDisplay({ screen: { getAllDisplays: () => displays }, bounds }),
  });
  const powerMonitor = new EventEmitter();
  const saved = [];
  const savedGeometryById = new Map([
    ['chess', { x: 1800, y: 120, width: 760, height: 820, displayId: 2, maximized: true }],
  ]);
  const fx = await windowedFixture({
    screen: fakeScreen,
    windowOptions: {
      powerMonitor,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      geometrySaveDebounceMs: GEOMETRY_SAVE_DEBOUNCE_MS,
      getSavedGeometry: id => savedGeometryById.get(id) || null,
      onSaveGeometry: entry => saved.push(JSON.parse(JSON.stringify(entry))),
    },
  });
  t.after(() => fx.cleanup());

  // Saved geometry never opens a canvas on its own
  fx.manager.applySnapshot([identifiedRecord({ id: 'chess', instanceId: INSTANCE_A, title: 'Chess', revision: 1 })]);
  assert.equal(fx.detachedWindows.length, 0);

  // Explicit detach consults saved display + maximized state (never fullscreen)
  fx.manager.applyRender(identifiedRecord({ id: 'chess', instanceId: INSTANCE_A, title: 'Chess', htmlRevision: 2, revision: 2 }));
  const dp = fx.windows.detach('chess');
  const shell = fx.windows.getShell('chess');
  assert.equal(shell.window.bounds.x, 1800);
  assert.equal(shell.window.bounds.width, 760);
  fx.completeDetach('chess', shell);
  await dp;
  assert.equal(shell.window.maximized, true, 'restores saved maximized state on commit');
  assert.deepEqual(shell.window.getBounds(), { x: 1440, y: 25, width: 1920, height: 1055 }, 'fake maximize fills display 2 workArea');
  assert.equal(saved.length, 0, 'restoring saved geometry does not trigger redundant write');

  // B1: wake, display plug, work-area change, and leaving fullscreen must NOT unmaximize a maximized window whose display still exists
  powerMonitor.emit('resume');
  fakeScreen.emit('display-added');
  fakeScreen.emit('display-metrics-changed');
  shell.window.emit('leave-full-screen');
  clock.advance(GEOMETRY_SAVE_DEBOUNCE_MS);
  assert.equal(shell.window.maximized, true, 'maximized window stays maximized across wake and display events');
  assert.deepEqual(shell.window.getBounds(), { x: 1440, y: 25, width: 1920, height: 1055 });
  assert.equal(saved.length, 0, 'no spurious maximized:false save on wake/display events');

  // Removing display 2 while maximized DOES relocate the off-screen window onto display 1 without overwriting preferred maximized state
  displays = [{ id: 1, workArea: { x: 0, y: 25, width: 1440, height: 875 } }];
  fakeScreen.emit('display-removed');
  const relocatedMax = shell.window.getBounds();
  assert.ok(relocatedMax.x >= 0 && relocatedMax.x + relocatedMax.width <= 1440, 'off-screen maximized window relocated to remaining display');
  assert.equal(fx.windows.getShell('chess').preferredGeometry.maximized, true, 'preferred maximized preserved across display-removal clamp');
  // Restore display 2 and move back before testing user unmaximize/move/resize
  displays = [
    { id: 1, workArea: { x: 0, y: 25, width: 1440, height: 875 } },
    { id: 2, workArea: { x: 1440, y: 25, width: 1920, height: 1055 } },
  ];
  shell.window.maximized = true;

  // User unmaximizes, moves and resizes -> debounced persistence fires once after 400 ms
  shell.window.unmaximize();
  shell.window.bounds = { x: 1700, y: 150, width: 700, height: 750 };
  shell.window.normalBounds = { ...shell.window.bounds };
  shell.window.emit('move');
  shell.window.emit('resize');
  clock.advance(GEOMETRY_SAVE_DEBOUNCE_MS - 1);
  assert.equal(saved.length, 0);
  clock.advance(1);
  assert.equal(saved.length, 1);
  assert.deepEqual(saved[0], {
    id: 'chess',
    bounds: { x: 1700, y: 150, width: 700, height: 750 },
    displayId: 2,
    maximized: false,
  });

  // Display 2 is removed -> window relocates to display 1 reachable workArea without overwriting preferredGeometry
  displays = [{ id: 1, workArea: { x: 0, y: 25, width: 1000, height: 600 } }];
  fakeScreen.emit('display-removed');
  const clamped = shell.window.getBounds();
  assert.ok(clamped.x >= 0 && clamped.x + clamped.width <= 1000, 'relocated horizontally within remaining display');
  assert.ok(clamped.y >= 25 && clamped.y + clamped.height <= 625, 'relocated vertically within remaining display');
  assert.equal(clamped.height, 600, 'transiently clamped to smaller display height');
  assert.equal(fx.windows.getShell('chess').preferredGeometry.height, 750, 'preferred height preserved across transient shrink');
  assert.equal(saved.length, 1, 'display clamp must not overwrite persisted user preference');

  // Fullscreen resize is ignored; wake / leave-full-screen relocates cleanly
  shell.window.fullScreen = true;
  shell.window.bounds = { x: 0, y: 0, width: 2000, height: 1200 };
  shell.window.emit('resize');
  clock.advance(GEOMETRY_SAVE_DEBOUNCE_MS);
  assert.equal(saved.length, 1, 'fullscreen bounds never saved as normal geometry');
  shell.window.fullScreen = false;
  powerMonitor.emit('resume');
  assert.ok(shell.window.getBounds().height <= 600);

  // Direct clampDetachedBounds sanity check on tiny workArea
  assert.deepEqual(clampDetachedBounds({ x: 9999, y: -500, width: 640, height: 700 }, { x: 0, y: 25, width: 300, height: 280 }),
    { x: 0, y: 25, width: 300, height: 280 });
});

test('detached renderer crash recovery uses bounded backoff and shows trusted Retry/Reattach/Close controls after 3 recoveries in 30s', async t => {
  const clock = fakeTimers();
  let fakeNow = 10_000;
  const fx = await windowedFixture({
    windowOptions: {
      now: () => fakeNow,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    },
  });
  t.after(() => fx.cleanup());
  fx.manager.applyRender(identifiedRecord({ id: 'chess', instanceId: INSTANCE_A, title: 'Chess', revision: 1 }));
  const dp = fx.windows.detach('chess');
  fx.completeDetach('chess');
  await dp;

  // Crash 1 -> immediate recovery (0 ms), revokes old host
  let oldWc = fx.windows.getShell('chess').view.webContents;
  oldWc.emit('render-process-gone', {}, { reason: 'crashed' });
  assert.equal(oldWc.isDestroyed(), true);
  assert.throws(() => fx.ipcMain.invoke('canvas:snapshot', { sender: oldWc, senderFrame: oldWc.mainFrame }), /Untrusted/);
  clock.advance(0);
  let currentWc = fx.windows.getShell('chess').view.webContents;
  assert.notEqual(currentWc, oldWc);
  assert.equal(fx.windows.getShell('chess').crashedFallback, false);

  // Crash 2 -> 500 ms backoff; reconnect snapshot during the recovery gap must NOT strand or destroy the shell (N2)
  fakeNow += 1000;
  currentWc.emit('render-process-gone', {}, { reason: 'crashed' });
  clock.advance(250);
  assert.equal(fx.windows.getShell('chess').view, null);
  fx.manager.applySnapshot([identifiedRecord({ id: 'chess', instanceId: INSTANCE_A, title: 'Chess', revision: 1 })]);
  assert.ok(fx.windows.getShell('chess'), 'reconnect snapshot during crash-recovery backoff must not close detached shell');
  assert.equal(fx.windows.getShell('chess').window.destroyed, false);
  clock.advance(249);
  assert.equal(fx.windows.getShell('chess').view, null);
  clock.advance(1);
  currentWc = fx.windows.getShell('chess').view.webContents;
  assert.ok(currentWc);

  // Crash 3 -> 1000 ms backoff
  fakeNow += 1000;
  currentWc.emit('render-process-gone', {}, { reason: 'crashed' });
  clock.advance(999);
  assert.equal(fx.windows.getShell('chess').view, null);
  clock.advance(1);
  currentWc = fx.windows.getShell('chess').view.webContents;
  assert.ok(currentWc);
  assert.equal(fx.windows.getShell('chess').crashedFallback, false);

  // Crash 4 within 30 s -> enters trusted crash-fallback mode (Retry / Reattach / Close, no iframe)
  fakeNow += 1000;
  currentWc.emit('render-process-gone', {}, { reason: 'crashed' });
  assert.equal(fx.windows.getShell('chess').crashedFallback, true);
  let fallbackWc = fx.windows.getShell('chess').view.webContents;
  const fallbackSnap = fx.ipcMain.invoke('canvas:snapshot', { sender: fallbackWc, senderFrame: fallbackWc.mainFrame });
  assert.equal(fallbackSnap.crashed, true);
  assert.equal(fx.allowed({ webContentsId: fallbackWc.id, url: 'app://canvas-frame/chess?rev=1' }), false, 'fallback mode blocks frame reload until user retries');

  // N3: Crashing the fallback host even > 30 s later keeps fallback sticky with bounded backoff and a hard respawn cap
  fakeNow += DETACHED_CRASH_WINDOW_MS + 1000;
  fallbackWc.emit('render-process-gone', {}, { reason: 'crashed' });
  assert.equal(fx.windows.getShell('chess').view, null, 'fallback respawn backs off instead of tight-looping');
  assert.equal(fx.windows.getShell('chess').crashedFallback, true);
  clock.advance(499);
  assert.equal(fx.windows.getShell('chess').view, null);
  clock.advance(1);
  fallbackWc = fx.windows.getShell('chess').view.webContents;
  assert.ok(fallbackWc);
  assert.equal(fx.windows.getShell('chess').crashedFallback, true, 'fallback remains sticky after 30 s until explicit Retry');
  assert.equal(fx.allowed({ webContentsId: fallbackWc.id, url: 'app://canvas-frame/chess?rev=1' }), false, 'frames stay blocked after fallback respawn');

  // Trusted Retry clears crash cap and fallback state and re-enables the frame
  fx.sendFrom(fallbackWc, 'canvas:retry', { id: 'chess' });
  assert.equal(fx.windows.getShell('chess').crashedFallback, false);
  const retriedSnap = fx.ipcMain.invoke('canvas:snapshot', { sender: fallbackWc, senderFrame: fallbackWc.mainFrame });
  assert.equal(retriedSnap.crashed, false);
  assert.equal(fx.allowed({ webContentsId: fallbackWc.id, url: 'app://canvas-frame/chess?rev=1' }), true);

  // Verify fallback hard cap stops respawning after 3 fallback crashes
  for (let i = 0; i < 4; i++) {
    const wc = fx.windows.getShell('chess').view.webContents;
    wc.emit('render-process-gone', {}, { reason: 'crashed' });
    clock.advance(5000);
  }
  assert.equal(fx.windows.getShell('chess').crashedFallback, true);
  for (let i = 0; i < 4; i++) {
    const wc = fx.windows.getShell('chess').view?.webContents;
    if (wc) wc.emit('render-process-gone', {}, { reason: 'crashed' });
    clock.advance(5000);
  }
  assert.equal(fx.windows.getShell('chess').view, null, 'fallback stops respawning once fallback crash cap is reached');
  // Reconnect snapshot that removes canvas during fallback still cleans up the shell
  fx.manager.applySnapshot([]);
  assert.equal(fx.windows.getShell('chess'), null);
});

test('focus and narration arbitration tracks native focus, retains target on dashboard focus, ignores background nulls, and caches pages per instance/rev', async t => {
  const emitted = [];
  const fx = await windowedFixture({
    controllerOptions: { onStateChange: s => emitted.push(JSON.parse(JSON.stringify(s))) },
  });
  t.after(() => fx.cleanup());
  const mainWc = fx.controller.getView().webContents;
  fx.manager.applyRender(identifiedRecord({ id: 'notes', instanceId: INSTANCE_A, title: 'Notes', htmlRevision: 1, revision: 1, hasManifest: true, pageCount: 5 }));
  fx.manager.applyRender(identifiedRecord({ id: 'chess', instanceId: INSTANCE_B, title: 'Chess', htmlRevision: 1, revision: 1, hasManifest: true, pageCount: 6 }));

  // Attached Notes reports page 2
  fx.sendFrom(mainWc, 'canvas:state', { id: 'notes', htmlRevision: 1, page: 2, navSeq: null, autoNarrate: false });
  assert.deepEqual(emitted.at(-1), { id: 'notes', htmlRevision: 1, page: 2, navSeq: null, autoNarrate: false });

  // Detach Chess -> detached window gets focus -> arbitration switches to Chess
  const dp = fx.windows.detach('chess');
  const chessShell = fx.windows.getShell('chess');
  fx.completeDetach('chess', chessShell);
  await dp;
  assert.equal(emitted.at(-1).id, 'chess');

  // Detached Chess reports page 4
  fx.sendFrom(chessShell.view.webContents, 'canvas:state', { id: 'chess', htmlRevision: 1, page: 4, navSeq: null, autoNarrate: false });
  assert.deepEqual(emitted.at(-1), { id: 'chess', htmlRevision: 1, page: 4, navSeq: null, autoNarrate: false });

  // Background null report from main host is ignored while Chess is active
  const beforeBgNull = emitted.length;
  fx.sendFrom(mainWc, 'canvas:state', { id: null, htmlRevision: null, page: null, navSeq: null, autoNarrate: false });
  assert.equal(emitted.length, beforeBgNull, 'background host null must not clear active detached target');

  // Background null report from detached host is also ignored
  fx.sendFrom(chessShell.view.webContents, 'canvas:state', { id: null, htmlRevision: null, page: null, navSeq: null, autoNarrate: false });
  assert.equal(emitted.length, beforeBgNull);

  // Focusing main window with attached Notes visible switches back to Notes at its cached page 2
  fx.win.emit('focus');
  assert.deepEqual(emitted.at(-1), { id: 'notes', htmlRevision: 1, page: 2, navSeq: null, autoNarrate: false });

  // Background detached Chess page flip updates cache without overwriting Notes
  const beforeBgPage = emitted.length;
  fx.sendFrom(chessShell.view.webContents, 'canvas:state', { id: 'chess', htmlRevision: 1, page: 5, navSeq: null, autoNarrate: false });
  assert.equal(emitted.length, beforeBgPage, 'background detached page flip must not overwrite focused main');

  // Re-focusing detached Chess immediately reports its cached page 5
  chessShell.window.focus();
  assert.deepEqual(emitted.at(-1), { id: 'chess', htmlRevision: 1, page: 5, navSeq: null, autoNarrate: false });

  // Collapsing main panel then focusing dashboard retains Chess (last eligible target)
  fx.sendFrom(mainWc, 'canvas:collapse', { collapsed: true });
  const beforeDashFocus = emitted.length;
  fx.win.emit('focus');
  assert.equal(emitted.length, beforeDashFocus, 'focusing dashboard with no eligible attached canvas retains last eligible target');
  assert.equal(fx.manager.getNarrationState().id, 'chess');

  // Expanding main panel, then minimizing Chess falls back deterministically to Notes (cached page 2)
  fx.sendFrom(mainWc, 'canvas:collapse', { collapsed: false });
  chessShell.window.minimized = true;
  chessShell.window.emit('minimize');
  assert.deepEqual(emitted.at(-1), { id: 'notes', htmlRevision: 1, page: 2, navSeq: null, autoNarrate: false });

  // Hiding main window with no eligible detached canvas left clears state ONCE
  fx.win.emit('hide');
  assert.deepEqual(emitted.at(-1), { id: null, htmlRevision: null, page: null, navSeq: null, autoNarrate: false });

  // Restoring Chess makes it active again; shutdown clears once
  chessShell.window.restore();
  assert.deepEqual(emitted.at(-1), { id: 'chess', htmlRevision: 1, page: 5, navSeq: null, autoNarrate: false });
  const beforeShutdown = emitted.length;
  fx.controller.clearStateForShutdown();
  fx.controller.clearStateForShutdown();
  assert.equal(emitted.length, beforeShutdown + 1, 'shutdown clears active target once');
  assert.equal(emitted.at(-1).id, null);
});

test('navigate rejects closed/never-opened canvases with canvas_not_open and routes to detached owner without stealing focus', async t => {
  const fx = await windowedFixture();
  t.after(() => fx.cleanup());
  fx.manager.applySnapshot([
    identifiedRecord({ id: 'stored', instanceId: INSTANCE_A, htmlRevision: 1, revision: 1, hasManifest: true, pageCount: 4 }),
  ]);
  assert.deepEqual(fx.controller.applyNavigate({ id: 'stored', htmlRevision: 1, page: 2, navSeq: 1 }), { ok: false, error: 'canvas_not_open' });
  assert.equal(fx.detachedWindows.length, 0);
  assert.deepEqual(fx.manager.getOpenCanvases(), []);

  fx.manager.applyRender(identifiedRecord({ id: 'deck', instanceId: INSTANCE_B, title: 'Deck', htmlRevision: 1, revision: 1, hasManifest: true, pageCount: 4 }));
  const dp = fx.windows.detach('deck');
  const shell = fx.windows.getShell('deck');
  fx.completeDetach('deck', shell);
  await dp;
  const focusesBefore = shell.window.focuses;
  const navResult = fx.controller.applyNavigate({ id: 'deck', htmlRevision: 1, page: 3, navSeq: 1 });
  assert.deepEqual(navResult, { ok: true, placement: 'detached' });
  assert.equal(shell.window.focuses, focusesBefore, 'navigate must not steal native focus');
  assert.deepEqual(shell.view.webContents.sent.at(-1)[1], { type: 'navigate', id: 'deck', htmlRevision: 1, page: 3, navSeq: 1 });

  // After local dismiss, navigate returns canvas_not_open and does not reopen
  fx.sendFrom(shell.view.webContents, 'canvas:close', { id: 'deck' });
  assert.deepEqual(fx.controller.applyNavigate({ id: 'deck', htmlRevision: 1, page: 2, navSeq: 2 }), { ok: false, error: 'canvas_not_open' });
  assert.deepEqual(fx.manager.getOpenCanvases(), []);

  // N4: forced open-inventory report posts back to /api/canvas/open even when unchanged so server retires closed navigations
  let openPosts = 0;
  let enqueueSse;
  const sseBody = new ReadableStream({ start(c) { enqueueSse = txt => c.enqueue(new TextEncoder().encode(txt)); } });
  let navRejectedCount = 0;
  const client = createCanvasClient({
    origin: 'http://fixture.invalid',
    fetchImpl: async (url, opts) => {
      if (url.endsWith('/api/canvas/open') && opts.method === 'POST') {
        openPosts++;
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response(sseBody, { status: 200 });
    },
    getOpenCanvases: () => fx.manager.getOpenCanvases(),
    onNavigate: payload => {
      const result = fx.controller.applyNavigate(payload);
      if (result?.error === 'canvas_not_open') {
        navRejectedCount++;
        void client.reportOpenCanvases(fx.manager.getOpenCanvases(), { force: true });
      }
    },
  });
  t.after(() => client.stop());
  client.start();
  await new Promise(resolve => setImmediate(resolve));
  enqueueSse(`event: snapshot\ndata: ${JSON.stringify({ viewId: '1'.padStart(32, '0'), canvases: [] })}\n\n`);
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(openPosts, 1);
  enqueueSse(`event: navigate\ndata: ${JSON.stringify({ id: 'deck', htmlRevision: 1, page: 2, navSeq: 3 })}\n\n`);
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(navRejectedCount, 1);
  assert.equal(openPosts, 2, 'canvas_not_open forces an open-inventory refresh to the server');
});

test('carry-over fixes: Cmd-W during main recovery, host replacement rollback, destroy without close, and single IPC/protocol registration count', async t => {
  const clock = fakeTimers();
  let protocolRegistrations = 0;
  const fx = await windowedFixture({
    windowOptions: { setTimer: clock.setTimer, clearTimer: clock.clearTimer, transferTimeoutMs: 3000 },
  });
  t.after(() => fx.cleanup());
  const origHandle = fx.session.protocol.handle;
  fx.session.protocol.handle = (...args) => { protocolRegistrations++; return origHandle(...args); };

  // Count IPC registrations across multiple detach/reattach cycles: must remain exactly 1 per channel
  const expectedChannels = ['collapse', 'resize', 'pin', 'close', 'state', 'detach', 'reattach', 'focus', 'transfer-ready', 'retry'];
  for (const ch of expectedChannels) assert.equal(fx.ipcMain.listenerCount(`canvas:${ch}`), 1, `single listener for canvas:${ch}`);

  fx.manager.applyRender(identifiedRecord({ id: 'chess', instanceId: INSTANCE_A, title: 'Chess', revision: 1 }));
  fx.manager.applyRender(identifiedRecord({ id: 'notes', instanceId: INSTANCE_B, title: 'Notes', revision: 1 }));
  for (const id of ['chess', 'notes']) {
    const dp = fx.windows.detach(id);
    fx.completeDetach(id);
    await dp;
  }
  assert.equal(protocolRegistrations, 0, 'detaching windows never re-registers protocol');
  for (const ch of expectedChannels) assert.equal(fx.ipcMain.listenerCount(`canvas:${ch}`), 1);

  // 1. Replacing main host during an in-flight reattach rolls back IMMEDIATELY (before 3 s timeout)
  const reattachPromise = fx.windows.reattach('chess');
  const replacementWc = makeMockContents(888);
  const revokeReplacement = fx.manager.registerHost(replacementWc, { snapshot: () => ({}) }, { role: 'attached' });
  assert.deepEqual(await reattachPromise, { ok: false, status: 'rolled_back', reason: 'attached_host_removed' });
  assert.equal(clock.size, 0, 'rolled back immediately without waiting for 3 s timeout');

  // 2. Native close (Cmd-W) while main host is mid-recovery (URL not CANVAS_HOST_URL) returns directly instead of swallowing close
  replacementWc.setURL('about:blank');
  const chessShell = fx.windows.getShell('chess');
  chessShell.window.close();
  assert.equal(chessShell.window.destroyed, true, 'detached window closes immediately during main recovery');
  assert.equal(fx.manager.getPresentation('chess').placement, 'attached', 'canvas safely returned to attached placement');
  revokeReplacement();

  // 3. A detached window destroyed without emitting 'close' (closed directly) returns canvas instead of stranding it
  const notesShell = fx.windows.getShell('notes');
  notesShell.window.destroyed = true;
  notesShell.window.emit('closed');
  assert.equal(fx.manager.getPresentation('notes').placement, 'attached', 'orphaned window destruction returns canvas');
  assert.equal(fx.windows.getShell('notes'), null);
});

test('canvas-host crash fallback mounts no iframe and wires trusted Retry, Reattach, and Close controls', async () => {
  class SimpleEl {
    constructor(tag = 'div', id = '') {
      this.tag = tag; this.id = id; this.className = ''; this.hidden = false; this.disabled = false;
      this.inert = false; this.textContent = ''; this.title = ''; this.src = ''; this.style = {};
      this.attrs = new Map(); this.children = []; this.listeners = new Map();
    }
    setAttribute(k, v) { this.attrs.set(k, String(v)); }
    getAttribute(k) { return this.attrs.get(k) ?? null; }
    removeAttribute(k) { this.attrs.delete(k); }
    addEventListener(type, fn) { if (!this.listeners.has(type)) this.listeners.set(type, []); this.listeners.get(type).push(fn); }
    emit(type, ev = {}) { for (const fn of this.listeners.get(type) || []) fn(ev); }
    append(...nodes) { this.children.push(...nodes); }
    replaceChildren(...nodes) { this.children = [...nodes]; }
  }
  const byId = new Map([
    ['panel', new SimpleEl('section', 'panel')],
    ['collapsedRail', new SimpleEl('div', 'collapsedRail')],
    ['railCount', new SimpleEl('span', 'railCount')],
    ['reloadButton', new SimpleEl('button', 'reloadButton')],
    ['detachButton', new SimpleEl('button', 'detachButton')],
    ['reattachButton', new SimpleEl('button', 'reattachButton')],
    ['collapseButton', new SimpleEl('button', 'collapseButton')],
    ['expandButton', new SimpleEl('button', 'expandButton')],
    ['tabBar', new SimpleEl('nav', 'tabBar')],
    ['detachedList', new SimpleEl('div', 'detachedList')],
    ['crashFallback', new SimpleEl('div', 'crashFallback')],
    ['crashRetryButton', new SimpleEl('button', 'crashRetryButton')],
    ['crashReattachButton', new SimpleEl('button', 'crashReattachButton')],
    ['crashCloseButton', new SimpleEl('button', 'crashCloseButton')],
    ['stage', new SimpleEl('main', 'stage')],
    ['resizeHandle', new SimpleEl('div', 'resizeHandle')],
    ['fullScreenButton', new SimpleEl('button', 'fullScreenButton')],
    ['fullScreenIcon', new SimpleEl('path', 'fullScreenIcon')],
  ]);
  const calls = [];
  const hostJsPath = fileURLToPath(new URL('../src/canvas-host.js', import.meta.url));
  vm.runInNewContext(readFileSync(hostJsPath, 'utf8'), {
    document: { body: new SimpleEl('body'), getElementById: id => byId.get(id) || null, createElement: tag => new SimpleEl(tag) },
    window: {
      consoleCanvasHost: {
        onCanvasUpdate: () => () => {},
        getSnapshot: async () => ({
          type: 'snapshot', hostRole: 'detached', crashed: true,
          canvases: [{ id: 'chess', instanceId: INSTANCE_A, revision: 1, title: 'Chess', pinned: false, htmlRevision: 1, dataRevision: 0, data: null }],
          detached: [], activeId: 'chess', collapsed: false, panelWidth: 640, windowWidth: 640, fullScreen: false, dragging: false,
        }),
        setCollapsed() {}, togglePin() {}, setPanelWidth() {},
        retryCanvas: id => calls.push(['retry', id]),
        reattachCanvas: id => calls.push(['reattach', id]),
        closeCanvas: id => calls.push(['close', id]),
        reportState: s => calls.push(['state', s]),
      },
      innerWidth: 640, addEventListener() {},
    },
    setInterval: () => 0, clearInterval: () => {}, setTimeout: () => 0, clearTimeout: () => {},
  }, { filename: hostJsPath });
  await Promise.resolve();
  assert.equal(byId.get('crashFallback').hidden, false);
  assert.equal(byId.get('stage').hidden, true);
  assert.equal(byId.get('stage').children.length, 0, 'no iframe mounted during crash fallback');
  assert.equal(calls.some(([t]) => t === 'state'), false);
  byId.get('crashRetryButton').emit('click');
  byId.get('crashReattachButton').emit('click');
  byId.get('crashCloseButton').emit('click');
  assert.deepEqual(calls, [['retry', 'chess'], ['reattach', 'chess'], ['close', 'chess']]);
});

test('detached window edge cases cover display fallbacks, navigation ack/timeout, uncommitted close, pending geometry flush, and unavailable host', async t => {
  // Display helper edge cases: invalid workArea, multi-display overlap & nearest selection, primary fallback
  assert.deepEqual(clampDetachedBounds({ x: 10, y: 20, width: 200, height: 200 }, null), { x: 10, y: 20, width: 360, height: 360 });
  const twoDisplays = [
    { id: 1, workArea: { x: 0, y: 0, width: 1000, height: 800 } },
    { id: 2, workArea: { x: 1000, y: 0, width: 1000, height: 800 } },
  ];
  assert.equal(resolveTargetDisplay({ screen: { getAllDisplays: () => twoDisplays }, bounds: { x: 1100, y: 50, width: 500, height: 500 } }).id, 2);
  assert.equal(resolveTargetDisplay({ screen: { getAllDisplays: () => twoDisplays }, bounds: { x: 2500, y: 50, width: 500, height: 500 } }).id, 2);
  assert.equal(resolveTargetDisplay({ screen: { getAllDisplays: () => [], getPrimaryDisplay: () => twoDisplays[0] } }).id, 1);

  const clock = fakeTimers();
  const saved = [];
  const fx = await windowedFixture({
    windowOptions: {
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      geometrySaveDebounceMs: 400,
      onSaveGeometry: entry => saved.push(entry),
    },
  });
  t.after(() => fx.cleanup());
  const mainWc = fx.controller.getView().webContents;

  // Invalid/unknown IDs reject cleanly
  assert.deepEqual(await fx.windows.detach('BAD'), { ok: false, status: 'rejected', reason: 'invalid_id' });
  assert.deepEqual(await fx.windows.detach('missing'), { ok: false, status: 'rejected', reason: 'not_open' });
  assert.deepEqual(await fx.windows.reattach('BAD'), { ok: false, status: 'rejected', reason: 'invalid_id' });
  assert.deepEqual(await fx.windows.reattach('missing'), { ok: false, status: 'rejected', reason: 'not_open' });
  assert.equal(fx.windows.focus('missing'), false);

  fx.manager.applyRender(identifiedRecord({ id: 'deck', instanceId: INSTANCE_A, title: 'Deck', htmlRevision: 1, revision: 1, hasManifest: true, pageCount: 4 }));

  // Uncommitted close & uncommitted destroy both roll back
  let p = fx.windows.detach('deck');
  fx.windows.getShell('deck').window.close();
  assert.deepEqual(await p, { ok: false, status: 'rolled_back', reason: 'window_closed' });

  p = fx.windows.detach('deck');
  fx.windows.getShell('deck').window.emit('closed');
  assert.deepEqual(await p, { ok: false, status: 'rolled_back', reason: 'window_destroyed' });

  // Detach & commit -> getDetachedWindows, maximize/blur/hide/leave-full-screen, nav ack + timeout, IPC reattach
  p = fx.windows.detach('deck');
  const shell = fx.windows.getShell('deck');
  fx.completeDetach('deck', shell);
  await p;
  assert.deepEqual(fx.windows.getDetachedWindows(), [{ id: 'deck', title: 'Deck', focused: true }]);
  shell.window.emit('blur');
  shell.window.emit('hide');
  shell.window.emit('show');
  shell.window.maximize();
  shell.window.emit('leave-full-screen');

  // Detached navigation ack clears pendingNavigation; unacked navigation expires at timeout
  assert.deepEqual(fx.controller.applyNavigate({ id: 'deck', htmlRevision: 1, page: 2, navSeq: 1 }), { ok: true, placement: 'detached' });
  fx.sendFrom(shell.view.webContents, 'canvas:state', { id: 'deck', htmlRevision: 1, page: 2, navSeq: 1, autoNarrate: false });
  assert.deepEqual(fx.controller.applyNavigate({ id: 'deck', htmlRevision: 1, page: 3, navSeq: 2 }), { ok: true, placement: 'detached' });
  clock.advance(2500);

  // Snapshot with changed htmlRevision aborts an in-flight reattach; snapshot removing deck destroys shell & flushes pending geometry
  const rp = fx.windows.reattach('deck');
  fx.manager.applySnapshot([identifiedRecord({ id: 'deck', instanceId: INSTANCE_A, title: 'Deck v2', htmlRevision: 2, revision: 2, hasManifest: true, pageCount: 4 })]);
  assert.deepEqual(await rp, { ok: false, status: 'cancelled', reason: 'snapshot_invalidated' });
  fx.manager.applySnapshot([]);
  assert.equal(shell.window.destroyed, true);
  assert.ok(saved.length >= 1, 'pending geometry save flushed when shell closed');

  // Reattach when main host is not loaded rolls back with attached_host_not_ready; when gone rolls back with attached_host_unavailable
  fx.manager.applyRender(identifiedRecord({ id: 'board', instanceId: INSTANCE_B, title: 'Board', revision: 1 }));
  const dp2 = fx.windows.detach('board');
  const boardShell = fx.windows.getShell('board');
  fx.completeDetach('board', boardShell);
  await dp2;
  mainWc.setURL('about:blank');
  assert.deepEqual(await fx.windows.reattach('board'), { ok: false, status: 'rolled_back', reason: 'attached_host_not_ready' });
  mainWc.markDestroyed();
  assert.deepEqual(await fx.windows.reattach('board'), { ok: false, status: 'rolled_back', reason: 'attached_host_unavailable' });

  // Reattach via IPC from main host placeholder when main host is valid
  const fx2 = await windowedFixture();
  t.after(() => fx2.cleanup());
  fx2.manager.applyRender(identifiedRecord({ id: 'board', instanceId: INSTANCE_B, title: 'Board', revision: 1 }));
  const dp3 = fx2.windows.detach('board');
  fx2.completeDetach('board');
  await dp3;
  fx2.sendFrom(fx2.controller.getView().webContents, 'canvas:reattach', { id: 'board' });
  fx2.completeReattach('board');
  assert.equal(fx2.manager.getPresentation('board').placement, 'attached');
});

test('frame helper exposes frozen window.consoleCanvas.emit and validates typed events and parent-only action-status', () => {
  const listeners = new Map(), posted = [], dispatched = [];
  const parent = { postMessage: (msg, target) => posted.push({ msg: JSON.parse(JSON.stringify(msg)), target }) };
  class CustomEvent { constructor(type, opts) { this.type = type; this.detail = opts.detail; } }
  const sandboxWindow = {
    parent,
    addEventListener: (type, fn) => listeners.set(type, fn),
    dispatchEvent: ev => dispatched.push(ev),
  };
  vm.runInNewContext(CANVAS_FRAME_HELPER_SOURCE, {
    window: sandboxWindow,
    document: { querySelectorAll: () => [] },
    CustomEvent,
  });
  assert.equal(Object.isFrozen(sandboxWindow.consoleCanvas), true);
  assert.equal(sandboxWindow.consoleCanvas.emit({ v: 1, type: 'shell.exec' }), false);
  assert.equal(sandboxWindow.consoleCanvas.emit({
    v: 1, type: 'chess.move', eventId: INSTANCE_A, gameId: 'game-1', ply: 0, baseDataRevision: 1, from: 'e2', to: 'e2', promotion: null,
  }), false);
  assert.equal(posted.length, 0);

  const valid = {
    v: 1, type: 'chess.move', eventId: INSTANCE_A, gameId: 'game-1', ply: 0, baseDataRevision: 1, from: 'e2', to: 'e4', promotion: null,
  };
  assert.equal(sandboxWindow.consoleCanvas.emit(valid), true);
  assert.deepEqual(posted, [{ msg: { type: 'canvas:interaction', event: valid }, target: '*' }]);

  const onMessage = listeners.get('message');
  onMessage({ source: {}, data: { type: 'canvas:action-status', status: { canvasId: 'chess', status: 'delivered' } } });
  assert.equal(dispatched.length, 0, 'foreign action-status ignored');
  onMessage({ source: parent, data: { type: 'canvas:action-status', status: { canvasId: 'chess', status: 'delivered' } } });
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].type, 'canvas:action-status');
  assert.deepEqual(JSON.parse(JSON.stringify(dispatched[0].detail)), { canvasId: 'chess', status: 'delivered' });

  // Direct security helper checks
  assert.equal(validateCanvasInteractionsMeta({ enabled: true, allowedTypes: ['chess.move'], mode: 'single_pending' }).enabled, true);
  for (const badMeta of [null, [], { enabled: false, allowedTypes: ['chess.move'] }, { enabled: true, allowedTypes: [] },
    { enabled: true, allowedTypes: ['bad.op'] }, { enabled: true, allowedTypes: ['chess.move', 'chess.move'] },
    { enabled: true, allowedTypes: ['chess.move'], mode: 'multi' }]) {
    assert.equal(validateCanvasInteractionsMeta(badMeta), null);
  }
  assert.equal(validateCanvasInteractionEvent(valid).from, 'e2');
  for (const badEv of [null, [], { ...valid, v: 2 }, { ...valid, type: 'bad' }, { ...valid, eventId: 'bad' },
    { ...valid, gameId: 'bad space' }, { ...valid, ply: -1 }, { ...valid, baseDataRevision: -1 },
    { ...valid, from: 'z9' }, { ...valid, from: 'e2', to: 'e2' }, { ...valid, promotion: 'k' }, { ...valid, extra: 'no' }]) {
    assert.equal(validateCanvasInteractionEvent(badEv), null);
  }
  assert.equal(validateCanvasActionStatus({ canvasId: 'chess', status: 'queued', actionId: `ca_${INSTANCE_A}`, eventId: INSTANCE_A, reason: 'ok' }).status, 'queued');
  for (const badSt of [null, [], { canvasId: 'BAD', status: 'queued' }, { canvasId: 'chess', status: 'bogus' },
    { canvasId: 'chess', status: 'queued', actionId: 'bad' }, { canvasId: 'chess', status: 'queued', eventId: 'bad' },
    { canvasId: 'chess', status: 'queued', reason: 'a\nb' }, { canvasId: 'chess', status: 'queued', extra: 1 }]) {
    assert.equal(validateCanvasActionStatus(badSt), null);
  }
});

test('typed interaction IPC enforces sender/owner/capability/moving/rate bounds and relays action-status only to owner', async t => {
  const fx = await windowedFixture();
  t.after(() => fx.cleanup());
  const mainWc = fx.controller.getView().webContents;

  // Render one disabled canvas and one enabled chess canvas
  fx.manager.applyRender(identifiedRecord({ id: 'notes', instanceId: INSTANCE_A, title: 'Notes', revision: 1 }));
  fx.manager.applyRender(identifiedRecord({
    id: 'chess',
    instanceId: INSTANCE_B,
    title: 'Chess',
    revision: 2,
    htmlRevision: 1,
    dataRevision: 1,
    data: { gameId: 'game-7', ply: 0, turn: 'w', playerSide: 'w' },
    interactions: { enabled: true, allowedTypes: ['chess.move'], mode: 'single_pending' },
  }));

  const move = (overrides = {}) => ({
    v: 1, type: 'chess.move', eventId: INSTANCE_C, gameId: 'game-7', ply: 0, baseDataRevision: 1, from: 'e2', to: 'e4', promotion: null, ...overrides,
  });

  // Untrusted sender throws
  await assert.rejects(
    fx.ipcMain.invoke('canvas:interaction', { sender: { id: 999 }, senderFrame: null }, move()),
    /Untrusted/,
  );

  // Disabled sink reports spool_unavailable
  const unavail = await fx.ipcMain.invoke('canvas:interaction', { sender: mainWc, senderFrame: mainWc.mainFrame }, move());
  assert.deepEqual(unavail, { ok: false, status: 'unavailable', canvasId: 'chess', eventId: INSTANCE_C, reason: 'spool_unavailable' });

  // Wire submitter and verify main stamps instanceId, htmlRevision, nonce and enforces single in-flight
  const submitted = [];
  let resolveFirst;
  fx.manager.setActionSubmitter(({ canvasId, body }) => {
    submitted.push({ canvasId, body });
    return new Promise(resolve => { resolveFirst = resolve; });
  });
  const firstPromise = fx.ipcMain.invoke('canvas:interaction', { sender: mainWc, senderFrame: mainWc.mainFrame }, move());
  const concurrent = await fx.ipcMain.invoke('canvas:interaction', { sender: mainWc, senderFrame: mainWc.mainFrame }, move({ from: 'd2', to: 'd4' }));
  assert.equal(concurrent.ok, false);
  assert.equal(concurrent.reason, 'move_pending');
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].canvasId, 'chess');
  assert.equal(submitted[0].body.action, 'send_to_orch');
  assert.equal(submitted[0].body.htmlRevision, 1);
  assert.equal(submitted[0].body.payload.instanceId, INSTANCE_B);
  assert.match(submitted[0].body.nonce, /^[0-9a-f-]{36}$/);
  resolveFirst({ ok: true, status: 'queued', actionId: `ca_${INSTANCE_A}` });
  const firstReceipt = await firstPromise;
  assert.equal(firstReceipt.ok, true);
  assert.equal(firstReceipt.status, 'queued');

  // Switch active tab to disabled Notes -> interaction rejected with interactions_disabled
  fx.sendFrom(mainWc, 'canvas:state', { id: 'notes', htmlRevision: 1, page: null, navSeq: null, autoNarrate: false });
  const onNotes = await fx.ipcMain.invoke('canvas:interaction', { sender: mainWc, senderFrame: mainWc.mainFrame }, move());
  assert.equal(onNotes.ok, false);
  assert.equal(onNotes.reason, 'interactions_disabled');

  // Detach chess -> main host can no longer submit for chess; detached host can; action-status relays ONLY to detached owner
  const dp = fx.windows.detach('chess');
  const chessShell = fx.windows.getShell('chess');
  // While moving, detached host is not owner yet -> rejected
  const duringMove = await fx.ipcMain.invoke('canvas:interaction', { sender: chessShell.view.webContents, senderFrame: chessShell.view.webContents.mainFrame }, move());
  assert.equal(duringMove.ok, false);
  assert.equal(duringMove.reason, 'not_owner');
  fx.completeDetach('chess', chessShell);
  await dp;

  fx.manager.setActionSubmitter(async ({ canvasId }) => ({ ok: true, status: 'queued', actionId: `ca_${INSTANCE_B}`, canvasId }));
  const fromDetached = await fx.ipcMain.invoke('canvas:interaction', { sender: chessShell.view.webContents, senderFrame: chessShell.view.webContents.mainFrame }, move());
  assert.equal(fromDetached.ok, true);
  assert.equal(fromDetached.canvasId, 'chess');

  const mainSentBefore = mainWc.sent.length;
  fx.manager.applyActionStatus({ canvasId: 'chess', actionId: `ca_${INSTANCE_B}`, eventId: INSTANCE_C, status: 'delivered' });
  assert.equal(mainWc.sent.length, mainSentBefore, 'non-owner main host receives no action-status for detached chess');
  assert.deepEqual(chessShell.view.webContents.sent.at(-1)[1], {
    type: 'action-status', canvasId: 'chess', actionId: `ca_${INSTANCE_B}`, eventId: INSTANCE_C, status: 'delivered',
  });

  // Closed canvas action-status is dropped and never opens a presentation
  fx.manager.applyActionStatus({ canvasId: 'closed-one', actionId: `ca_${INSTANCE_A}`, status: 'queued' });
  assert.equal(fx.manager.getPresentation('closed-one'), null);

  // createCanvasClient parses SSE action-status and posts submitAction with exact Origin
  const clientCalls = [];
  const sseStatuses = [];
  let enqueue;
  const bodyStream = new ReadableStream({ start(c) { enqueue = txt => c.enqueue(new TextEncoder().encode(txt)); } });
  const client = createCanvasClient({
    origin: 'http://127.0.0.1:4799',
    fetchImpl: async (url, opts) => {
      clientCalls.push({ url, method: opts.method, origin: opts.headers?.Origin });
      if (url.endsWith('/action')) {
        return new Response(JSON.stringify({ ok: true, status: 'queued', actionId: `ca_${INSTANCE_A}`, canvasId: 'chess' }), { status: 200 });
      }
      return new Response(bodyStream, { status: 200 });
    },
    onActionStatus: status => sseStatuses.push(status),
  });
  t.after(() => client.stop());
  client.start();
  await new Promise(resolve => setImmediate(resolve));
  enqueue(`event: action-status\ndata: ${JSON.stringify({ actionId: `ca_${INSTANCE_A}`, canvasId: 'chess', status: 'delivered' })}\n\n`);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(sseStatuses, [{ actionId: `ca_${INSTANCE_A}`, canvasId: 'chess', status: 'delivered' }]);
  const postRes = await client.submitAction('chess', { action: 'send_to_orch', htmlRevision: 1, nonce: INSTANCE_A, payload: move() });
  assert.equal(postRes.ok, true);
  assert.equal(clientCalls.at(-1).url, 'http://127.0.0.1:4799/api/canvas/chess/action');
  assert.equal(clientCalls.at(-1).origin, 'http://127.0.0.1:4799');
});

test('canvas-host validates frame interactions, rejects foreign/disabled frames, rate-limits at 5/10s, and relays action-status', async () => {
  class SimpleEl {
    constructor(tag = 'div', id = '') {
      this.tag = tag; this.id = id; this.className = ''; this.hidden = false; this.disabled = false;
      this.inert = false; this.textContent = ''; this.title = ''; this.src = ''; this.style = {};
      this.attrs = new Map(); this.children = []; this.listeners = new Map();
      this.contentWindow = tag === 'iframe' ? { posted: [], postMessage(msg, target) { this.posted.push({ msg: JSON.parse(JSON.stringify(msg)), target }); } } : null;
    }
    setAttribute(k, v) { this.attrs.set(k, String(v)); }
    getAttribute(k) { return this.attrs.get(k) ?? null; }
    removeAttribute(k) { this.attrs.delete(k); }
    addEventListener(type, fn) { if (!this.listeners.has(type)) this.listeners.set(type, []); this.listeners.get(type).push(fn); }
    emit(type, ev = {}) { for (const fn of this.listeners.get(type) || []) fn(ev); }
    append(...nodes) { this.children.push(...nodes); }
    replaceChildren(...nodes) { this.children = [...nodes]; }
  }
  const byId = new Map([
    ['panel', new SimpleEl('section', 'panel')],
    ['collapsedRail', new SimpleEl('div', 'collapsedRail')],
    ['railCount', new SimpleEl('span', 'railCount')],
    ['reloadButton', new SimpleEl('button', 'reloadButton')],
    ['detachButton', new SimpleEl('button', 'detachButton')],
    ['reattachButton', new SimpleEl('button', 'reattachButton')],
    ['collapseButton', new SimpleEl('button', 'collapseButton')],
    ['expandButton', new SimpleEl('button', 'expandButton')],
    ['tabBar', new SimpleEl('nav', 'tabBar')],
    ['detachedList', new SimpleEl('div', 'detachedList')],
    ['crashFallback', new SimpleEl('div', 'crashFallback')],
    ['stage', new SimpleEl('main', 'stage')],
    ['resizeHandle', new SimpleEl('div', 'resizeHandle')],
    ['fullScreenButton', new SimpleEl('button', 'fullScreenButton')],
    ['fullScreenIcon', new SimpleEl('path', 'fullScreenIcon')],
  ]);
  const windowListeners = new Map();
  let updateCb;
  let fakeNow = 50_000;
  const submitted = [];
  const hostJsPath = fileURLToPath(new URL('../src/canvas-host.js', import.meta.url));
  vm.runInNewContext(readFileSync(hostJsPath, 'utf8'), {
    document: { body: new SimpleEl('body'), getElementById: id => byId.get(id) || null, createElement: tag => new SimpleEl(tag) },
    window: {
      consoleCanvasHost: {
        onCanvasUpdate: fn => { updateCb = fn; return () => {}; },
        getSnapshot: async () => ({
          type: 'snapshot', hostRole: 'attached',
          canvases: [{
            id: 'chess', instanceId: INSTANCE_A, revision: 2, title: 'Chess', pinned: false, htmlRevision: 1, dataRevision: 1, data: { ply: 0 },
            interactions: { enabled: true, allowedTypes: ['chess.move'], mode: 'single_pending' },
          }],
          detached: [], activeId: 'chess', collapsed: false, panelWidth: 531, windowWidth: 1100, fullScreen: false, dragging: false,
        }),
        setCollapsed() {}, togglePin() {}, closeCanvas() {}, setPanelWidth() {},
        submitInteraction: async ev => { submitted.push(ev); return { ok: true, status: 'queued', canvasId: 'chess', eventId: ev.eventId }; },
      },
      innerWidth: 531,
      addEventListener(type, fn) { if (!windowListeners.has(type)) windowListeners.set(type, []); windowListeners.get(type).push(fn); },
    },
    Date: { now: () => fakeNow },
    setInterval: () => 0, clearInterval: () => {}, setTimeout: () => 0, clearTimeout: () => {},
  }, { filename: hostJsPath });
  await Promise.resolve();
  const frame = byId.get('stage').children[0];
  frame.emit('load');
  const emitMsg = (source, data) => { for (const fn of windowListeners.get('message') || []) fn({ source, data }); };
  const validMove = {
    v: 1, type: 'chess.move', eventId: INSTANCE_B, gameId: 'g1', ply: 0, baseDataRevision: 1, from: 'e2', to: 'e4', promotion: null,
  };

  // Foreign sibling source and malformed events are rejected
  emitMsg({ sibling: true }, { type: 'canvas:interaction', event: validMove });
  for (const bad of [
    { type: 'canvas:interaction', event: null },
    { type: 'canvas:interaction', event: { ...validMove, v: 2 } },
    { type: 'canvas:interaction', event: { ...validMove, eventId: 'bad' } },
    { type: 'canvas:interaction', event: { ...validMove, gameId: 'bad space' } },
    { type: 'canvas:interaction', event: { ...validMove, ply: -1 } },
    { type: 'canvas:interaction', event: { ...validMove, baseDataRevision: -1 } },
    { type: 'canvas:interaction', event: { ...validMove, from: 'e2', to: 'e2' } },
    { type: 'canvas:interaction', event: { ...validMove, promotion: 'k' } },
    { type: 'canvas:interaction', event: validMove, extra: 1 },
  ]) emitMsg(frame.contentWindow, bad);
  assert.equal(submitted.length, 0);

  // Concurrent second interaction while first is in flight returns move_pending
  emitMsg(frame.contentWindow, { type: 'canvas:interaction', event: validMove });
  emitMsg(frame.contentWindow, { type: 'canvas:interaction', event: validMove });
  assert.equal(frame.contentWindow.posted.at(-1).msg.status.reason, 'move_pending');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(submitted.length, 1);

  // Remaining burst fills 5-burst rate limit and 6th returns rate_limited
  for (let i = 0; i < 4; i++) {
    emitMsg(frame.contentWindow, { type: 'canvas:interaction', event: validMove });
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(submitted.length, 4, 'concurrent in-flight rejected move_pending already consumed 1 token; 4 more fill 5-burst');
  emitMsg(frame.contentWindow, { type: 'canvas:interaction', event: validMove });
  assert.equal(frame.contentWindow.posted.at(-1).msg.status.reason, 'rate_limited');
  // Refill after 10s allows submitting again
  fakeNow += 10_000;
  emitMsg(frame.contentWindow, { type: 'canvas:interaction', event: validMove });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(submitted.length, 5);

  // action-status update from main relays to mounted frame when instanceId matches and drops foreign instanceId
  updateCb({ type: 'action-status', canvasId: 'chess', instanceId: INSTANCE_B, actionId: `ca_${INSTANCE_A}`, status: 'delivered' });
  assert.notEqual(frame.contentWindow.posted.at(-1).msg.status?.actionId, `ca_${INSTANCE_A}`, 'foreign instanceId status is dropped');
  updateCb({ type: 'action-status', canvasId: 'chess', instanceId: INSTANCE_A, actionId: `ca_${INSTANCE_A}`, status: 'delivered' });
  assert.deepEqual(frame.contentWindow.posted.at(-1).msg, {
    type: 'canvas:action-status', status: { canvasId: 'chess', instanceId: INSTANCE_A, actionId: `ca_${INSTANCE_A}`, status: 'delivered' },
  });
});

test('PR 5 desktop interaction checks mounted htmlRevision, propagates uncertain network drops, and replays snapshot actionStatuses', async t => {
  const fx = await windowedFixture();
  t.after(() => fx.cleanup());
  const mainWc = fx.controller.getView().webContents;
  fx.manager.applyRender(identifiedRecord({
    id: 'chess', instanceId: INSTANCE_A, revision: 3, htmlRevision: 2, dataRevision: 1,
    title: 'Chess', html: '<p>Chess</p>', pinned: false, data: { gameId: 'g1', ply: 0 },
    interactions: { enabled: true, allowedTypes: ['chess.move'], mode: 'single_pending' },
  }));
  fx.manager.setActionSubmitter(async () => ({ ok: true, status: 'queued', actionId: `ca_${INSTANCE_A}`, canvasId: 'chess' }));
  const move = {
    v: 1, type: 'chess.move', eventId: INSTANCE_B, gameId: 'g1', ply: 0, baseDataRevision: 1, from: 'e2', to: 'e4', promotion: null,
  };
  // Stale mounted htmlRevision is rejected before hitting submitter
  const staleRev = await fx.ipcMain.invoke('canvas:interaction', { sender: mainWc, senderFrame: mainWc.mainFrame }, move, { htmlRevision: 1, instanceId: INSTANCE_A });
  assert.equal(staleRev.ok, false);
  assert.equal(staleRev.reason, 'stale_revision');
  // Stale mounted instanceId is rejected
  const staleInst = await fx.ipcMain.invoke('canvas:interaction', { sender: mainWc, senderFrame: mainWc.mainFrame }, move, { htmlRevision: 2, instanceId: INSTANCE_C });
  assert.equal(staleInst.ok, false);
  assert.equal(staleInst.reason, 'stale_instance');
  // Matching meta succeeds and caches pendingActionStatus for transfer continuity
  const okRes = await fx.ipcMain.invoke('canvas:interaction', { sender: mainWc, senderFrame: mainWc.mainFrame }, move, { htmlRevision: 2, instanceId: INSTANCE_A });
  assert.equal(okRes.ok, true);
  assert.equal(fx.manager.getActionStatus('chess')?.status, 'queued');
  // Invalid meta shape rejected before hitting submitter
  const badMeta = await fx.ipcMain.invoke('canvas:interaction', { sender: mainWc, senderFrame: mainWc.mainFrame }, move, { htmlRevision: 0, extra: 1 });
  assert.equal(badMeta.ok, false);
  assert.equal(badMeta.reason, 'invalid_interaction');
  // Submitter throw caches uncertain status and returns uncertain receipt
  fx.manager.setActionSubmitter(async () => { throw new Error('boom'); });
  const thrown = await fx.ipcMain.invoke('canvas:interaction', { sender: mainWc, senderFrame: mainWc.mainFrame }, move, { htmlRevision: 2, instanceId: INSTANCE_A });
  assert.equal(thrown.ok, false);
  assert.equal(thrown.status, 'uncertain');
  assert.equal(fx.manager.getActionStatus('chess')?.status, 'uncertain');
  // Terminal resolved action-status clears cached pendingActionStatus
  fx.manager.applyActionStatus({ canvasId: 'chess', instanceId: INSTANCE_A, eventId: INSTANCE_B, status: 'applied' });
  assert.equal(fx.manager.getActionStatus('chess'), null);
  // NB2: applySnapshot with authoritative empty actionStatuses clears stale cached 'queued' after missed SSE
  fx.manager.applyActionStatus({ canvasId: 'chess', instanceId: INSTANCE_A, actionId: `ca_${INSTANCE_A}`, eventId: INSTANCE_B, status: 'queued' });
  assert.equal(fx.manager.getActionStatus('chess')?.status, 'queued');
  fx.manager.applySnapshot([identifiedRecord({
    id: 'chess', instanceId: INSTANCE_A, revision: 4, htmlRevision: 2, dataRevision: 2,
    title: 'Chess', html: '<p>Chess</p>', pinned: false, data: { gameId: 'g1', ply: 2, lastEventId: INSTANCE_B },
    interactions: { enabled: true, allowedTypes: ['chess.move'], mode: 'single_pending' },
  })], []);
  assert.equal(fx.manager.getActionStatus('chess'), null, 'snapshot without pending status clears stale queued cache');
  // Correlated set-data also clears cached pendingActionStatus
  fx.manager.applyActionStatus({ canvasId: 'chess', instanceId: INSTANCE_A, actionId: `ca_${INSTANCE_A}`, eventId: INSTANCE_B, status: 'queued' });
  fx.manager.applySetData({ id: 'chess', instanceId: INSTANCE_A, dataRevision: 3, revision: 5, data: { gameId: 'g1', ply: 3, lastEventId: INSTANCE_B } });
  assert.equal(fx.manager.getActionStatus('chess'), null, 'correlated set-data clears cached actionStatus');
  // Preload submitInteraction sanitizes meta and maps invoke rejection to uncertain
  let preloadMeta = null;
  let bridge = null;
  const preloadPath = fileURLToPath(new URL('../src/preload-canvas.cjs', import.meta.url));
  vm.runInNewContext(readFileSync(preloadPath, 'utf8'), {
    require() {
      return {
        contextBridge: { exposeInMainWorld(_key, value) { bridge = value; } },
        ipcRenderer: {
          on() {},
          removeListener() {},
          send() {},
          async invoke(_ch, ev, meta) {
            preloadMeta = meta;
            if (ev.from === 'd2') throw new Error('ipc_down');
            return { ok: true, status: 'uncertain', canvasId: 'chess', instanceId: INSTANCE_A, eventId: ev.eventId, reason: 'sink_timeout' };
          },
        },
      };
    },
  }, { filename: preloadPath });
  const rOk = await bridge.submitInteraction(move, { htmlRevision: 2, instanceId: INSTANCE_A });
  assert.equal(rOk.status, 'uncertain');
  assert.deepEqual(JSON.parse(JSON.stringify(preloadMeta)), { htmlRevision: 2, instanceId: INSTANCE_A });
  await bridge.submitInteraction(move, { htmlRevision: -1, bad: true });
  assert.equal(preloadMeta, null);
  await bridge.submitInteraction(move, { htmlRevision: 0 });
  assert.equal(preloadMeta, null);
  await bridge.submitInteraction(move, { instanceId: 'bad-uuid' });
  assert.equal(preloadMeta, null);
  const rFail = await bridge.submitInteraction({ ...move, from: 'd2', to: 'd4' }, null);
  assert.equal(rFail.status, 'uncertain');
  assert.equal(rFail.reason, 'interaction_failed');

  // createCanvasClient returns uncertain on network drop and replays snapshot actionStatuses
  const replayed = [];
  let enqueue;
  const stream = new ReadableStream({ start(c) { enqueue = txt => c.enqueue(new TextEncoder().encode(txt)); } });
  const client = createCanvasClient({
    origin: 'http://127.0.0.1:4799',
    fetchImpl: async url => {
      if (url.endsWith('/action')) throw new Error('ECONNRESET');
      return new Response(stream, { status: 200 });
    },
    onActionStatus: st => replayed.push(st),
    onSnapshot: () => {},
  });
  const dropped = await client.submitAction('chess', { action: 'send_to_orch', htmlRevision: 2, nonce: INSTANCE_B, payload: move });
  assert.equal(dropped.ok, false);
  assert.equal(dropped.status, 'uncertain');
  assert.equal(dropped.reason, 'network_error');

  client.start();
  await new Promise(resolve => setImmediate(resolve));
  enqueue(`event: snapshot\ndata: ${JSON.stringify({
    viewId: '1'.repeat(32),
    canvases: [],
    actionStatuses: [{ canvasId: 'chess', instanceId: INSTANCE_A, actionId: `ca_${INSTANCE_A}`, eventId: INSTANCE_B, status: 'uncertain', reason: 'restart_inflight' }],
  })}\n\n`);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(replayed.length, 1);
  assert.equal(replayed[0].status, 'uncertain');
  client.stop();
});

test('canvas controller, detached windows, and SSE client report canvas telemetry client events', async () => {
  const events = [];
  let fakeNow = 1000;
  const timers = [];
  const { win, controller } = await layoutFixture({
    onClientEvent: errorClass => events.push(errorClass),
    now: () => fakeNow,
    setTimer: (fn, ms) => { const entry = { fn, ms }; timers.push(entry); return entry; },
    clearTimer: () => {},
  });
  controller.applyRender({
    id: 'telemetry-tab',
    title: 'Telemetry',
    html: '<p>ok</p>',
    data: null,
    pinned: false,
    htmlRevision: 1,
    dataRevision: 0,
  });
  const currentView = () => win.contentView.children.at(-1);
  // Clean exit does not emit canvas_renderer_gone; 3 real crashes within 30 s emit canvas_renderer_gone + canvas_crash_loop.
  currentView().webContents.emit('render-process-gone', {}, { reason: 'clean-exit' });
  while (timers.length) timers.shift().fn();
  assert.deepEqual(events, []);
  for (let i = 0; i < 4; i++) {
    fakeNow += 1000;
    currentView().webContents.emit('render-process-gone', {}, { reason: 'crashed' });
    while (timers.length) timers.shift().fn();
  }
  assert.equal(events.filter(e => e === 'canvas_renderer_gone').length, 4);
  assert.equal(events.filter(e => e === 'canvas_crash_loop').length, 1);

  // Subframe load failure emits canvas_subframe_recovery.
  currentView().webContents.emit('did-fail-load', {}, -100, 'err', 'app://canvas-frame/telemetry-tab', false);
  assert.ok(events.includes('canvas_subframe_recovery'));
  controller.destroy();

  // Canvas SSE client reports errors via onError -> canvas_sse_error.
  const sseErrors = [];
  const sseClient = createCanvasClient({
    origin: 'http://127.0.0.1:4799',
    fetchImpl: async () => { throw new Error('sse down'); },
    onError: () => sseErrors.push('canvas_sse_error'),
    setTimer: () => 0,
    clearTimer: () => {},
  });
  sseClient.start();
  await new Promise(resolve => setImmediate(resolve));
  sseClient.stop();
  assert.deepEqual(sseErrors, ['canvas_sse_error']);
});
