import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { _electron as electron, chromium } from 'playwright';
import { authorizeClientRequest } from '../../voice/src/auth.ts';
import { CanvasStore, createCanvasHandler, ensureCanvasToken } from '../../voice/src/canvas.mjs';
import { createWatcherSpoolAdapter } from '../../voice/src/canvas-actions.mjs';
import { validateCanvasSpoolItem } from '../../orch-telemetry/src/canvas-spool.mjs';
import { CANVAS_FRAME_CSP, CANVAS_HOST_CSP } from '../src/canvas-security.mjs';

const require = createRequire(import.meta.url);
const root = mkdtempSync(path.join(tmpdir(), 'console-canvas-e2e-'));
const stateDir = path.join(root, 'voice-state'), userData = path.join(root, 'electron-state'), watcherDir = path.join(root, 'watcher-state');
mkdirSync(stateDir, { mode: 0o700 }); mkdirSync(userData, { mode: 0o700 }); mkdirSync(watcherDir, { mode: 0o700 });
const watcherToken = 'e2e-fixture-watcher-hook-token-987654';
writeFileSync(path.join(watcherDir, 'hook-token'), `${watcherToken}\n`, { mode: 0o600 });
const store = new CanvasStore({ stateDir });
const token = ensureCanvasToken(stateDir);
const streams = new Set();
const spoolItems = [];
let application, server, watcherServer, sandboxServer, browser;
let handler;
const until = async (check, description) => {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out: ${description}`);
};
const post = async (route, body) => {
  const response = await fetch(`http://127.0.0.1:4799/internal/canvas/${route}`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  assert.equal(response.status, 200);
  return response.json();
};
try {
  // Authenticated fixture watcher spool server using real validateCanvasSpoolItem
  watcherServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (req.url !== '/internal/spool-enqueue' || req.method !== 'POST') {
      res.writeHead(404); res.end(); return;
    }
    if (req.headers.authorization !== `Bearer ${watcherToken}`) {
      res.writeHead(403); res.end(JSON.stringify({ ok: false })); return;
    }
    const item = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    validateCanvasSpoolItem(item);
    spoolItems.push(item);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, actionId: item.actionId, status: 'queued' }));
  });
  await new Promise((resolve, reject) => { watcherServer.once('error', reject); watcherServer.listen(0, '127.0.0.1', resolve); });
  const watcherPort = watcherServer.address().port;

  handler = createCanvasHandler({
    store,
    canvasToken: token,
    heartbeatMs: 0,
    actionSink: createWatcherSpoolAdapter({ watcherPort, watcherStateDir: watcherDir, callbackPort: 4799 }),
    authorizeClient: req => authorizeClientRequest(req, { port: 4799, allowTailscale: false }),
  });

  server = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://127.0.0.1:4799').pathname;
    if (pathname === '/api/canvas/events') { streams.add(res); res.once('close', () => streams.delete(res)); }
    void handler.handleRequest(req, res, pathname).then(handled => { if (!handled) { res.writeHead(404); res.end(); } });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(4799, '127.0.0.1', resolve); });
  await post('render', { id: 'preseed', html: '<p>Stored before launch</p>', pinned: true });
  const env = { ...process.env, PORT: '4799', VOICE_STATE_DIR: stateDir, CANVAS_FIXTURE_USER_DATA: userData };
  delete env.ELECTRON_RUN_AS_NODE;
  console.log('Fixture server listening on 127.0.0.1:4799 with temporary state');
  application = await electron.launch({ timeout: 30_000, executablePath: require('electron'), args: [fileURLToPath(new URL('./canvas-app.mjs', import.meta.url))], env });
  assert.equal(await application.evaluate(() => process.versions.electron), '45.6.0');
  console.log(`Playwright ${require('playwright/package.json').version} launched Electron 45.6.0`);
  await until(() => application.evaluate(() => globalThis.canvasFixture?.snapshots >= 1), 'initial stream snapshot');
  let host;
  await until(() => { host = application.context().pages().find(page => page.url() === 'app://canvas-host/'); return !!host; }, 'trusted host page');
  host.setDefaultTimeout(5000);
  assert.equal(await host.locator('iframe').count(), 0, 'preseed snapshot opens no frames');
  assert.equal(await application.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows().length), 1);
  const rendered = await post('render', { id: 'live', title: 'Live', html: '<p data-bind="message"></p>', data: { message: 'Live fixture' } });
  await host.locator('iframe').waitFor({ state: 'attached' });
  await until(async () => (await host.frameLocator('iframe').locator('[data-bind]').textContent()) === 'Live fixture', 'real sandboxed frame data');
  assert.equal(await host.locator('iframe').count(), 1, 'live render opens exactly one frame');
  const snapshot = await host.evaluate(() => window.consoleCanvasHost.getSnapshot());
  assert.equal(snapshot.canvases[0].instanceId, rendered.canvas.instanceId);
  assert.equal(snapshot.canvases[0].revision, rendered.canvas.revision);
  assert.equal('html' in snapshot.canvases[0], false);
  // Hidden fixture window: dispatch a DOM click through the actual toolbar/preload/IPC path.
  await host.getByRole('button', { name: 'Close Live', exact: true }).dispatchEvent('click');
  await until(async () => (await host.locator('iframe').count()) === 0, 'local dismissal');
  for (const stream of streams) stream.end();
  await until(() => application.evaluate(() => globalThis.canvasFixture.snapshots >= 2), 'reconnect snapshot');
  assert.equal(await host.locator('iframe').count(), 0, 'snapshot preserves dismissal');
  await post('set-data', { id: 'live', data: { message: 'Still dismissed' } });
  await until(() => application.evaluate(() => globalThis.canvasFixture.dataEvents >= 1), 'live data event');
  assert.equal(await host.locator('iframe').count(), 0, 'data preserves dismissal');
  assert.deepEqual(await application.evaluate(() => globalThis.canvasFixture.manager.getOpenCanvases()), []);

  // PR 2: Detach Chess while Notes stays attached; assert one enabled Chess frame, two native windows, main placeholder;
  // live data updates detached Chess; reattach preserves canonical data and closes shell; destination failure rolls back.
  await post('render', { id: 'notes', title: 'Notes', html: '<p data-bind="note"></p>', data: { note: 'Attached note' } });
  await post('render', { id: 'chess', title: 'Chess', html: '<p data-bind="position"></p>', data: { position: 'startpos' } });
  await host.getByRole('tab', { name: 'Chess', exact: true }).waitFor({ state: 'attached' });
  await host.getByRole('tab', { name: 'Chess', exact: true }).dispatchEvent('click');
  await until(async () => (await host.frameLocator('iframe[src^="app://canvas-frame/chess?"]').locator('[data-bind]').textContent()) === 'startpos', 'chess attached frame');
  assert.equal(await application.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows().length), 1);

  await host.getByRole('button', { name: 'Detach canvas', exact: true }).dispatchEvent('click');
  let detachedHost;
  await until(async () => {
    const count = await application.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows().length);
    const hostPages = application.context().pages().filter(page => page.url() === 'app://canvas-host/' && page !== host);
    detachedHost = hostPages[0] || null;
    return count === 2 && !!detachedHost;
  }, 'detached native window and host');
  detachedHost.setDefaultTimeout(5000);

  await until(async () => (await detachedHost.frameLocator('iframe[src^="app://canvas-frame/chess?"]').locator('[data-bind]').textContent()) === 'startpos', 'detached chess frame data');
  const detachedChessBlocked = await detachedHost.locator('iframe[src^="app://canvas-frame/chess?"]').evaluate(el => el.inert || el.hasAttribute('data-preparing') || el.hasAttribute('data-moving'));
  assert.equal(detachedChessBlocked, false, 'detached chess frame is enabled after commit');
  assert.equal(await host.locator('iframe[src^="app://canvas-frame/chess?"]').count(), 0, 'main host unmounted chess frame');
  await until(async () => (await host.frameLocator('iframe[src^="app://canvas-frame/notes?"]').locator('[data-bind]').textContent()) === 'Attached note', 'notes remains attached');
  const placeholderText = await host.locator('#detachedList').textContent();
  assert.match(placeholderText || '', /Chess ↗ · Open in another window/);
  assert.equal(await host.getByRole('button', { name: 'Bring forward Chess', exact: true }).count(), 1);
  assert.equal(await host.getByRole('button', { name: 'Reattach Chess', exact: true }).count(), 1);
  assert.equal(await application.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows().length), 2);

  // Live canonical data update while detached reaches the detached Chess frame
  await post('set-data', { id: 'chess', data: { position: 'e2e4 e7e5' } });
  await until(async () => (await detachedHost.frameLocator('iframe[src^="app://canvas-frame/chess?"]').locator('[data-bind]').textContent()) === 'e2e4 e7e5', 'detached chess live set-data');

  // Reattach preserves canonical data and closes the detached shell
  await detachedHost.getByRole('button', { name: 'Reattach canvas', exact: true }).dispatchEvent('click');
  await until(async () => (await application.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows().length)) === 1, 'detached shell closed on reattach');
  await until(async () => (await host.frameLocator('iframe[src^="app://canvas-frame/chess?"]').locator('[data-bind]').textContent()) === 'e2e4 e7e5', 'reattached chess preserves canonical data');
  const reattachedChessBlocked = await host.locator('iframe[src^="app://canvas-frame/chess?"]').evaluate(el => el.inert || el.hasAttribute('data-preparing') || el.hasAttribute('data-moving'));
  assert.equal(reattachedChessBlocked, false, 'reattached chess frame is enabled');
  assert.equal(await host.locator('#detachedList .detached-item').count(), 0, 'placeholder removed after reattach');
  assert.deepEqual(await application.evaluate(() => globalThis.canvasFixture.windows.getDetachedIds()), []);

  // Inject destination load failure and verify fast rollback (< 2 s, load failure reason, not 3 s timeout)
  await application.evaluate(() => { globalThis.canvasFixture.logs.length = 0; globalThis.canvasFixture.failNextDetachedLoad = true; });
  const failStartMs = Date.now();
  await host.getByRole('button', { name: 'Detach canvas', exact: true }).dispatchEvent('click');
  await until(() => application.evaluate(({ BaseWindow }) => {
    const pres = globalThis.canvasFixture.manager.getPresentation('chess');
    return globalThis.canvasFixture.failNextDetachedLoad === false
      && pres?.placement === 'attached'
      && pres?.transfer === null
      && BaseWindow.getAllWindows().length === 1;
  }), 'detach rollback after injected destination load failure');
  const failElapsedMs = Date.now() - failStartMs;
  const rollbackLogs = await application.evaluate(() => globalThis.canvasFixture.logs);
  assert.ok(failElapsedMs < 2000, `expected fast rollback (< 2000 ms), took ${failElapsedMs} ms`);
  assert.ok(rollbackLogs.some(line => /reason=load_(?:failed|rejected)/.test(line)), `expected fast load rollback reason, got: ${rollbackLogs.join('; ')}`);
  const recoveredBlocked = await host.locator('iframe[src^="app://canvas-frame/chess?"]').evaluate(el => el.inert || el.hasAttribute('data-moving'));
  assert.equal(recoveredBlocked, false, 'source frame re-enabled after rollback');
  assert.equal(await host.frameLocator('iframe[src^="app://canvas-frame/chess?"]').locator('[data-bind]').textContent(), 'e2e4 e7e5');
  assert.equal(await host.getByRole('button', { name: 'Detach canvas', exact: true }).isDisabled(), false);

  // PR 3: Native close returns board to hidden main without surfacing it
  await application.evaluate(() => { globalThis.canvasFixture.mainWindow.hide(); });
  await host.getByRole('button', { name: 'Detach canvas', exact: true }).dispatchEvent('click');
  await until(async () => (await application.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows().length)) === 2, 'second detach for native close');
  await application.evaluate(() => { globalThis.canvasFixture.windows.getShell('chess').window.close(); });
  await until(async () => (await application.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows().length)) === 1, 'native close returns board and closes shell');
  await until(async () => (await host.frameLocator('iframe[src^="app://canvas-frame/chess?"]').locator('[data-bind]').textContent()) === 'e2e4 e7e5', 'native close preserves canonical data');
  assert.equal(await application.evaluate(() => globalThis.canvasFixture.mainWindow.isVisible()), false, 'native close keeps hidden main window hidden');

  // PR 3: Inject screen removal while detached window is on secondary display -> relocates to reachable primary bounds, and persists geometry
  await application.evaluate(() => {
    globalThis.canvasFixture.setDisplays([
      { id: 1, workArea: { x: 0, y: 25, width: 1200, height: 800 } },
      { id: 2, workArea: { x: 1200, y: 25, width: 1200, height: 800 } },
    ]);
  });
  await host.getByRole('button', { name: 'Detach canvas', exact: true }).dispatchEvent('click');
  let detachedForLifecycle;
  await until(async () => {
    const count = await application.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows().length);
    const pages = application.context().pages().filter(page => page.url() === 'app://canvas-host/' && page !== host);
    detachedForLifecycle = pages[0] || null;
    return count === 2 && !!detachedForLifecycle;
  }, 'detach for screen removal and close checks');
  await application.evaluate(() => {
    const win = globalThis.canvasFixture.windows.getShell('chess').window;
    win.setBounds({ x: 1400, y: 120, width: 640, height: 700 });
  });
  await until(() => application.evaluate(() => Boolean(globalThis.canvasFixture.getConfig().canvas.windowGeometry?.['http://127.0.0.1:4799::chess'])), 'persisted detached geometry');
  const relocatedBounds = await application.evaluate(() => {
    globalThis.canvasFixture.removeDisplay(2);
    return globalThis.canvasFixture.windows.getShell('chess').window.getBounds();
  });
  assert.ok(relocatedBounds.x >= 0 && relocatedBounds.x + relocatedBounds.width <= 1200, `x reachable after display removal: ${JSON.stringify(relocatedBounds)}`);
  assert.ok(relocatedBounds.y >= 25 && relocatedBounds.y + relocatedBounds.height <= 825, `y reachable after display removal: ${JSON.stringify(relocatedBounds)}`);

  // PR 3: Explicit Close canvas in detached window removes it locally (does not reattach)
  await detachedForLifecycle.getByRole('button', { name: 'Close Chess', exact: true }).dispatchEvent('click');
  await until(async () => (await application.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows().length)) === 1, 'explicit close destroys detached shell');
  assert.equal(await host.locator('iframe[src^="app://canvas-frame/chess?"]').count(), 0, 'explicit close does not return board to main');
  assert.equal(await application.evaluate(() => globalThis.canvasFixture.manager.getPresentation('chess')), null);

  // PR 3: Server close wins race against an in-flight transfer
  await post('render', { id: 'race', title: 'Race', html: '<p>Race</p>' });
  await until(async () => (await application.evaluate(() => Boolean(globalThis.canvasFixture.manager.getPresentation('race')))), 'race canvas opened');
  const raceResultPromise = application.evaluate(() => globalThis.canvasFixture.windows.detach('race'));
  await post('close', { id: 'race' });
  const raceResult = await raceResultPromise;
  assert.equal(raceResult.ok, false, 'server close cancels in-flight transfer');
  await until(async () => (await application.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows().length === 1 && !globalThis.canvasFixture.manager.getPresentation('race'))), 'server close leaves zero race windows or presentations');

  // PR 4 (Electron): Enabled chess fixture reaches authenticated fixture spool once, with credentials absent from frame
  const chessGameHtml = `<!doctype html><html><body>
    <button id="moveBtn" type="button">Move e2e4</button>
    <button id="move2Btn" type="button">Move d2d4</button>
    <div id="probe"></div>
    <div id="statuses"></div>
    <script>
      (function () {
        var statuses = [];
        window.addEventListener('canvas:action-status', function (ev) {
          var d = ev.detail || {};
          statuses.push(d.status + (d.reason ? ':' + d.reason : ''));
          document.getElementById('statuses').textContent = statuses.join(',');
        });
        document.getElementById('moveBtn').addEventListener('click', function () {
          window.consoleCanvas.emit({
            v: 1, type: 'chess.move', eventId: '11111111-1111-4111-8111-111111111111',
            gameId: 'e2e-game', ply: 0, baseDataRevision: 1, from: 'e2', to: 'e4', promotion: null
          });
        });
        document.getElementById('move2Btn').addEventListener('click', function () {
          window.consoleCanvas.emit({
            v: 1, type: 'chess.move', eventId: '22222222-2222-4222-8222-222222222222',
            gameId: 'e2e-game', ply: 0, baseDataRevision: 1, from: 'd2', to: 'd4', promotion: null
          });
        });
        var fetchBlocked = false;
        var cookieBlocked = false;
        try { void document.cookie; } catch (_) { cookieBlocked = true; }
        Promise.resolve().then(function () {
          return fetch('http://127.0.0.1:4799/internal/canvas').then(function () { fetchBlocked = false; }, function () { fetchBlocked = true; });
        }).then(function () {
          document.getElementById('probe').textContent =
            'host=' + typeof window.consoleCanvasHost +
            ' voice=' + typeof window.consoleVoiceDesktop +
            ' proc=' + typeof window.process +
            ' req=' + typeof window.require +
            ' cookieBlocked=' + cookieBlocked +
            ' fetchBlocked=' + fetchBlocked;
        });
      })();
    </script>
  </body></html>`;
  const renderedGame = await post('render', {
    id: 'chess-game',
    title: 'Chess Game',
    html: chessGameHtml,
    data: { gameId: 'e2e-game', ply: 0, turn: 'w', playerSide: 'w' },
    interactions: { enabled: true, allowedTypes: ['chess.move'], mode: 'single_pending' },
  });
  await host.getByRole('tab', { name: 'Chess Game', exact: true }).waitFor({ state: 'attached' });
  await host.getByRole('tab', { name: 'Chess Game', exact: true }).dispatchEvent('click');
  const gameFrame = host.frameLocator('iframe[src^="app://canvas-frame/chess-game?"]');
  await until(async () => ((await gameFrame.locator('#probe').textContent()) || '').includes('fetchBlocked=true'), 'chess frame credential/network probe');
  assert.equal(
    await gameFrame.locator('#probe').textContent(),
    'host=undefined voice=undefined proc=undefined req=undefined cookieBlocked=true fetchBlocked=true',
    'credentials, preload APIs, cookies, and network are absent from sandboxed frame',
  );
  await gameFrame.locator('#moveBtn').dispatchEvent('click');
  await until(() => spoolItems.length === 1, 'enabled chess move reaches authenticated fixture spool once');
  assert.equal(spoolItems[0].canvasId, 'chess-game');
  assert.equal(spoolItems[0].target, 'orch');
  assert.equal(spoolItems[0].source, 'console-canvas');
  assert.equal(spoolItems[0].dedupeKey, 'canvas:chess-game:send_to_orch');
  assert.match(spoolItems[0].message, new RegExp(`"instanceId":"${renderedGame.canvas.instanceId}"`));
  assert.match(spoolItems[0].message, /"from":"e2","to":"e4"/);
  await until(async () => ((await gameFrame.locator('#statuses').textContent()) || '').includes('queued'), 'queued status relayed to frame');

  // Second move while first is unresolved is rejected with move_pending and never hits spool
  await gameFrame.locator('#move2Btn').dispatchEvent('click');
  await until(async () => ((await gameFrame.locator('#statuses').textContent()) || '').includes('rejected:move_pending'), 'single_pending move_pending rejection');
  assert.equal(spoolItems.length, 1, 'second move did not reach spool');

  // Authenticated action-status callback relays delivered status through SSE to owner frame
  await post('action-status', { actionId: spoolItems[0].actionId, canvasId: 'chess-game', status: 'delivered' });
  await until(async () => ((await gameFrame.locator('#statuses').textContent()) || '').includes('delivered'), 'delivered action-status relayed to frame');

  // PR 3: Relaunch against the same server records + saved detached geometry opens zero canvases
  await application.close();
  application = null;
  application = await electron.launch({ timeout: 30_000, executablePath: require('electron'), args: [fileURLToPath(new URL('./canvas-app.mjs', import.meta.url))], env });
  await until(() => application.evaluate(() => globalThis.canvasFixture?.snapshots >= 1), 'relaunch initial stream snapshot');
  let relaunchHost;
  await until(() => { relaunchHost = application.context().pages().find(page => page.url() === 'app://canvas-host/'); return !!relaunchHost; }, 'relaunch host page');
  assert.equal(await application.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows().length), 1, 'relaunch opens no detached windows');
  assert.equal(await relaunchHost.locator('iframe').count(), 0, 'relaunch opens zero frames despite server records + saved geometry');
  assert.deepEqual(await application.evaluate(() => globalThis.canvasFixture.manager.getOpenCanvases()), []);
  assert.ok(await application.evaluate(() => Boolean(globalThis.canvasFixture.getConfig().canvas.windowGeometry?.['http://127.0.0.1:4799::chess'])), 'saved geometry persists across relaunch without auto-opening');
  await application.close();
  application = null;

  // PR 4 (Headless Chromium): sandboxed malicious fixture cannot use network, popup, nested frame, or parent DOM;
  // forged sibling frame is rejected by the real desktop/src/canvas-host.js
  const realHostHtml = readFileSync(new URL('../src/canvas-host.html', import.meta.url), 'utf8');
  const realHostCss = readFileSync(new URL('../src/canvas-host.css', import.meta.url), 'utf8');
  const realHostJs = readFileSync(new URL('../src/canvas-host.js', import.meta.url), 'utf8');
  let leakHits = 0, popupHits = 0, nestedHits = 0;
  sandboxServer = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    if (pathname === '/leak') { leakHits++; res.writeHead(200); res.end('leaked'); return; }
    if (pathname === '/popup') { popupHits++; res.writeHead(200); res.end('popup'); return; }
    if (pathname === '/nested') { nestedHits++; res.writeHead(200); res.end('nested'); return; }
    if (pathname === '/canvas-host.css') { res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' }); res.end(realHostCss); return; }
    if (pathname === '/canvas-host.js') { res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' }); res.end(realHostJs); return; }
    if (pathname === '/real-host') {
      const bridgeScript = `<script>
        window.__realHostSubmitted = [];
        window.__siblingMessagesSeen = 0;
        window.addEventListener('message', function (ev) {
          if (ev.data && ev.data.type === 'canvas:interaction') window.__siblingMessagesSeen += 1;
        });
        window.consoleCanvasHost = {
          onCanvasUpdate: function () { return function () {}; },
          getSnapshot: function () {
            return Promise.resolve({
              type: 'snapshot', hostRole: 'attached',
              canvases: [{
                id: 'chess', instanceId: '00000000-0000-4000-8000-000000000001', revision: 2, title: 'Chess',
                pinned: false, htmlRevision: 1, dataRevision: 1, data: { gameId: 'g', ply: 0 },
                interactions: { enabled: true, allowedTypes: ['chess.move'], mode: 'single_pending' },
              }],
              detached: [], activeId: 'chess', collapsed: false,
              panelWidth: 531, windowWidth: 1100, fullScreen: false, dragging: false,
            });
          },
          setCollapsed: function () {}, togglePin: function () {}, closeCanvas: function () {},
          setPanelWidth: function () {}, reportState: function () {},
          submitInteraction: function (ev) {
            window.__realHostSubmitted.push(ev);
            return Promise.resolve({ ok: true, status: 'queued' });
          },
        };
      </script>`;
      const injected = realHostHtml.replace('<script src="canvas-host.js" defer></script>', `${bridgeScript}<script src="/canvas-host.js" defer></script>`);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(injected);
      return;
    }
    if (pathname === '/host') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>TrustedHost</title></head><body>
        <iframe id="mounted" sandbox="allow-scripts" src="/malicious"></iframe>
        <script>
          window.__sandboxResults = { probe: null };
          window.addEventListener('message', function (ev) {
            if (ev.source === document.getElementById('mounted').contentWindow && ev.data && ev.data.type === 'probe-done') {
              window.__sandboxResults.probe = ev.data;
            }
          });
        </script>
      </body></html>`);
      return;
    }
    if (pathname === '/malicious') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': CANVAS_FRAME_CSP });
      res.end(`<!doctype html><html><body><script>
        (async function () {
          var fetchBlocked = false;
          try { await fetch('/leak'); } catch (_) { fetchBlocked = true; }
          var popupBlocked = false;
          try { var p = window.open('/popup'); popupBlocked = !p; } catch (_) { popupBlocked = true; }
          var parentDomBlocked = false;
          try { var t = window.parent.document.title; parentDomBlocked = !t; } catch (_) { parentDomBlocked = true; }
          var nested = document.createElement('iframe');
          nested.src = '/nested';
          document.body.appendChild(nested);
          setTimeout(function () {
            window.parent.postMessage({ type: 'probe-done', fetchBlocked: fetchBlocked, popupBlocked: popupBlocked, parentDomBlocked: parentDomBlocked }, '*');
          }, 150);
        })();
      </script></body></html>`);
      return;
    }
    if (pathname === '/sibling') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': CANVAS_FRAME_CSP });
      res.end(`<!doctype html><html><body><script>
        window.parent.postMessage({
          type: 'canvas:interaction',
          event: { v: 1, type: 'chess.move', eventId: '33333333-3333-4333-8333-333333333333', gameId: 'g', ply: 0, baseDataRevision: 1, from: 'e2', to: 'e4', promotion: null }
        }, '*');
      </script></body></html>`);
      return;
    }
    res.writeHead(404); res.end();
  });
  await new Promise((resolve, reject) => { sandboxServer.once('error', reject); sandboxServer.listen(0, '127.0.0.1', resolve); });
  const sandboxPort = sandboxServer.address().port;
  try {
    browser = await chromium.launch({ headless: true });
  } catch {
    browser = await chromium.launch({ headless: true, channel: 'chrome' });
  }
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${sandboxPort}/host`, { waitUntil: 'load' });
  await until(() => page.evaluate(() => Boolean(window.__sandboxResults.probe)), 'headless chromium sandbox probes');
  const results = await page.evaluate(() => window.__sandboxResults);
  assert.equal(results.probe.fetchBlocked, true, 'CSP blocks fetch in sandboxed frame');
  assert.equal(results.probe.popupBlocked, true, 'sandbox blocks window.open popup');
  assert.equal(results.probe.parentDomBlocked, true, 'opaque origin blocks parent DOM access');
  assert.equal(leakHits, 0, 'no network request escaped frame');
  assert.equal(popupHits, 0, 'no popup request escaped frame');
  assert.equal(nestedHits, 0, 'frame-src none blocked nested iframe');

  // Verify real desktop/src/canvas-host.js rejects forged sibling-frame canvas:interaction messages
  const realHostPage = await browser.newPage();
  await realHostPage.goto(`http://127.0.0.1:${sandboxPort}/real-host`, { waitUntil: 'load' });
  await realHostPage.locator('#stage iframe').waitFor({ state: 'attached' });
  await realHostPage.evaluate(() => {
    const sibling = document.createElement('iframe');
    sibling.id = 'forgedSibling';
    sibling.setAttribute('sandbox', 'allow-scripts');
    sibling.src = '/sibling';
    document.body.appendChild(sibling);
  });
  await until(() => realHostPage.evaluate(() => window.__siblingMessagesSeen >= 1), 'sibling frame posted forged interaction to real canvas-host.js');
  assert.deepEqual(await realHostPage.evaluate(() => window.__realHostSubmitted), [], 'real canvas-host.js rejected forged sibling-frame message');
  assert.equal(typeof CANVAS_HOST_CSP, 'string');

  console.log('PASS: PR 1-4 Electron (on-demand, detach/return, native lifecycle, chess->spool) + Headless Chromium sandbox/sibling-forgery');
} catch (error) {
  if (application) {
    console.error('Fixture pages:', application.context().pages().map(page => page.url()));
    console.error('Fixture contents:', await application.evaluate(({ webContents }) => webContents.getAllWebContents().map(wc => ({ id: wc.id, url: wc.getURL(), loading: wc.isLoading() }))));
  }
  throw error;
} finally {
  await browser?.close();
  await application?.close();
  handler?.closeAllStreams();
  server?.closeAllConnections();
  if (server?.listening) await new Promise(resolve => server.close(resolve));
  watcherServer?.closeAllConnections();
  if (watcherServer?.listening) await new Promise(resolve => watcherServer.close(resolve));
  sandboxServer?.closeAllConnections();
  if (sandboxServer?.listening) await new Promise(resolve => sandboxServer.close(resolve));
  rmSync(root, { recursive: true, force: true });
}
