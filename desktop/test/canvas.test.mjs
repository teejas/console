import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { test } from 'node:test';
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
  wrapCanvasFrameHtml,
} from '../src/canvas-security.mjs';
import {
  COLLAPSED_WIDTH,
  computeCanvasBounds,
  computePanelLayout,
  createCanvasClient,
  createCanvasProtocolHandler,
  createCanvasViewController,
  loadCanvasHostAssets,
} from '../src/canvas-view.mjs';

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
  const mainFrame = { origin: CANVAS_HOST_ORIGIN, url: CANVAS_HOST_URL };
  const contents = Object.assign(new EventEmitter(), {
    id,
    mainFrame,
    getURL: () => currentUrl,
    setURL: url => { currentUrl = url; },
    isDestroyed: () => destroyed,
    markDestroyed: () => { destroyed = true; },
    setWindowOpenHandler(fn) { this.open = fn; },
    setWebRTCIPHandlingPolicy(policy) { webrtcPolicy = policy; },
    getWebrtcPolicy: () => webrtcPolicy,
    send: (...args) => sent.push(args),
    sent,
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
}

function makeMockWindow(width = 1100, height = 800) {
  const voiceView = new FakeView();
  const voiceContents = makeMockContents(10);
  voiceContents.setURL('https://voice.example/');
  const win = Object.assign(new EventEmitter(), {
    webContents: voiceContents,
    voiceView,
    contentView: voiceView,
    setContentView(next) { this.contentView = next; },
    isDestroyed: () => false,
    getContentBounds: () => ({ x: 0, y: 0, width, height }),
    setSize(w, h) { width = w; height = h; this.emit('resize'); },
  });
  return win;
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
  assert.match(hostHtml, /Generated view \(untrusted\)/);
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
  const ipc = Object.assign(new EventEmitter(), {
    send: (...args) => sent.push(args),
    invoke: async channel => {
      assert.equal(channel, 'canvas:snapshot');
      return {
        type: 'snapshot',
        canvases: [{ id: 'todos', title: 'Todos', pinned: true, htmlRevision: 1, dataRevision: 2, data: { n: 1 }, html: '<should-be-dropped>' }],
        activeId: 'todos',
        collapsed: false,
      };
    },
  });
  vm.runInNewContext(readFileSync(new URL('../src/preload-canvas.cjs', import.meta.url), 'utf8'), {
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
  });

  assert.equal(Object.isFrozen(bridge), true);
  assert.deepEqual(Object.keys(bridge).sort(), ['closeCanvas', 'getSnapshot', 'onCanvasUpdate', 'setCollapsed', 'togglePin']);
  assert.equal('sendAction' in bridge, false, 'M3a preload must not expose M3b actions');

  const snap = await bridge.getSnapshot();
  assert.equal(snap.canvases.length, 1);
  assert.equal(snap.canvases[0].id, 'todos');
  assert.equal('html' in snap.canvases[0], false, 'raw HTML must not cross IPC');

  const received = [];
  const stop = bridge.onCanvasUpdate((...args) => received.push(args));
  ipc.emit('canvas:update', { sender: 'secret-ipc-event' }, { type: 'set-data', id: 'todos', data: { count: 5 }, dataRevision: 3 });
  ipc.emit('canvas:update', { sender: 'secret' }, { type: 'patch', id: 'todos', selector: 'body', html: '<x>' });
  ipc.emit('canvas:update', { sender: 'secret' }, { type: 'set-data', id: 'BAD ID', data: {}, dataRevision: 4 });
  assert.equal(received.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(received[0])), [{ type: 'set-data', id: 'todos', data: { count: 5 }, dataRevision: 3 }]);
  stop();
  assert.equal(ipc.listenerCount('canvas:update'), 0);

  bridge.setCollapsed(true);
  bridge.setCollapsed('yes');
  bridge.togglePin('todos');
  bridge.togglePin('../bad');
  bridge.closeCanvas('todos');
  bridge.closeCanvas('');
  assert.deepEqual(JSON.parse(JSON.stringify(sent)), [
    ['canvas:collapse', { collapsed: true }],
    ['canvas:pin', { id: 'todos' }],
    ['canvas:close', { id: 'todos' }],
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
    ViewClass: FakeView,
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

  // Render a canvas -> voice view shrinks side-by-side so voice controls stay reachable
  controller.applyRender({ id: 'todos', title: 'Top 5 Todos', html: '<p data-bind="n"></p>', data: { n: 5 }, pinned: true, htmlRevision: 1, dataRevision: 1 });
  assert.equal(firstView.visible, true);
  assert.ok(firstView.bounds.width >= 280);
  assert.equal(win.voiceView.bounds.x, 0);
  assert.equal(win.voiceView.bounds.width, firstView.bounds.x);
  assert.equal(win.voiceView.bounds.width + firstView.bounds.width, 1100);

  // Crashed OOPIF iframe process triggers immediate recover-frame without waiting for next render
  firstView.webContents.mainFrame.frames = [{ url: 'app://canvas-frame/todos?rev=1', osProcessId: 9999, isDestroyed: () => false }];
  assert.equal(controller.checkSubframeHealth(), true);
  assert.deepEqual(firstView.webContents.sent.at(-1), ['canvas:update', { type: 'recover-frame', id: 'todos' }]);

  // Crash canvas host renderer
  const voiceUrlBefore = win.webContents.getURL();
  firstView.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
  assert.equal(win.contentView.children.includes(firstView), false, 'crashed view is detached');
  assert.equal(win.contentView.children.includes(win.voiceView), true, 'voice view stays attached');
  assert.equal(win.webContents.isDestroyed(), false, 'Voice webContents stays alive');
  assert.equal(win.webContents.getURL(), voiceUrlBefore, 'Voice view is untouched');
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, 0, 'first crash recovers immediately');

  // Execute recovery timer
  timers[0].fn();
  assert.equal(createdViews.length, 2);
  const secondView = createdViews[1];
  assert.equal(win.contentView.children.includes(secondView), true);
  assert.equal(secondView.visible, true);

  // Old crashed view IPC is rejected; new view IPC succeeds and restores snapshot
  assert.throws(() => ipcMain.invoke('canvas:snapshot', { sender: firstView.webContents, senderFrame: firstView.webContents.mainFrame }), /Untrusted/);
  const restored = ipcMain.invoke('canvas:snapshot', { sender: secondView.webContents, senderFrame: secondView.webContents.mainFrame });
  assert.equal(restored.canvases.length, 1);
  assert.equal(restored.canvases[0].id, 'todos');
  assert.equal(restored.canvases[0].pinned, true);

  // Collapse, pin, and close via trusted IPC -> voice view expands back cleanly
  ipcMain.emit('canvas:collapse', { sender: secondView.webContents, senderFrame: secondView.webContents.mainFrame }, { collapsed: true });
  assert.equal(secondView.bounds.width, COLLAPSED_WIDTH);
  assert.equal(win.voiceView.bounds.width, 1100 - COLLAPSED_WIDTH);
  ipcMain.emit('canvas:close', { sender: secondView.webContents, senderFrame: secondView.webContents.mainFrame }, { id: 'todos' });
  assert.equal(secondView.visible, false, 'closing last canvas hides panel to 0px');
  assert.equal(secondView.bounds.width, 0);
  assert.deepEqual(win.voiceView.bounds, { x: 0, y: 0, width: 1100, height: 800 }, 'voice view restores full width');
  assert.ok(logs.some(line => line.includes('crashed')));

  // Non-overlapping layout invariant
  const layout = computePanelLayout({ width: 1100, height: 800, openCount: 1, collapsed: false });
  assert.equal(layout.voiceBounds.x, 0);
  assert.equal(layout.canvasBounds.x, layout.voiceBounds.width);
  assert.equal(layout.voiceBounds.width + layout.canvasBounds.width, 1100);

  controller.destroy();
});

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
  ]);
  const windowListeners = new Map();
  let updateCb;
  const intervals = new Map();
  let nextIntervalId = 0;

  const initialSnapshot = {
    type: 'snapshot',
    canvases: [
      { id: 'alpha', title: 'Alpha', pinned: false, htmlRevision: 1, dataRevision: 0, data: null },
      { id: 'beta', title: 'Beta', pinned: false, htmlRevision: 1, dataRevision: 1, data: { x: 1 } },
    ],
    activeId: 'alpha',
    collapsed: false,
  };

  vm.runInNewContext(readFileSync(new URL('../src/canvas-host.js', import.meta.url), 'utf8'), {
    document: {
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
      },
      addEventListener(type, fn) {
        if (!windowListeners.has(type)) windowListeners.set(type, []);
        windowListeners.get(type).push(fn);
      },
    },
    setInterval: (fn, ms) => { const id = ++nextIntervalId; intervals.set(id, { fn, ms }); return id; },
    clearInterval: id => { intervals.delete(id); },
  });

  await Promise.resolve();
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
      res.write(`event: render\ndata: ${JSON.stringify({ canvas: { id: 'todos', title: 'Todos', html: '<b data-bind="n"></b>', data: null, pinned: true, htmlRevision: 1, dataRevision: 0 }, evicted: null })}\n\n`);
      res.write(`event: set-data\ndata: ${JSON.stringify({ id: 'todos', data: { n: 3 }, dataRevision: 1 })}\n\n`);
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
    ['close', 'init'],
  ]);

  // Bounds sanity check
  assert.deepEqual(computeCanvasBounds({ width: 1100, height: 800, openCount: 0, collapsed: false }),
    { visible: false, bounds: { x: 1100, y: 0, width: 0, height: 800 } });
  assert.deepEqual(computeCanvasBounds({ width: 1100, height: 800, openCount: 2, collapsed: true }),
    { visible: true, bounds: { x: 1100 - COLLAPSED_WIDTH, y: 0, width: COLLAPSED_WIDTH, height: 800 } });
});
