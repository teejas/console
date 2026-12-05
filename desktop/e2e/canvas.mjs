import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { _electron as electron } from 'playwright';
import { authorizeClientRequest } from '../../voice/src/auth.mjs';
import { CanvasStore, createCanvasHandler, ensureCanvasToken } from '../../voice/src/canvas.mjs';

const require = createRequire(import.meta.url);
const root = mkdtempSync(path.join(tmpdir(), 'console-canvas-e2e-'));
const stateDir = path.join(root, 'voice-state'), userData = path.join(root, 'electron-state');
mkdirSync(stateDir, { mode: 0o700 }); mkdirSync(userData, { mode: 0o700 });
const store = new CanvasStore({ stateDir });
const token = ensureCanvasToken(stateDir);
const streams = new Set();
let application, server;
const handler = createCanvasHandler({ store, canvasToken: token, heartbeatMs: 0,
  authorizeClient: req => authorizeClientRequest(req, { port: 4799, allowTailscale: false }),
});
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
  console.log('PASS: preseed -> zero frames; live render -> one sandboxed frame; local dismiss + reconnect snapshot + data -> zero frames');
} catch (error) {
  if (application) {
    console.error('Fixture pages:', application.context().pages().map(page => page.url()));
    console.error('Fixture contents:', await application.evaluate(({ webContents }) => webContents.getAllWebContents().map(wc => ({ id: wc.id, url: wc.getURL(), loading: wc.isLoading() }))));
  }
  throw error;
} finally {
  await application?.close();
  handler.closeAllStreams(); server?.closeAllConnections();
  if (server?.listening) await new Promise(resolve => server.close(resolve));
  rmSync(root, { recursive: true, force: true });
}
