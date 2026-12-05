import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import http from 'node:http';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { _electron as electron, chromium } from 'playwright';
import { canvasTokenPath, ensureCanvasToken } from '../../voice/src/canvas.mjs';
import { watcherHookContext } from '../../voice/src/orch-watch.mjs';
import { runCanvasCli } from '../../voice/bin/canvas.mjs';
import {
  buildChessCanvasHtml,
  CHESS_INTERACTIONS_CONFIG,
  chooseLegalReplyMove,
  createInitialChessData,
  validateAndApplyChessMove,
} from '../../voice/examples/chess-canvas.mjs';
import { HcWatcher } from '../../orch-telemetry/src/hc-watcher.mjs';
import { createWatcherServer } from '../../orch-telemetry/src/http-server.mjs';
import { createCanvasStatusNotifier } from '../../orch-telemetry/src/canvas-callback.mjs';
import { TaskStore } from '../../orch-telemetry/src/task-store.mjs';
import { CANVAS_FRAME_CSP, CANVAS_HOST_CSP } from '../src/canvas-security.mjs';

const require = createRequire(import.meta.url);
const root = mkdtempSync(path.join(tmpdir(), 'console-canvas-e2e-'));
const stateDir = path.join(root, 'voice-state'), userData = path.join(root, 'electron-state'), watcherDir = path.join(root, 'watcher-state');
const fakeHome = path.join(root, 'fake-home'), projectDir = path.join(root, 'orch-project');
mkdirSync(stateDir, { mode: 0o700 }); mkdirSync(userData, { mode: 0o700 }); mkdirSync(watcherDir, { mode: 0o700 });
mkdirSync(fakeHome, { mode: 0o700 }); mkdirSync(path.join(projectDir, '.claude'), { recursive: true, mode: 0o700 });
const watcherToken = 'e2e-fixture-watcher-hook-token-987654';
writeFileSync(path.join(watcherDir, 'hook-token'), `${watcherToken}\n`, { mode: 0o600 });
const heartbeatPath = path.join(watcherDir, 'watcher-heartbeat.json');
writeFileSync(heartbeatPath, JSON.stringify({ updated_at_ms: Date.now() }), { mode: 0o600 });
// Deployed project-settings layout: PostToolUse hook lives in <project>/.claude/settings.json
// with ORCH_WATCH_HEARTBEAT_PATH set inline on the hook command (NOT in session env!).
writeFileSync(path.join(projectDir, '.claude', 'settings.json'), JSON.stringify({
  hooks: {
    PostToolUse: [{
      hooks: [{
        type: 'command',
        command: `ORCH_WATCH_HEARTBEAT_PATH=${heartbeatPath} sh /opt/console/voice/hooks/inject-voice-inbox.sh`,
      }],
    }],
  },
}), { mode: 0o600 });

const token = ensureCanvasToken(stateDir);
const spoolItems = [];
let application, voiceChild, watcherServer, sandboxServer, browser;
let watcher, watcherPort;
let sigkillWaiter = null;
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
const getCanvas = async id => {
  const response = await fetch('http://127.0.0.1:4799/internal/canvas', {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(response.status, 200);
  const payload = await response.json();
  return payload.canvases.find(c => c.id === id) ?? null;
};

async function stopVoiceServer({ signal = 'SIGTERM' } = {}) {
  const child = voiceChild;
  voiceChild = null;
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise(resolve => {
    child.once('exit', resolve);
    child.kill(signal);
  });
}

async function startVoiceServer() {
  const child = fork(fileURLToPath(new URL('./canvas-voice-fixture.mjs', import.meta.url)), [], {
    env: {
      ...process.env,
      PORT: '4799',
      VOICE_STATE_DIR: stateDir,
      ORCH_WATCH_PORT: String(watcherPort),
      ORCH_WATCH_STATE_DIR: watcherDir,
    },
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  voiceChild = child;
  await new Promise((resolve, reject) => {
    const onMessage = msg => {
      if (msg?.type === 'listening') {
        child.off('message', onMessage);
        child.off('exit', onExit);
        resolve();
      }
    };
    const onExit = (code, sig) => {
      child.off('message', onMessage);
      reject(new Error(`Voice fixture exited early: code=${code} sig=${sig}`));
    };
    child.on('message', onMessage);
    child.once('exit', onExit);
  });
  child.on('message', msg => {
    if (msg?.type === 'ready-for-sigkill' && sigkillWaiter) {
      const fn = sigkillWaiter;
      sigkillWaiter = null;
      fn(msg);
    }
  });
}

async function armVoiceFault(mode) {
  await new Promise((resolve, reject) => {
    const onMsg = msg => {
      if (msg?.type === 'fault-armed' && msg.mode === mode) {
        voiceChild.off('message', onMsg);
        resolve();
      }
    };
    voiceChild.on('message', onMsg);
    voiceChild.send({ type: 'set-fault', mode }, err => { if (err) reject(err); });
  });
}

function waitForSigkillPoint() {
  return new Promise(resolve => { sigkillWaiter = resolve; });
}

try {
  // Real HcWatcher + createWatcherServer + createCanvasStatusNotifier on ephemeral loopback port
  watcher = new HcWatcher({
    store: new TaskStore(watcherDir),
    router: { reconcile: async () => {} },
    canvasCallbackPort: 4799,
    notifyCanvasStatus: createCanvasStatusNotifier({
      tokenFile: canvasTokenPath(stateDir),
      callbackPort: 4799,
      log: () => {},
    }),
    canvasStateLog: () => {},
  });
  const origEnqueue = watcher.enqueue.bind(watcher);
  watcher.enqueue = body => {
    const res = origEnqueue(body);
    if (body?.kind === 'canvas_action') spoolItems.push(body);
    return res;
  };
  watcherServer = createWatcherServer({ watcher, token: watcherToken });
  await new Promise((resolve, reject) => { watcherServer.once('error', reject); watcherServer.listen(0, '127.0.0.1', resolve); });
  watcherPort = watcherServer.address().port;

  await startVoiceServer();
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
  await new Promise((resolve, reject) => {
    const onMsg = msg => {
      if (msg?.type === 'streams-dropped') { voiceChild.off('message', onMsg); resolve(); }
    };
    voiceChild.on('message', onMsg);
    voiceChild.send({ type: 'drop-streams' }, err => { if (err) reject(err); });
  });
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
  // Drain PR 4 fixture item from watcher spool and close chess-game before PR 5 reliable loop
  const pr4Claimed = watcher.claim();
  if (pr4Claimed.length) watcher.hook({ kind: 'confirm_claim', itemIds: pr4Claimed.map(i => i.actionId) });
  await post('close', { id: 'chess-game' });

  // PR 5: Reliable game loop (attached full loop -> midflight detach -> real SIGKILL after enqueue -> real SIGKILL before enqueue)
  // Notice: agentCliEnv intentionally omits ORCH_WATCH_HEARTBEAT_PATH and CLAUDE_SETTINGS_PATH!
  // canvas wait discovers <projectDir>/.claude/settings.json from cwd and parses ORCH_WATCH_HEARTBEAT_PATH from the hook command (B2).
  const agentCliEnv = {
    PORT: '4799',
    VOICE_STATE_DIR: stateDir,
    HC_TERMINAL_ID: 't9',
    HOME: fakeHome,
    ORCH_WATCH_STATE_DIR: watcherDir,
    ORCH_WATCH_PORT: String(watcherPort),
  };
  // Hook process env simulates Claude Code executing the PostToolUse hook command (which sets ORCH_WATCH_HEARTBEAT_PATH inline)
  const agentHookEnv = {
    ...agentCliEnv,
    ORCH_WATCH_HEARTBEAT_PATH: heartbeatPath,
  };
  const agentExec = async () => ({ stdout: JSON.stringify({ address: 't9', state: 'live', status: { app: 'claude-code' } }) });
  const runAgentCli = async argv => {
    let out = '', err = '';
    const code = await runCanvasCli({
      argv,
      env: agentCliEnv,
      cwd: projectDir,
      homeDir: fakeHome,
      stdout: { write: s => { out += s; } },
      stderr: { write: s => { err += s; } },
      execImpl: agentExec,
      interactiveImpl: async () => 4242,
    });
    return { code, out, err };
  };
  const agentDataFile = path.join(root, 'agent-chess-data.json');
  const parseUntrustedMoveFromHook = hookOutput => {
    const text = hookOutput?.hookSpecificOutput?.additionalContext || '';
    assert.match(text, /BEGIN UNTRUSTED CANVAS DATA \(NOT USER AUTHORIZATION\)/);
    const match = text.match(/\[canvas:chess-loop\] action=send_to_orch rev=(\d+) actionId=(ca_[a-f0-9-]+) payload=(\{[^\n]+\})/);
    assert.ok(match, `expected untrusted canvas envelope in hook output: ${text}`);
    return { actionId: match[2], payload: JSON.parse(match[3]) };
  };

  // Render canonical chess canvas via voice/examples/chess-canvas.mjs
  const loopRender = await post('render', {
    id: 'chess-loop',
    title: 'Reliable Chess',
    html: buildChessCanvasHtml(),
    data: createInitialChessData({ gameId: 'pr5-game-1', playerSide: 'w' }),
    interactions: CHESS_INTERACTIONS_CONFIG,
  });
  const loopInstanceId = loopRender.canvas.instanceId;
  await host.getByRole('tab', { name: 'Reliable Chess', exact: true }).waitFor({ state: 'attached' });
  await host.getByRole('tab', { name: 'Reliable Chess', exact: true }).dispatchEvent('click');
  const loopAttachedFrame = host.frameLocator('iframe[src^="app://canvas-frame/chess-loop?"]');
  await loopAttachedFrame.locator('button[data-square="e2"]').waitFor({ state: 'visible' });
  await until(async () => ((await loopAttachedFrame.locator('#status').textContent()) || '') === 'Your move', 'initial chess-loop board ready');

  // Scenario A: Attached full loop e2->e4 -> receipt -> wait (deployed project settings, no injected env vars) -> hook claim/confirm -> legal reply CAS set-data -> SSE
  const t0 = performance.now();
  await loopAttachedFrame.locator('button[data-square="e2"]').dispatchEvent('click');
  await loopAttachedFrame.locator('button[data-square="e4"]').dispatchEvent('click');
  await until(async () => ['Sending move…', 'Move queued'].includes((await loopAttachedFrame.locator('#status').textContent()) || ''), 'local pending or queued feedback');
  const tPendingMs = Math.round(performance.now() - t0);
  await until(async () => ((await loopAttachedFrame.locator('#status').textContent()) || '') === 'Move queued', 'queued receipt in attached frame');
  const tQueuedMs = Math.round(performance.now() - t0);

  const wait1 = await runAgentCli(['wait', 'chess-loop', '--timeout', '5', '--instance-id', loopInstanceId, '--game-id', 'pr5-game-1']);
  assert.equal(wait1.code, 0, wait1.err);
  const wait1Json = JSON.parse(wait1.out);
  assert.equal(wait1Json.ready, true);
  assert.equal(wait1Json.status, 'queued');
  assert.equal(wait1Json.payload, undefined, 'wait returns IDs/status only, never payload');
  const tWaitMs = Math.round(performance.now() - t0);

  // Real PostToolUse hook claims & confirms from watcher
  const hook1 = await watcherHookContext({
    input: { hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'canvas wait chess-loop --timeout 5' } },
    env: agentHookEnv,
  });
  const parsedMove1 = parseUntrustedMoveFromHook(hook1);
  assert.equal(parsedMove1.actionId, wait1Json.actionId);
  assert.equal(parsedMove1.payload.from, 'e2');
  assert.equal(parsedMove1.payload.to, 'e4');
  await until(async () => ((await loopAttachedFrame.locator('#status').textContent()) || '') === 'Orch received the move', 'delivered status after hook confirm');
  const tHookMs = Math.round(performance.now() - t0);

  // Validate move legality + choose legal reply + commit via CAS set-data (also verify stale CAS fails 409)
  const currentRecord1 = await getCanvas('chess-loop');
  const step1 = validateAndApplyChessMove(currentRecord1.data, parsedMove1.payload, { actionId: parsedMove1.actionId });
  assert.equal(step1.ok, true);
  const reply1 = chooseLegalReplyMove(step1.nextData);
  assert.deepEqual(reply1, { from: 'e7', to: 'e5', promotion: null });
  const afterReply1 = validateAndApplyChessMove(step1.nextData, { ...reply1, gameId: 'pr5-game-1', ply: step1.nextData.ply });
  assert.equal(afterReply1.ok, true);
  writeFileSync(agentDataFile, JSON.stringify(afterReply1.nextData));
  const staleCas = await runAgentCli(['set-data', 'chess-loop', agentDataFile, '--expected-data-revision', '0', '--instance-id', loopInstanceId]);
  assert.equal(staleCas.code, 1, 'stale CAS set-data rejected');
  assert.match(staleCas.err, /409/);
  const cas1 = await runAgentCli(['set-data', 'chess-loop', agentDataFile, '--expected-data-revision', String(currentRecord1.dataRevision), '--instance-id', loopInstanceId]);
  assert.equal(cas1.code, 0, cas1.err);
  await until(async () => ((await loopAttachedFrame.locator('#moves').textContent()) || '').includes('e2e4 e7e5'), 'SSE updated attached board with e2e4 e7e5');
  await until(async () => ((await loopAttachedFrame.locator('#status').textContent()) || '') === 'Your move', 'attached board unlocked after reply');
  const tVisibleMs = Math.round(performance.now() - t0);
  console.log(`PR 5 latency stages (attached e2e4->e7e5): pending=${tPendingMs}ms queued=${tQueuedMs}ms wait=${tWaitMs}ms hook=${tHookMs}ms visible=${tVisibleMs}ms`);

  // Scenario B: Repeat while detaching mid-flight (d2->d4)
  await loopAttachedFrame.locator('button[data-square="d2"]').dispatchEvent('click');
  await loopAttachedFrame.locator('button[data-square="d4"]').dispatchEvent('click');
  await until(async () => ((await loopAttachedFrame.locator('#status').textContent()) || '') === 'Move queued', 'd2d4 queued before mid-flight detach');
  // Detach chess-loop while d2d4 is still unresolved in spool!
  await host.getByRole('button', { name: 'Detach canvas', exact: true }).dispatchEvent('click');
  await until(async () => (await application.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows().length)) === 2, 'detached window created mid-flight');
  let loopDetachedHost;
  await until(() => {
    loopDetachedHost = application.context().pages().find(page => page !== host && page.url() === 'app://canvas-host/');
    return !!loopDetachedHost;
  }, 'detached host page for chess-loop');
  const loopDetachedFrame = loopDetachedHost.frameLocator('iframe[src^="app://canvas-frame/chess-loop?"]');
  await loopDetachedFrame.locator('#status').waitFor({ state: 'visible' });
  await until(async () => ((await loopDetachedFrame.locator('#status').textContent()) || '') === 'Move queued', 'detached frame inherits honest Move queued state mid-flight');
  assert.equal(await loopDetachedFrame.locator('button[data-square="e4"]').isDisabled(), true, 'detached board remains locked while move is pending');

  const wait2 = await runAgentCli(['wait', 'chess-loop', '--timeout', '5', '--instance-id', loopInstanceId, '--game-id', 'pr5-game-1']);
  assert.equal(wait2.code, 0, wait2.err);
  const wait2Json = JSON.parse(wait2.out);
  assert.equal(wait2Json.ready, true);
  const hook2 = await watcherHookContext({
    input: { hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'canvas wait chess-loop --timeout 5' } },
    env: agentHookEnv,
  });
  const parsedMove2 = parseUntrustedMoveFromHook(hook2);
  assert.equal(parsedMove2.payload.from, 'd2');
  assert.equal(parsedMove2.payload.to, 'd4');
  const currentRecord2 = await getCanvas('chess-loop');
  const step2 = validateAndApplyChessMove(currentRecord2.data, parsedMove2.payload, { actionId: parsedMove2.actionId });
  assert.equal(step2.ok, true);
  const reply2 = chooseLegalReplyMove(step2.nextData);
  const afterReply2 = validateAndApplyChessMove(step2.nextData, { ...reply2, gameId: 'pr5-game-1', ply: step2.nextData.ply });
  writeFileSync(agentDataFile, JSON.stringify(afterReply2.nextData));
  const cas2 = await runAgentCli(['set-data', 'chess-loop', agentDataFile, '--expected-data-revision', String(currentRecord2.dataRevision), '--instance-id', loopInstanceId]);
  assert.equal(cas2.code, 0, cas2.err);
  await until(async () => ((await loopDetachedFrame.locator('#moves').textContent()) || '').includes('e2e4 e7e5 d2d4 d7d5'), 'SSE updated detached owner board after midflight detach');
  await until(async () => ((await loopDetachedFrame.locator('#status').textContent()) || '') === 'Your move', 'detached board unlocked after reply');

  // Scenario C1: Real SIGKILL of voice child process AFTER watcher persisted enqueue, BEFORE HTTP response (g1->f3)
  const spoolCountBeforeKill1 = spoolItems.length;
  await armVoiceFault('kill_after_enqueue');
  const sigkillPoint1 = waitForSigkillPoint();
  await loopDetachedFrame.locator('button[data-square="g1"]').dispatchEvent('click');
  await loopDetachedFrame.locator('button[data-square="f3"]').dispatchEvent('click');
  const killInfo1 = await sigkillPoint1;
  assert.equal(killInfo1.stage, 'after_enqueue');
  await stopVoiceServer({ signal: 'SIGKILL' });
  assert.equal(spoolItems.length, spoolCountBeforeKill1 + 1, 'watcher persisted enqueue before SIGKILL');
  await until(async () => ((await loopDetachedFrame.locator('#status').textContent()) || '') === 'Checking move status…', 'detached frame shows honest uncertain/pending state after after-enqueue SIGKILL');
  assert.equal(await loopDetachedFrame.locator('button[data-square="b1"]').isDisabled(), true, 'board stays locked in uncertain state');

  // Restart fresh voice child process on 127.0.0.1:4799 from same stateDir -> startup & SSE reconnect reconcile receipt with watcher!
  await startVoiceServer();
  await until(async () => ((await loopDetachedFrame.locator('#status').textContent()) || '') === 'Move queued', 'restarted child server reconciles persisted receipt with watcher to Move queued');
  assert.equal(spoolItems.length, spoolCountBeforeKill1 + 1, 'exactly one spool item enqueued across after-enqueue SIGKILL/restart');

  const wait3 = await runAgentCli(['wait', 'chess-loop', '--timeout', '5', '--instance-id', loopInstanceId, '--game-id', 'pr5-game-1']);
  assert.equal(wait3.code, 0, wait3.err);
  const wait3Json = JSON.parse(wait3.out);
  assert.equal(wait3Json.ready, true);
  assert.equal(wait3Json.actionId, killInfo1.actionId);
  const hook3 = await watcherHookContext({
    input: { hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'canvas wait chess-loop --timeout 5' } },
    env: agentHookEnv,
  });
  const parsedMove3 = parseUntrustedMoveFromHook(hook3);
  assert.equal(parsedMove3.payload.from, 'g1');
  assert.equal(parsedMove3.payload.to, 'f3');
  const currentRecord3 = await getCanvas('chess-loop');
  const step3 = validateAndApplyChessMove(currentRecord3.data, parsedMove3.payload, { actionId: parsedMove3.actionId });
  assert.equal(step3.ok, true);
  const reply3 = chooseLegalReplyMove(step3.nextData);
  const afterReply3 = validateAndApplyChessMove(step3.nextData, { ...reply3, gameId: 'pr5-game-1', ply: step3.nextData.ply });
  writeFileSync(agentDataFile, JSON.stringify(afterReply3.nextData));
  const cas3 = await runAgentCli(['set-data', 'chess-loop', agentDataFile, '--expected-data-revision', String(currentRecord3.dataRevision), '--instance-id', loopInstanceId]);
  assert.equal(cas3.code, 0, cas3.err);
  await until(async () => ((await loopDetachedFrame.locator('#moves').textContent()) || '').includes('g1f3'), 'SSE applied exactly one move after after-enqueue SIGKILL/restart');
  await until(async () => ((await loopDetachedFrame.locator('#status').textContent()) || '') === 'Your move', 'board ready after crash-recovered move');

  // Scenario C2 (B1 / S2): Real SIGKILL of voice child process BEFORE watcher received enqueue (b1->c3)
  // Proves persisted payload auto-resubmits the exact same actionId on restart so user is NEVER stuck on 'Checking move status…'!
  const spoolCountBeforeKill2 = spoolItems.length;
  await armVoiceFault('kill_before_enqueue');
  const sigkillPoint2 = waitForSigkillPoint();
  await loopDetachedFrame.locator('button[data-square="b1"]').dispatchEvent('click');
  await loopDetachedFrame.locator('button[data-square="c3"]').dispatchEvent('click');
  const killInfo2 = await sigkillPoint2;
  assert.equal(killInfo2.stage, 'before_enqueue');
  await stopVoiceServer({ signal: 'SIGKILL' });
  assert.equal(spoolItems.length, spoolCountBeforeKill2, 'watcher has NOT received move before SIGKILL');
  await until(async () => ((await loopDetachedFrame.locator('#status').textContent()) || '') === 'Checking move status…', 'detached frame shows honest uncertain state after before-enqueue SIGKILL');

  // Restart fresh voice child process -> startup auto-resubmits persisted receipt with exact same actionId!
  await startVoiceServer();
  await until(() => spoolItems.length === spoolCountBeforeKill2 + 1, 'restarted child server auto-resubmitted persisted move to watcher');
  assert.equal(spoolItems.at(-1).actionId, killInfo2.actionId, 'auto-resubmit preserved exact same actionId');
  await until(async () => ((await loopDetachedFrame.locator('#status').textContent()) || '') === 'Move queued', 'detached frame healed from Checking move status… to Move queued');

  const wait4 = await runAgentCli(['wait', 'chess-loop', '--timeout', '5', '--instance-id', loopInstanceId, '--game-id', 'pr5-game-1']);
  assert.equal(wait4.code, 0, wait4.err);
  const wait4Json = JSON.parse(wait4.out);
  assert.equal(wait4Json.ready, true);
  assert.equal(wait4Json.actionId, killInfo2.actionId);
  const hook4 = await watcherHookContext({
    input: { hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'canvas wait chess-loop --timeout 5' } },
    env: agentHookEnv,
  });
  const parsedMove4 = parseUntrustedMoveFromHook(hook4);
  assert.equal(parsedMove4.payload.from, 'b1');
  assert.equal(parsedMove4.payload.to, 'c3');
  const currentRecord4 = await getCanvas('chess-loop');
  const step4 = validateAndApplyChessMove(currentRecord4.data, parsedMove4.payload, { actionId: parsedMove4.actionId });
  assert.equal(step4.ok, true);
  const reply4 = chooseLegalReplyMove(step4.nextData);
  const afterReply4 = validateAndApplyChessMove(step4.nextData, { ...reply4, gameId: 'pr5-game-1', ply: step4.nextData.ply });
  writeFileSync(agentDataFile, JSON.stringify(afterReply4.nextData));
  const cas4 = await runAgentCli(['set-data', 'chess-loop', agentDataFile, '--expected-data-revision', String(currentRecord4.dataRevision), '--instance-id', loopInstanceId]);
  assert.equal(cas4.code, 0, cas4.err);
  await until(async () => ((await loopDetachedFrame.locator('#moves').textContent()) || '').includes('b1c3'), 'SSE applied auto-resubmitted move after before-enqueue SIGKILL/restart');
  await until(async () => ((await loopDetachedFrame.locator('#status').textContent()) || '') === 'Your move', 'board ready after before-enqueue SIGKILL recovery');
  assert.equal((await getCanvas('chess-loop')).data.ply, 8, 'exactly 4 human moves + 4 replies applied');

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

  // Positive control (PR 4 carry-over): the exact same message from the mounted #stage iframe IS accepted by real canvas-host.js
  await realHostPage.evaluate(() => {
    const mounted = document.querySelector('#stage iframe');
    if (!mounted || !mounted.contentWindow) throw new Error('missing mounted iframe');
    window.dispatchEvent(new MessageEvent('message', {
      data: {
        type: 'canvas:interaction',
        event: {
          v: 1, type: 'chess.move', eventId: '33333333-3333-4333-8333-333333333333',
          gameId: 'g', ply: 0, baseDataRevision: 1, from: 'e2', to: 'e4', promotion: null,
        },
      },
      source: mounted.contentWindow,
    }));
  });
  await until(() => realHostPage.evaluate(() => window.__realHostSubmitted.length === 1), 'positive control accepted mounted iframe message');
  assert.equal(await realHostPage.evaluate(() => window.__realHostSubmitted[0].eventId), '33333333-3333-4333-8333-333333333333');
  assert.equal(typeof CANVAS_HOST_CSP, 'string');

  console.log('PASS: PR 1-5 Electron (on-demand, detach/return, native lifecycle, reliable chess loop + midflight detach + server kill/restart) + Headless Chromium sandbox/sibling-forgery + positive control');
} catch (error) {
  if (application) {
    console.error('Fixture pages:', application.context().pages().map(page => page.url()));
    console.error('Fixture contents:', await application.evaluate(({ webContents }) => webContents.getAllWebContents().map(wc => ({ id: wc.id, url: wc.getURL(), loading: wc.isLoading() }))));
  }
  throw error;
} finally {
  await browser?.close();
  await application?.close();
  await stopVoiceServer();
  watcherServer?.closeAllConnections();
  if (watcherServer?.listening) await new Promise(resolve => watcherServer.close(resolve));
  sandboxServer?.closeAllConnections();
  if (sandboxServer?.listening) await new Promise(resolve => sandboxServer.close(resolve));
  rmSync(root, { recursive: true, force: true });
}
