import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmodSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { authorizeClientRequest } from '../src/auth.mjs';
import { loadConfig } from '../src/config.mjs';
import { createAppServer } from '../src/server.mjs';
import {
  authorizeInternalCanvas,
  CANVAS_TTL_MS,
  CanvasStore,
  canvasStatePath,
  canvasTokenPath,
  createCanvasHandler,
  ensureCanvasToken,
  loadCanvasToken,
  MAX_OPEN_CANVASES,
  MAX_RENDER_HTML_BYTES,
  MAX_SET_DATA_BYTES,
} from '../src/canvas.mjs';
import { runCanvasCli } from '../bin/canvas.mjs';

function makeTempStateDir(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'console-canvas-test-'));
  chmodSync(dir, 0o700);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function startTestCanvasServer(t, { stateDir, now = Date.now, rateLimit } = {}) {
  const token = ensureCanvasToken(stateDir);
  const store = new CanvasStore({ stateDir, now, rateLimit });
  let port = 0;
  const handler = createCanvasHandler({
    store,
    canvasToken: token,
    authorizeClient: req => authorizeClientRequest(req, { port, allowTailscale: false }),
    heartbeatMs: 0,
  });
  const server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    if (await handler.handleRequest(req, res, pathname)) return;
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
  t.after(() => {
    handler.closeAllStreams();
    server.close();
    server.closeAllConnections?.();
  });
  return { server, port, baseUrl: `http://127.0.0.1:${port}`, token, store, handler };
}

test('canvas-token is created with 0600 mode and rejects insecure permissions or symlinks', t => {
  const stateDir = makeTempStateDir(t);
  const token = ensureCanvasToken(stateDir);
  assert.match(token, /^[0-9a-f]{64}$/);
  const tokenFile = canvasTokenPath(stateDir);
  assert.equal(statSync(tokenFile).mode & 0o777, 0o600);
  assert.equal(ensureCanvasToken(stateDir), token, 'subsequent call reuses existing token');

  // Insecure mode rejected without echoing token
  chmodSync(tokenFile, 0o644);
  assert.throws(() => loadCanvasToken(tokenFile), err => !err.message.includes(token));

  // Symlink rejected
  const linkPath = path.join(stateDir, 'token-link');
  chmodSync(tokenFile, 0o600);
  symlinkSync(tokenFile, linkPath);
  assert.throws(() => loadCanvasToken(linkPath));
});

test('internal canvas auth enforces loopback bearer token and rejects proxy/Tailscale headers', async t => {
  const stateDir = makeTempStateDir(t);
  const { baseUrl, token } = await startTestCanvasServer(t, { stateDir });

  // Direct unit checks on authorizeInternalCanvas
  const okReq = { socket: { remoteAddress: '127.0.0.1' }, headers: { authorization: `Bearer ${token}` } };
  assert.equal(authorizeInternalCanvas(okReq, token).ok, true);
  assert.equal(authorizeInternalCanvas({ ...okReq, socket: { remoteAddress: '192.168.1.5' } }, token).ok, false);
  assert.equal(authorizeInternalCanvas({ ...okReq, headers: { authorization: `Bearer ${token}`, 'tailscale-user-login': 'a@b' } }, token).ok, false);
  assert.equal(authorizeInternalCanvas({ ...okReq, headers: { authorization: `Bearer ${token}`, 'x-forwarded-for': '1.2.3.4' } }, token).ok, false);
  assert.equal(authorizeInternalCanvas({ ...okReq, headers: { authorization: `Bearer ${token}`, forwarded: 'for=1.2.3.4' } }, token).ok, false);
  assert.equal(authorizeInternalCanvas({ ...okReq, headers: { authorization: 'Bearer wrong' } }, token).ok, false);

  // HTTP level checks: auth happens before routing
  const unauthUnknown = await fetch(`${baseUrl}/internal/canvas/nonexistent`, { method: 'POST' });
  assert.equal(unauthUnknown.status, 403);

  const proxyHeader = await fetch(`${baseUrl}/internal/canvas/render`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'X-Forwarded-For': '10.0.0.1', 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'a', html: '<p>x</p>' }),
  });
  assert.equal(proxyHeader.status, 403);

  const wrongMethod = await fetch(`${baseUrl}/internal/canvas/render`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get('allow'), 'POST');
});

test('canvas store enforces id, HTML size (256 KiB), data size (64 KiB), depth (10), eviction (max 8) and 24h TTL persistence', t => {
  const stateDir = makeTempStateDir(t);
  let clock = 1_700_000_000_000;
  const now = () => clock;
  const store = new CanvasStore({ stateDir, now, rateLimit: { burst: 100, opsPerWindow: 100, windowMs: 1000 } });

  // Invalid IDs
  for (const badId of ['', '-bad', 'BadUpper', 'a/b', 'a'.repeat(49)]) {
    assert.throws(() => store.render({ id: badId, html: '<p>x</p>' }), err => err.status === 400);
  }

  // HTML size limit (256 KiB)
  const exactHtml = 'a'.repeat(MAX_RENDER_HTML_BYTES);
  const okRender = store.render({ id: 'size-ok', html: exactHtml, title: 'Exact' });
  assert.equal(okRender.canvas.id, 'size-ok');
  assert.throws(() => store.render({ id: 'size-too-big', html: `${exactHtml}b` }), err => err.status === 413);

  // Data depth limit (max 10)
  const makeNested = depth => {
    let val = 'leaf';
    for (let i = 0; i < depth; i++) val = { n: val };
    return val;
  };
  assert.equal(store.setData({ id: 'size-ok', data: makeNested(10) }).canvas.dataRevision, 1);
  assert.throws(() => store.setData({ id: 'size-ok', data: makeNested(11) }), err => err.status === 400);

  // Data size limit (64 KiB)
  assert.throws(() => store.setData({ id: 'size-ok', data: { big: 'x'.repeat(MAX_SET_DATA_BYTES) } }), err => err.status === 413);

  // Clean up and test eviction of oldest unpinned among max 8
  store.close({ id: 'size-ok' });
  clock += 100;
  store.render({ id: 'pinned-oldest', html: '<p>0</p>', pinned: true });
  for (let i = 1; i < MAX_OPEN_CANVASES; i++) {
    clock += 100;
    store.render({ id: `c-${i}`, html: `<p>${i}</p>`, pinned: false });
  }
  assert.equal(store.list().length, 8);

  // 9th canvas evicts c-1 (oldest unpinned), preserving pinned-oldest
  clock += 100;
  const ninth = store.render({ id: 'c-8', html: '<p>8</p>' });
  assert.equal(ninth.evicted, 'c-1');
  assert.equal(store.get('c-1'), null);
  assert.ok(store.get('pinned-oldest'));
  assert.equal(store.list().length, 8);

  // State file exists with 0600 mode and reloads cleanly across restart
  const stateFile = canvasStatePath(stateDir);
  assert.equal(statSync(stateFile).mode & 0o777, 0o600);
  const reloaded = new CanvasStore({ stateDir, now });
  assert.equal(reloaded.list().length, 8);
  assert.equal(reloaded.get('pinned-oldest').pinned, true);

  // All 8 pinned -> 9th render fails with 409
  const allPinnedDir = makeTempStateDir(t);
  const pinnedStore = new CanvasStore({ stateDir: allPinnedDir, now, rateLimit: { burst: 50, opsPerWindow: 50, windowMs: 1000 } });
  for (let i = 0; i < MAX_OPEN_CANVASES; i++) {
    pinnedStore.render({ id: `p-${i}`, html: '<p>p</p>', pinned: true });
  }
  assert.throws(() => pinnedStore.render({ id: 'p-overflow', html: '<p>x</p>' }), err => err.status === 409);

  // 24h TTL expiration on reload and live read
  clock += CANVAS_TTL_MS + 1;
  assert.equal(reloaded.list().length, 0);
  const afterExpiry = new CanvasStore({ stateDir, now });
  assert.equal(afterExpiry.list().length, 0);
});

test('write rate limit enforces 20 burst and 10 ops / 10s refill with 429 Retry-After', async t => {
  const stateDir = makeTempStateDir(t);
  let clock = 1_700_000_000_000;
  const { baseUrl, token } = await startTestCanvasServer(t, { stateDir, now: () => clock });

  for (let i = 0; i < 20; i++) {
    const res = await fetch(`${baseUrl}/internal/canvas/render`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'rate-test', html: `<p>${i}</p>` }),
    });
    assert.equal(res.status, 200, `op ${i} should succeed within burst 20`);
  }

  const limited = await fetch(`${baseUrl}/internal/canvas/render`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'rate-test', html: '<p>21</p>' }),
  });
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get('retry-after')) >= 1);

  // Advance clock by 1 second -> 1 token refilled (10 ops / 10 s)
  clock += 1000;
  const recovered = await fetch(`${baseUrl}/internal/canvas/render`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'rate-test', html: '<p>22</p>' }),
  });
  assert.equal(recovered.status, 200);
});

test('GET /api/canvas and SSE /api/canvas/events stream snapshot, render, set-data and close', async t => {
  const stateDir = makeTempStateDir(t);
  const { baseUrl, token } = await startTestCanvasServer(t, { stateDir });

  // Open SSE stream
  const ac = new AbortController();
  t.after(() => ac.abort());
  const sseRes = await fetch(`${baseUrl}/api/canvas/events`, {
    headers: { Accept: 'text/event-stream' },
    signal: ac.signal,
  });
  assert.equal(sseRes.status, 200);
  assert.match(sseRes.headers.get('content-type'), /text\/event-stream/);

  const reader = sseRes.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  async function readNextEvents(expectedCount) {
    const parsed = [];
    while (parsed.length < expectedCount) {
      let sep;
      while ((sep = buf.indexOf('\n\n')) !== -1) {
        const block = buf.slice(0, sep);
        buf = buf.slice(sep + 2);
        const evLine = block.split('\n').find(l => l.startsWith('event: '));
        const dataLine = block.split('\n').find(l => l.startsWith('data: '));
        if (evLine && dataLine) {
          parsed.push({ event: evLine.slice(7), data: JSON.parse(dataLine.slice(6)) });
        }
      }
      if (parsed.length >= expectedCount) break;
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
    }
    return parsed;
  }

  const initial = await readNextEvents(1);
  assert.equal(initial[0].event, 'snapshot');
  assert.deepEqual(initial[0].data.canvases, []);

  // Trigger render, set-data, close
  await fetch(`${baseUrl}/internal/canvas/render`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'todos', title: 'Top 5', html: '<div data-bind="n"></div>', pinned: true }),
  });
  await fetch(`${baseUrl}/internal/canvas/set-data`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'todos', data: { n: 5 } }),
  });

  const apiList = await (await fetch(`${baseUrl}/api/canvas`)).json();
  assert.equal(apiList.canvases.length, 1);
  assert.deepEqual(apiList.canvases[0].data, { n: 5 });

  await fetch(`${baseUrl}/internal/canvas/close`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'todos' }),
  });

  const liveEvents = await readNextEvents(3);
  assert.equal(liveEvents[0].event, 'render');
  assert.equal(liveEvents[0].data.canvas.id, 'todos');
  assert.equal(liveEvents[1].event, 'set-data');
  assert.deepEqual(liveEvents[1].data.data, { n: 5 });
  assert.equal(liveEvents[2].event, 'close');
  assert.equal(liveEvents[2].data.id, 'todos');

  ac.abort();
});

test('CLI voice/bin/canvas.mjs supports render, set-data, list and close and rejects patch or insecure token', async t => {
  const stateDir = makeTempStateDir(t);
  const { port } = await startTestCanvasServer(t, { stateDir });
  const env = { VOICE_SETTINGS_PATH: path.join(stateDir, 'settings.json'), VOICE_STATE_DIR: stateDir, PORT: String(port) };

  const htmlFile = path.join(stateDir, 'sample.html');
  writeFileSync(htmlFile, '<html><body><span data-bind="count">0</span></body></html>', 'utf8');

  const run = async (argv, stdinText = '') => {
    let out = '';
    let err = '';
    const code = await runCanvasCli({
      argv,
      env,
      stdin: Readable.from([stdinText]),
      stdout: { write: s => { out += s; } },
      stderr: { write: s => { err += s; } },
    });
    return { code, out, err };
  };

  // Render from file with --title and --pin
  const r1 = await run(['render', 'todos', htmlFile, '--title', 'Top 5 Todos', '--pin']);
  assert.equal(r1.code, 0, r1.err);
  assert.equal(JSON.parse(r1.out).canvas.pinned, true);

  // set-data from stdin (-)
  const r2 = await run(['set-data', 'todos', '-'], '{"count":5}');
  assert.equal(r2.code, 0, r2.err);
  assert.deepEqual(JSON.parse(r2.out).canvas.data, { count: 5 });

  // list
  const r3 = await run(['list']);
  assert.equal(r3.code, 0, r3.err);
  assert.match(r3.out, /^todos\tTop 5 Todos \[pinned\]\n$/);

  // close
  const r4 = await run(['close', 'todos']);
  assert.equal(r4.code, 0, r4.err);
  assert.equal(JSON.parse(r4.out).closed, true);

  // patch is rejected (M3b, not M3a)
  const r5 = await run(['patch', 'todos', '#list', htmlFile]);
  assert.equal(r5.code, 1);
  assert.match(r5.err, /Unknown command: patch/);

  // Insecure token file mode fails closed
  chmodSync(canvasTokenPath(stateDir), 0o644);
  const r6 = await run(['list']);
  assert.equal(r6.code, 1);
  assert.match(r6.err, /Cannot load canvas token/);
});

test('createAppServer wires canvas routes in client mode, persists across restart, and disables them in responses mode', async t => {
  const stateDir = makeTempStateDir(t);
  const config = loadConfig({ PORT: '0', VOICE_MODE: 'client', VOICE_SETTINGS_PATH: path.join(stateDir, 'settings.json'), VOICE_STATE_DIR: stateDir });
  const server = createAppServer({ readManagedTerminalsImpl: async () => [], config, apiKey: 'obviously-fake-api-key', stateDir, log: () => {} });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const token = loadCanvasToken(canvasTokenPath(stateDir));
  assert.equal(statSync(canvasTokenPath(stateDir)).mode & 0o777, 0o600);

  const ac = new AbortController();
  const sseRes = await fetch(`${baseUrl}/api/canvas/events`, {
    headers: { Accept: 'text/event-stream' },
    signal: ac.signal,
  });
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body.getReader();
  const decoder = new TextDecoder();
  const firstChunk = decoder.decode((await reader.read()).value);
  assert.match(firstChunk, /event: snapshot/);

  const renderRes = await fetch(`${baseUrl}/internal/canvas/render`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'todos', title: 'Top 5', html: '<p data-bind="n">0</p>', pinned: true }),
  });
  assert.equal(renderRes.status, 200);

  const setDataRes = await fetch(`${baseUrl}/internal/canvas/set-data`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'todos', data: { n: 5 } }),
  });
  assert.equal(setDataRes.status, 200);

  const apiRes = await fetch(`${baseUrl}/api/canvas`);
  assert.equal(apiRes.status, 200);
  const apiJson = await apiRes.json();
  assert.equal(apiJson.canvases.length, 1);
  assert.deepEqual(apiJson.canvases[0].data, { n: 5 });

  // Clean shutdown closes active SSE streams without hanging
  ac.abort();
  await server.shutdown();
  await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });

  // Restarting server on the same stateDir restores persisted pinned canvas
  const server2 = createAppServer({ readManagedTerminalsImpl: async () => [], config, apiKey: 'obviously-fake-api-key', stateDir, log: () => {} });
  server2.listen(0, '127.0.0.1');
  await once(server2, 'listening');
  t.after(async () => {
    await server2.shutdown();
    await new Promise(resolve => { server2.close(resolve); server2.closeAllConnections(); });
  });
  const baseUrl2 = `http://127.0.0.1:${server2.address().port}`;
  const restored = await (await fetch(`${baseUrl2}/api/canvas`)).json();
  assert.equal(restored.canvases.length, 1);
  assert.equal(restored.canvases[0].id, 'todos');
  assert.equal(restored.canvases[0].pinned, true);

  // Responses mode rejects /internal/canvas/* (403) and returns 404 on /api/canvas
  const respConfig = loadConfig({ PORT: '0', VOICE_MODE: 'responses', VOICE_SETTINGS_PATH: path.join(stateDir, 'settings.json'), VOICE_STATE_DIR: stateDir });
  const respServer = createAppServer({ readManagedTerminalsImpl: async () => [], config: respConfig, apiKey: 'obviously-fake-api-key', stateDir, log: () => {} });
  respServer.listen(0, '127.0.0.1');
  await once(respServer, 'listening');
  t.after(async () => {
    await respServer.shutdown();
    await new Promise(resolve => { respServer.close(resolve); respServer.closeAllConnections(); });
  });
  const respBase = `http://127.0.0.1:${respServer.address().port}`;
  assert.equal((await fetch(`${respBase}/internal/canvas/render`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } })).status, 403);
  assert.equal((await fetch(`${respBase}/api/canvas`)).status, 404);
});
