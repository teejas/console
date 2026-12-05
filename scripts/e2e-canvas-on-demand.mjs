#!/usr/bin/env node
// Isolated end-to-end CDP smoke test verifying canvases open only on demand:
// starts a second voice server in a temporary 0700 VOICE_STATE_DIR (never touching
// port 4791 or ~/.config/console-voice), pre-renders 2 canvases, verifies both the
// dashboard and desktop canvas-host open 0 tabs on load in headless Chrome via CDP,
// then verifies live renders and explicit re-renders open on demand and fresh loads
// stay empty.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { CANVAS_HOST_ORIGIN, CANVAS_HOST_URL } from '../desktop/src/canvas-security.mjs';
import { createCanvasClient, createCanvasViewController, loadCanvasHostAssets } from '../desktop/src/canvas-view.mjs';

const execFileAsync = promisify(execFile);
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const DEFAULT_CHROME_CANDIDATES = [
  process.env.CHROME_BIN,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
].filter(Boolean);

function parseArgs(argv) {
  let port = Number(process.env.CANVAS_E2E_PORT || 4799);
  let chrome = DEFAULT_CHROME_CANDIDATES.find(candidate => existsSync(candidate)) || null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--port' && argv[i + 1]) {
      port = Number(argv[++i]);
    } else if (argv[i] === '--chrome' && argv[i + 1]) {
      chrome = argv[++i];
    } else if (argv[i] === '-h' || argv[i] === '--help') {
      console.log('Usage: node scripts/e2e-canvas-on-demand.mjs [--port 4799] [--chrome /path/to/chrome]');
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${argv[i]}`);
    }
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535 || port === 4791) {
    throw new Error('Port must be a valid port other than 4791');
  }
  if (!chrome || !existsSync(chrome)) {
    throw new Error('Chrome binary not found; pass --chrome or set CHROME_BIN');
  }
  return { port, chrome };
}

async function waitFor(fn, { timeoutMs = 10_000, intervalMs = 50, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < deadline) {
    try {
      const val = await fn();
      if (val) return val;
    } catch (err) {
      lastErr = err;
    }
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label}${lastErr ? `: ${lastErr.message}` : ''}`);
}

async function connectCdp(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  let nextId = 1;
  const pending = new Map();
  ws.addEventListener('message', event => {
    const msg = JSON.parse(String(event.data));
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message));
      else resolve(msg.result);
    }
  });
  return {
    send(method, params = {}) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params }));
      });
    },
    async evalJs(expression) {
      const res = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (res.exceptionDetails) throw new Error(res.exceptionDetails.text);
      return res.result.value;
    },
    close() { try { ws.close(); } catch {} },
  };
}

function makeHarnessController(onUpdate) {
  const ipcMain = Object.assign(new EventEmitter(), {
    handlers: new Map(),
    handle(ch, fn) { this.handlers.set(ch, fn); },
    removeHandler(ch) { this.handlers.delete(ch); },
  });
  const canvasSession = {
    setPermissionCheckHandler() {},
    setPermissionRequestHandler() {},
    setDisplayMediaRequestHandler() {},
    on() {},
    webRequest: { onBeforeRequest() {} },
    setWebRTCIPHandlingPolicy() {},
    setProxy: async () => {},
    protocol: { handle() {} },
  };
  let canvasView = null;
  class FakeView {
    bounds = { x: 0, y: 0, width: 0, height: 0 };
    visible = false;
    webContents = Object.assign(new EventEmitter(), {
      id: 42,
      mainFrame: { origin: CANVAS_HOST_ORIGIN, url: CANVAS_HOST_URL },
      isDestroyed: () => false,
      getURL: () => CANVAS_HOST_URL,
      setWindowOpenHandler() {},
      setWebRTCIPHandlingPolicy() {},
      loadURL: async () => {},
      send: (_ch, payload) => { onUpdate(payload); },
      close() {},
    });
    setBounds(b) { this.bounds = b; }
    setVisible(v) { this.visible = v; }
    setBackgroundColor() {}
  }
  const voiceView = {
    bounds: { x: 0, y: 0, width: 1100, height: 800 },
    setBounds(b) { this.bounds = b; },
    webContents: Object.assign(new EventEmitter(), {
      isDestroyed: () => false,
      insertCSS: async () => 'k',
      removeInsertedCSS: async () => {},
    }),
  };
  const parentWindow = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    getContentBounds: () => ({ width: 1100, height: 800 }),
    getBounds: () => ({ x: 0, y: 0, width: 1100, height: 800 }),
    isMaximized: () => false,
    isFullScreen: () => false,
    isSimpleFullScreen: () => false,
    contentView: { addChildView(v) { canvasView = v; }, removeChildView() {} },
  });
  const screen = Object.assign(new EventEmitter(), {
    getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }),
  });
  const controller = createCanvasViewController({
    parentWindow,
    canvasSession,
    WebContentsViewClass: FakeView,
    voiceView,
    screen,
    preloadPath: '/fake/preload-canvas.cjs',
    ipcMain,
    subframePollMs: 0,
  });
  return { controller, ipcMain, getView: () => canvasView };
}

async function main() {
  const { port: voicePort, chrome } = parseArgs(process.argv.slice(2));
  const voiceOrigin = `http://127.0.0.1:${voicePort}`;

  const tempDir = mkdtempSync(path.join(realpathSync(tmpdir()), 'canvas-on-demand-e2e-'));
  chmodSync(tempDir, 0o700);
  const stateDir = path.join(tempDir, 'state');
  mkdirSync(stateDir, { mode: 0o700 });
  const chromeDir = path.join(tempDir, 'chrome');
  const keyFile = path.join(tempDir, 'fake-key');
  writeFileSync(keyFile, 'obviously-fake-e2e-test-key\n', { mode: 0o600 });

  const voiceEnv = {
    ...process.env,
    PORT: String(voicePort),
    VOICE_MODE: 'client',
    VOICE_STATE_DIR: stateDir,
    VOICE_SETTINGS_PATH: path.join(tempDir, 'settings.json'),
    OPENAI_KEY_FILE: keyFile,
    VOICE_TAILNET_TLS: '0',
  };

  async function renderViaCli(id, title, html, extraArgs = []) {
    const file = path.join(tempDir, `${id}.html`);
    writeFileSync(file, html, 'utf8');
    const { stdout } = await execFileAsync(
      process.execPath,
      [path.join(REPO, 'voice/bin/canvas.mjs'), 'render', id, file, '--title', title, ...extraArgs],
      { env: voiceEnv },
    );
    return JSON.parse(stdout);
  }

  let voiceProc = null;
  let chromeProc = null;
  let harnessServer = null;
  let activeClient = null;
  let activeController = null;
  let cdp = null;

  try {
    voiceProc = spawn(process.execPath, [path.join(REPO, 'voice/src/server.mjs')], {
      env: voiceEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let voiceErr = '';
    voiceProc.stderr.on('data', chunk => { voiceErr += String(chunk); });
    await waitFor(async () => {
      if (!existsSync(path.join(stateDir, 'canvas-token'))) return false;
      const res = await fetch(`${voiceOrigin}/api/health`);
      return res.ok && (await res.json()).ok === true;
    }, { label: `voice server on ${voicePort}${voiceErr ? ` (${voiceErr.trim()})` : ''}` });

    await renderViaCli('pre-one', 'Pre One', '<html><body><h1>Pre One</h1></body></html>', ['--pin']);
    await renderViaCli('pre-two', 'Pre Two', '<html><body><h1>Pre Two</h1></body></html>');
    const stored = await (await fetch(`${voiceOrigin}/api/canvas`)).json();
    assert.deepEqual(stored.canvases.map(c => c.id).sort(), ['pre-one', 'pre-two']);
    console.log(`STEP 1 OK: 2 pre-existing canvases stored on PORT ${voicePort}:`, stored.canvases.map(c => c.id));

    chromeProc = spawn(chrome, [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--remote-debugging-port=0',
      `--user-data-dir=${chromeDir}`,
      'about:blank',
    ], { stdio: ['ignore', 'pipe', 'pipe'] });

    let cdpPort = null;
    chromeProc.stderr.on('data', chunk => {
      const m = String(chunk).match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//);
      if (m) cdpPort = Number(m[1]);
    });
    await waitFor(() => cdpPort !== null, { label: 'Chrome CDP port' });
    const targets = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
    const pageTarget = targets.find(target => target.type === 'page');
    cdp = await connectCdp(pageTarget.webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');

    await cdp.send('Page.navigate', { url: `${voiceOrigin}/` });
    await waitFor(() => cdp.evalJs('document.readyState === "complete" && document.title.length > 0'), { label: 'dashboard load' });
    const dashState = await cdp.evalJs(`({
      title: document.title,
      canvasTabs: document.querySelectorAll('#tabBar .tab, .canvas-frame').length,
    })`);
    assert.equal(dashState.canvasTabs, 0);
    console.log(`STEP 2 OK: Dashboard loaded on ${voicePort} in headless Chrome via CDP with 0 canvas tabs:`, dashState.title);

    const hostAssets = await loadCanvasHostAssets(new URL('../desktop/src/canvas-view.mjs', import.meta.url));
    const hostHtmlRaw = hostAssets.get(CANVAS_HOST_URL).body;
    const hostCss = hostAssets.get(`${CANVAS_HOST_URL}canvas-host.css`).body;
    const hostJs = hostAssets.get(`${CANVAS_HOST_URL}canvas-host.js`).body;

    const sseStreams = new Set();
    const broadcastUpdate = payload => {
      for (const res of [...sseStreams]) {
        try { res.write(`data: ${JSON.stringify(payload)}\n\n`); } catch { sseStreams.delete(res); }
      }
    };

    let snapshotReceivedCount = 0;
    async function mountFreshDesktopSession() {
      activeClient?.stop();
      activeController?.destroy();
      snapshotReceivedCount = 0;
      const harness = makeHarnessController(broadcastUpdate);
      activeController = harness.controller;
      await activeController.init();
      activeClient = createCanvasClient({
        origin: voiceOrigin,
        onSnapshot: list => { snapshotReceivedCount++; activeController.applySnapshot(list); },
        onRender: (canvas, evicted) => activeController.applyRender(canvas, evicted),
        onSetData: payload => activeController.applySetData(payload),
        onClose: id => activeController.applyClose(id),
        onMissing: () => activeController.applyMissing(),
      });
      activeClient.start();
      await waitFor(() => snapshotReceivedCount >= 2, { label: 'initial GET /api/canvas + SSE snapshot' });
    }

    const bridgeScript = `<script>
      window.consoleCanvasHost = Object.freeze({
        getSnapshot: () => fetch('/bridge/snapshot').then(r => r.json()),
        onCanvasUpdate(cb) {
          const es = new EventSource('/bridge/updates');
          es.onmessage = ev => cb(JSON.parse(ev.data));
          return () => es.close();
        },
        setCollapsed: () => {},
        setPanelWidth: () => {},
        togglePin: () => {},
        closeCanvas: () => {},
        reportState: () => {},
      });
    </script>`;
    const harnessHtml = hostHtmlRaw.replace(
      '<script src="canvas-host.js" defer></script>',
      `${bridgeScript}\n  <script src="canvas-host.js" defer></script>`,
    );
    assert.ok(harnessHtml.includes('window.consoleCanvasHost'), 'bridge injection must match script tag');

    harnessServer = http.createServer((req, res) => {
      const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
      if (pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(harnessHtml);
      } else if (pathname === '/canvas-host.css') {
        res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' });
        res.end(hostCss);
      } else if (pathname === '/canvas-host.js') {
        res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
        res.end(hostJs);
      } else if (pathname === '/bridge/snapshot') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(activeController.getSnapshot()));
      } else if (pathname === '/bridge/updates') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store' });
        res.flushHeaders();
        sseStreams.add(res);
        req.once('close', () => sseStreams.delete(res));
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise(resolve => harnessServer.listen(0, '127.0.0.1', resolve));
    const harnessOrigin = `http://127.0.0.1:${harnessServer.address().port}`;

    await mountFreshDesktopSession();
    await cdp.send('Page.navigate', { url: `${harnessOrigin}/` });
    await waitFor(() => cdp.evalJs('document.readyState === "complete" && !!window.consoleCanvasHost'), { label: 'canvas-host load' });
    await waitFor(() => sseStreams.size >= 1, { label: 'bridge SSE subscription' });
    await new Promise(resolve => setTimeout(resolve, 150));

    const onLoadDom = await cdp.evalJs(`({
      tabs: [...document.querySelectorAll('#tabBar .tab-select')].map(el => el.textContent),
      iframes: [...document.querySelectorAll('#stage iframe')].map(el => el.getAttribute('src')),
    })`);
    assert.deepEqual(onLoadDom.tabs, []);
    assert.deepEqual(onLoadDom.iframes, []);
    assert.equal(activeController.getView().visible, false);
    console.log(`STEP 3 OK: On load with 2 pre-existing canvases on ${voicePort} -> 0 tabs, 0 iframes, panel hidden`);

    await renderViaCli('live-three', 'Live Three', '<html><body><h1>Live Three</h1></body></html>');
    await waitFor(async () => (await cdp.evalJs('document.querySelectorAll("#tabBar .tab-select").length')) === 1, { label: 'live-three tab open' });
    const afterLiveDom = await cdp.evalJs(`({
      tabs: [...document.querySelectorAll('#tabBar .tab-select')].map(el => el.textContent),
      iframes: [...document.querySelectorAll('#stage iframe')].map(el => el.getAttribute('src')),
    })`);
    assert.deepEqual(afterLiveDom.tabs, ['Live Three']);
    assert.deepEqual(afterLiveDom.iframes, ['app://canvas-frame/live-three?rev=1']);
    assert.equal(activeController.getView().visible, true);
    console.log('STEP 4 OK: Newly rendered live-three opened immediately (pre-one/pre-two stayed closed):', afterLiveDom);

    await renderViaCli('pre-one', 'Pre One', '<html><body><h1>Pre One Reopened</h1></body></html>', ['--pin']);
    await waitFor(async () => (await cdp.evalJs('document.querySelectorAll("#tabBar .tab-select").length')) === 2, { label: 'pre-one on-demand reopen' });
    const afterDemandDom = await cdp.evalJs(`({
      tabs: [...document.querySelectorAll('#tabBar .tab-select')].map(el => el.textContent),
      iframes: [...document.querySelectorAll('#stage iframe')].map(el => el.getAttribute('src')),
    })`);
    assert.deepEqual(afterDemandDom.tabs, ['Pre One', 'Live Three']);
    console.log('STEP 5 OK: Explicit re-render of pre-one opened on demand:', afterDemandDom);

    await mountFreshDesktopSession();
    await cdp.send('Page.navigate', { url: `${harnessOrigin}/?reload=1` });
    await waitFor(() => cdp.evalJs('document.readyState === "complete" && !!window.consoleCanvasHost'), { label: 'canvas-host reload' });
    await new Promise(resolve => setTimeout(resolve, 150));
    const afterReloadDom = await cdp.evalJs(`({
      tabs: [...document.querySelectorAll('#tabBar .tab-select')].map(el => el.textContent),
      iframes: [...document.querySelectorAll('#stage iframe')].map(el => el.getAttribute('src')),
    })`);
    assert.deepEqual(afterReloadDom.tabs, []);
    assert.deepEqual(afterReloadDom.iframes, []);
    assert.equal(activeController.getView().visible, false);
    console.log(`STEP 6 OK: Fresh reload with 3 stored canvases on ${voicePort} -> 0 tabs, 0 iframes, panel hidden`);
    console.log('ALL E2E CHECKS PASSED');
  } finally {
    cdp?.close();
    activeClient?.stop();
    activeController?.destroy();
    harnessServer?.close();
    harnessServer?.closeAllConnections?.();
    if (chromeProc) { try { chromeProc.kill('SIGTERM'); } catch {} }
    if (voiceProc) { try { voiceProc.kill('SIGTERM'); } catch {} }
    await new Promise(resolve => setTimeout(resolve, 200));
    rmSync(tempDir, { recursive: true, force: true });
  }
}

await main();
