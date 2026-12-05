import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { authorizeClientRequest } from '../src/auth.ts';
import { loadConfig } from '../src/config.mjs';
import { createAppServer } from '../src/server.mjs';
import {
  authorizeInternalCanvas,
  CANVAS_TTL_MS,
  CanvasStore,
  canvasStatePath,
  canvasTokenPath,
  countWalkthroughRadios,
  createCanvasHandler,
  ensureCanvasToken,
  loadCanvasToken,
  MAX_MANIFEST_BYTES,
  MAX_MANIFEST_PAGES,
  MAX_OPEN_CANVASES,
  MAX_RENDER_HTML_BYTES,
  MAX_SET_DATA_BYTES,
  validateManifest,
} from '../src/canvas.mjs';
import { candidateClaudeSettingsPaths, extractCommandEnvVar, parseCanvasArgs, runCanvasCli, verifyCanvasWaitDeliveryPath } from '../bin/canvas.mjs';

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

// Model a connected desktop's trusted open inventory for store-level navigation fixtures.
function openFixtureCanvases(store, ids) {
  const viewId = store.registerView();
  store.updateOpenCanvases({ viewId, canvases: ids.map(id => ({ id, htmlRevision: store.get(id).htmlRevision })) });
  return viewId;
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
  assert.equal(liveEvents[0].data.canvas.instanceId, apiList.canvases[0].instanceId);
  assert.equal(liveEvents[1].data.instanceId, apiList.canvases[0].instanceId);
  assert.equal(liveEvents[1].data.revision, apiList.canvases[0].revision);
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

  // POST /api/canvas/state through createAppServer enforces Origin and updates server state
  const badStateRes = await fetch(`${baseUrl}/api/canvas/state`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'todos', htmlRevision: 1, page: null }),
  });
  assert.equal(badStateRes.status, 403);
  const okStateRes = await fetch(`${baseUrl}/api/canvas/state`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: baseUrl },
    body: JSON.stringify({ id: 'todos', htmlRevision: 1, page: null }),
  });
  assert.equal(okStateRes.status, 200);
  assert.equal((await okStateRes.json()).state.activeCanvasId, 'todos');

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
  assert.equal((await fetch(`${respBase}/api/canvas/state`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: respBase },
    body: JSON.stringify({ id: null }),
  })).status, 404);
});

function makeManifest(pageCount = 2, overrides = {}) {
  const pages = Array.from({ length: pageCount }, (_, i) => ({
    index: i + 1,
    slug: `0${i + 1}-page-${i + 1}`,
    title: `Page ${i + 1} Title`,
    narration: i === 0 ? 'Overview narration text.' : '',
    facts: [`Fact ${i + 1}a`, `Fact ${i + 1}b`],
  }));
  return {
    version: 1,
    kind: 'walkthrough',
    pages,
    ...overrides,
  };
}

function makePaginatedHtml(pageCount) {
  const radios = Array.from({ length: pageCount }, (_, i) => (
    `<input class="pg-r" type="radio" name="p" id="p${i + 1}" data-title="Page ${i + 1}" aria-label="Page ${i + 1}"${i === 0 ? ' checked' : ''}>`
  )).join('\n');
  return `<!DOCTYPE html><html><body>${radios}<main></main><script>var s='<input class="pg-r" type="radio">';</script></body></html>`;
}

test('validateManifest and countWalkthroughRadios enforce schema, size, and radio-count invariants', () => {
  // Radio counting ignores scripts, styles, comments, non-radios, and spoofed attribute values
  const trickyHtml = [
    '<!-- <input class="pg-r" type="radio"> -->',
    '<style>/* <input class="pg-r" type="radio"> */</style>',
    '<script>const x = `<input class="pg-r" type="radio">`;</script>',
    '<input type="text" data-title="class=\'pg-r\' type=\'radio\'">',
    '<input class="pg-r" type="checkbox">',
    '<input class="pg-r-extra" type="radio">',
    '<input class="pg-r" type="radio" name="p" id="p1" checked>',
    '<input type="radio" class="extra pg-r" name="p" id="p2" />',
    '<INPUT TYPE=radio CLASS=pg-r NAME=p ID=p3>',
  ].join('\n');
  assert.equal(countWalkthroughRadios(trickyHtml), 3);
  assert.equal(countWalkthroughRadios('<p>no radios</p>'), 0);

  // S1 regression: malformed 256 KiB HTML with unterminated/long openers must scan linearly (< 100 ms each)
  for (const [label, hostile] of [
    ['<input ', '<input '.repeat(Math.ceil(MAX_RENDER_HTML_BYTES / 7)).slice(0, MAX_RENDER_HTML_BYTES)],
    ['<input ...>', `${'<input '.repeat(Math.ceil(MAX_RENDER_HTML_BYTES / 7)).slice(0, MAX_RENDER_HTML_BYTES - 1)}>`],
    ['<!--', '<!--'.repeat(Math.ceil(MAX_RENDER_HTML_BYTES / 4)).slice(0, MAX_RENDER_HTML_BYTES)],
    ['<script>', '<script>'.repeat(Math.ceil(MAX_RENDER_HTML_BYTES / 8)).slice(0, MAX_RENDER_HTML_BYTES)],
    ['<style>', '<style>'.repeat(Math.ceil(MAX_RENDER_HTML_BYTES / 7)).slice(0, MAX_RENDER_HTML_BYTES)],
  ]) {
    const start = performance.now();
    assert.equal(countWalkthroughRadios(hostile), 0);
    const elapsedMs = performance.now() - start;
    assert.ok(elapsedMs < 100, `countWalkthroughRadios(${label}) took ${elapsedMs.toFixed(1)} ms`);
  }

  // Valid manifest with optional title, empty narration, and empty facts
  const valid = validateManifest({
    version: 1,
    kind: 'walkthrough',
    title: '  My Walkthrough  ',
    pages: [
      { index: 1, slug: '01-intro.html', title: ' Intro ', narration: '  Hello\nworld  ', facts: [' Fact 1 '] },
      { index: 2, slug: '02-end', title: 'End', narration: '', facts: [] },
    ],
  }, makePaginatedHtml(2));
  assert.equal(valid.title, 'My Walkthrough');
  assert.equal(valid.pages[0].title, 'Intro');
  assert.equal(valid.pages[0].narration, 'Hello\nworld');
  assert.deepEqual(valid.pages[0].facts, ['Fact 1']);
  assert.equal(valid.pages[1].narration, '');
  assert.deepEqual(valid.pages[1].facts, []);

  // HTML without .pg-r radios accepts any valid page count
  assert.equal(validateManifest(makeManifest(3), '<div>custom view</div>').pages.length, 3);

  // Mismatched radio count rejected with 400
  assert.throws(
    () => validateManifest(makeManifest(2), makePaginatedHtml(3)),
    err => err.status === 400 && /does not match HTML radio count/.test(err.message),
  );
  assert.throws(
    () => validateManifest(makeManifest(3), makePaginatedHtml(2)),
    err => err.status === 400 && /does not match HTML radio count/.test(err.message),
  );

  // Oversized manifest (> 64 KiB) rejected with 413
  const oversized = makeManifest(1);
  oversized.pages[0].narration = 'x'.repeat(MAX_MANIFEST_BYTES);
  assert.throws(() => validateManifest(oversized), err => err.status === 413);

  // Malformed manifests rejected with 400
  const malformedCases = [
    undefined,
    null,
    'not-an-object',
    [],
    {},
    makeManifest(1, { version: 2 }),
    makeManifest(1, { version: '1' }),
    makeManifest(1, { kind: 'slides' }),
    makeManifest(1, { extra: true }),
    makeManifest(1, { title: '' }),
    makeManifest(1, { title: 'bad\x07title' }),
    makeManifest(1, { title: 'x'.repeat(121) }),
    makeManifest(1, { title: 42 }),
    makeManifest(0),
    makeManifest(MAX_MANIFEST_PAGES + 1),
    { version: 1, kind: 'walkthrough', pages: [null] },
    { version: 1, kind: 'walkthrough', pages: [{ index: 0, slug: 'a', title: 'A', narration: '', facts: [] }] },
    {
      version: 1,
      kind: 'walkthrough',
      pages: [
        { index: 1, slug: 'a', title: 'A', narration: '', facts: [] },
        { index: 3, slug: 'b', title: 'B', narration: '', facts: [] },
      ],
    },
    { version: 1, kind: 'walkthrough', pages: [{ index: 1, slug: 'a', title: 'A', narration: '', facts: [], extra: 1 }] },
    { version: 1, kind: 'walkthrough', pages: [{ index: 1, slug: '', title: 'A', narration: '', facts: [] }] },
    { version: 1, kind: 'walkthrough', pages: [{ index: 1, slug: '../escape', title: 'A', narration: '', facts: [] }] },
    { version: 1, kind: 'walkthrough', pages: [{ index: 1, slug: 'a..b', title: 'A', narration: '', facts: [] }] },
    { version: 1, kind: 'walkthrough', pages: [{ index: 1, slug: 'has space', title: 'A', narration: '', facts: [] }] },
    { version: 1, kind: 'walkthrough', pages: [{ index: 1, slug: 'a', title: '   ', narration: '', facts: [] }] },
    { version: 1, kind: 'walkthrough', pages: [{ index: 1, slug: 'a', title: 'bad\ntitle', narration: '', facts: [] }] },
    { version: 1, kind: 'walkthrough', pages: [{ index: 1, slug: 'a', title: 'x'.repeat(201), narration: '', facts: [] }] },
    { version: 1, kind: 'walkthrough', pages: [{ index: 1, slug: 'a', title: 'A', narration: 123, facts: [] }] },
    { version: 1, kind: 'walkthrough', pages: [{ index: 1, slug: 'a', title: 'A', narration: 'bad\x00nul', facts: [] }] },
    { version: 1, kind: 'walkthrough', pages: [{ index: 1, slug: 'a', title: 'A', narration: '', facts: 'not-array' }] },
    { version: 1, kind: 'walkthrough', pages: [{ index: 1, slug: 'a', title: 'A', narration: '', facts: [123] }] },
    { version: 1, kind: 'walkthrough', pages: [{ index: 1, slug: 'a', title: 'A', narration: '', facts: ['   '] }] },
    { version: 1, kind: 'walkthrough', pages: [{ index: 1, slug: 'a', title: 'A', narration: '', facts: ['bad\x07fact'] }] },
  ];
  for (const bad of malformedCases) {
    assert.throws(() => validateManifest(bad), err => err.status === 400, `expected 400 for ${JSON.stringify(bad)}`);
  }
});

test('CanvasStore binds manifest to htmlRevision, clears on re-render, persists safely, and keeps manifest server-side', async t => {
  const stateDir = makeTempStateDir(t);
  const { baseUrl, token, store } = await startTestCanvasServer(t, {
    stateDir,
    rateLimit: { burst: 100, opsPerWindow: 100, windowMs: 1000 },
  });

  // Subscribe to SSE before rendering
  const ac = new AbortController();
  t.after(() => ac.abort());
  const sseRes = await fetch(`${baseUrl}/api/canvas/events`, {
    headers: { Accept: 'text/event-stream' },
    signal: ac.signal,
  });
  const reader = sseRes.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  async function nextEvent() {
    while (true) {
      const sep = buf.indexOf('\n\n');
      if (sep !== -1) {
        const block = buf.slice(0, sep);
        buf = buf.slice(sep + 2);
        const ev = block.split('\n').find(l => l.startsWith('event: '));
        const da = block.split('\n').find(l => l.startsWith('data: '));
        if (ev && da) return { event: ev.slice(7), data: JSON.parse(da.slice(6)) };
        continue;
      }
      const { done, value } = await reader.read();
      if (done) throw new Error('SSE closed early');
      buf += decoder.decode(value, { stream: true });
    }
  }
  assert.equal((await nextEvent()).event, 'snapshot');

  // Render with 3-page HTML and matching manifest
  const manifest3 = makeManifest(3, { title: 'Walkthrough 1' });
  const renderRes = await fetch(`${baseUrl}/internal/canvas/render`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'wt', title: 'Walkthrough', html: makePaginatedHtml(3), manifest: manifest3 }),
  });
  assert.equal(renderRes.status, 200);
  const renderBody = await renderRes.json();
  assert.equal(renderBody.canvas.hasManifest, true);
  assert.equal(renderBody.canvas.pageCount, 3);
  assert.equal('manifest' in renderBody.canvas, false, 'render response must not expose manifest');
  assert.equal('manifestHtmlRevision' in renderBody.canvas, false);

  // SSE render event exposes only hasManifest/pageCount, never manifest content
  const sseRender = await nextEvent();
  assert.equal(sseRender.event, 'render');
  assert.equal(sseRender.data.canvas.hasManifest, true);
  assert.equal(sseRender.data.canvas.pageCount, 3);
  assert.equal('manifest' in sseRender.data.canvas, false, 'SSE render must not leak manifest');

  // GET /api/canvas and GET /internal/canvas expose only hasManifest/pageCount
  const apiList = await (await fetch(`${baseUrl}/api/canvas`)).json();
  assert.equal(apiList.canvases[0].hasManifest, true);
  assert.equal(apiList.canvases[0].pageCount, 3);
  assert.equal('manifest' in apiList.canvases[0], false, '/api/canvas must not leak manifest');

  const internalList = await (await fetch(`${baseUrl}/internal/canvas`, {
    headers: { Authorization: `Bearer ${token}` },
  })).json();
  assert.equal(internalList.canvases[0].hasManifest, true);
  assert.equal(internalList.canvases[0].pageCount, 3);
  assert.equal('manifest' in internalList.canvases[0], false);

  // Server-side accessor returns defensive clone bound to htmlRevision 1
  const fetched = store.getManifest('wt');
  assert.equal(fetched.htmlRevision, 1);
  assert.equal(fetched.manifest.pages.length, 3);
  fetched.manifest.pages[0].title = 'MUTATED';
  assert.equal(store.getManifest('wt').manifest.pages[0].title, 'Page 1 Title');
  assert.equal(store.getManifest('wt', { htmlRevision: 1 }).htmlRevision, 1);
  assert.equal(store.getManifest('wt', { htmlRevision: 2 }), null);
  assert.equal(store.getManifest('invalid id'), null);
  assert.equal(store.getManifest('missing'), null);

  // setData preserves existing manifest bound to htmlRevision 1
  store.setData({ id: 'wt', data: { step: 1 } });
  assert.equal(store.get('wt').hasManifest, true);
  assert.equal(store.get('wt').pageCount, 3);
  assert.equal(store.getManifest('wt', { htmlRevision: 1 }).manifest.pages.length, 3);

  // Failed re-render (mismatched radio count) returns 400 and preserves previous manifest intact
  const badRes = await fetch(`${baseUrl}/internal/canvas/render`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'wt', html: makePaginatedHtml(4), manifest: manifest3 }),
  });
  assert.equal(badRes.status, 400);
  assert.equal(store.get('wt').htmlRevision, 1);
  assert.equal(store.getManifest('wt', { htmlRevision: 1 }).manifest.pages.length, 3);

  // Oversized manifest over HTTP returns 413
  const bigManifest = makeManifest(1);
  bigManifest.pages[0].narration = 'z'.repeat(MAX_MANIFEST_BYTES);
  const bigRes = await fetch(`${baseUrl}/internal/canvas/render`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'wt-big', html: '<p>big</p>', manifest: bigManifest }),
  });
  assert.equal(bigRes.status, 413);

  // Re-render with a new manifest binds to htmlRevision 2 and rejects stale htmlRevision 1 lookup
  const manifest2 = makeManifest(2, { title: 'Walkthrough 2' });
  const r2 = store.render({ id: 'wt', html: makePaginatedHtml(2), manifest: manifest2 });
  assert.equal(r2.canvas.htmlRevision, 2);
  assert.equal(r2.canvas.hasManifest, true);
  assert.equal(r2.canvas.pageCount, 2);
  assert.equal(store.getManifest('wt', { htmlRevision: 1 }), null, 'stale revision must not return manifest');
  assert.equal(store.getManifest('wt', { htmlRevision: 2 }).manifest.title, 'Walkthrough 2');

  // Persistence survives restart with matching htmlRevision
  const reloaded = new CanvasStore({ stateDir });
  assert.equal(reloaded.get('wt').hasManifest, true);
  assert.equal(reloaded.get('wt').pageCount, 2);
  assert.equal(reloaded.getManifest('wt', { htmlRevision: 2 }).manifest.title, 'Walkthrough 2');

  // Tampered disk state with stale manifestHtmlRevision drops the stale manifest on reload
  const stateFile = canvasStatePath(stateDir);
  const persisted = JSON.parse(readFileSync(stateFile, 'utf8'));
  persisted.canvases[0].manifestHtmlRevision = 1; // stale vs htmlRevision 2
  writeFileSync(stateFile, JSON.stringify(persisted), { mode: 0o600 });
  const reloadedStale = new CanvasStore({ stateDir });
  assert.equal(reloadedStale.get('wt').hasManifest, false);
  assert.equal(reloadedStale.get('wt').pageCount, 0);
  assert.equal(reloadedStale.getManifest('wt'), null);

  // Tampered disk state with corrupt manifest at current htmlRevision drops the manifest on reload
  const persistedCorrupt = JSON.parse(readFileSync(stateFile, 'utf8'));
  persistedCorrupt.canvases[0].manifest = { version: 1, kind: 'walkthrough', pages: [] };
  persistedCorrupt.canvases[0].manifestHtmlRevision = 2;
  writeFileSync(stateFile, JSON.stringify(persistedCorrupt), { mode: 0o600 });
  const reloadedCorrupt = new CanvasStore({ stateDir });
  assert.equal(reloadedCorrupt.get('wt').hasManifest, false);
  assert.equal(reloadedCorrupt.getManifest('wt'), null);

  // Legacy persisted canvas without manifest fields loads cleanly
  const persistedLegacy = JSON.parse(readFileSync(stateFile, 'utf8'));
  delete persistedLegacy.canvases[0].manifest;
  delete persistedLegacy.canvases[0].manifestHtmlRevision;
  writeFileSync(stateFile, JSON.stringify(persistedLegacy), { mode: 0o600 });
  const reloadedLegacy = new CanvasStore({ stateDir });
  assert.equal(reloadedLegacy.get('wt').hasManifest, false);
  assert.equal(reloadedLegacy.get('wt').pageCount, 0);
  assert.equal(reloadedLegacy.getManifest('wt'), null);

  // Re-render without manifest clears prior manifest
  const r3 = store.render({ id: 'wt', html: '<p>plain canvas now</p>' });
  assert.equal(r3.canvas.htmlRevision, 3);
  assert.equal(r3.canvas.hasManifest, false);
  assert.equal(r3.canvas.pageCount, 0);
  assert.equal(store.getManifest('wt'), null);
  assert.equal(store.getManifest('wt', { htmlRevision: 2 }), null);

  ac.abort();
});

test('CLI voice/bin/canvas.mjs supports --manifest on render and rejects bad manifest inputs', async t => {
  const stateDir = makeTempStateDir(t);
  const { port, store } = await startTestCanvasServer(t, {
    stateDir,
    rateLimit: { burst: 100, opsPerWindow: 100, windowMs: 1000 },
  });
  const env = { VOICE_SETTINGS_PATH: path.join(stateDir, 'settings.json'), VOICE_STATE_DIR: stateDir, PORT: String(port) };

  const htmlFile = path.join(stateDir, 'walkthrough.html');
  const manifestFile = path.join(stateDir, 'walkthrough.json');
  const badJsonFile = path.join(stateDir, 'bad.json');
  const mismatchManifestFile = path.join(stateDir, 'mismatch.json');
  const hugeManifestFile = path.join(stateDir, 'huge.json');

  writeFileSync(htmlFile, makePaginatedHtml(2), 'utf8');
  writeFileSync(manifestFile, JSON.stringify(makeManifest(2, { title: 'CLI Deck' })), 'utf8');
  writeFileSync(badJsonFile, '{not valid json', 'utf8');
  writeFileSync(mismatchManifestFile, JSON.stringify(makeManifest(3)), 'utf8');
  writeFileSync(hugeManifestFile, JSON.stringify({
    ...makeManifest(1),
    pages: [{ index: 1, slug: 'p1', title: 'Big', narration: 'x'.repeat(MAX_MANIFEST_BYTES), facts: [] }],
  }), 'utf8');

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

  // --manifest <file>
  const r1 = await run(['render', 'deck', htmlFile, '--manifest', manifestFile]);
  assert.equal(r1.code, 0, r1.err);
  const body1 = JSON.parse(r1.out);
  assert.equal(body1.canvas.hasManifest, true);
  assert.equal(body1.canvas.pageCount, 2);
  assert.equal('manifest' in body1.canvas, false);
  assert.equal(store.getManifest('deck').manifest.title, 'CLI Deck');

  // --manifest=<file>
  const r2 = await run(['render', 'deck', htmlFile, `--manifest=${manifestFile}`]);
  assert.equal(r2.code, 0, r2.err);
  assert.equal(JSON.parse(r2.out).canvas.htmlRevision, 2);

  // Re-render without --manifest clears prior manifest
  const r3 = await run(['render', 'deck', htmlFile]);
  assert.equal(r3.code, 0, r3.err);
  assert.equal(JSON.parse(r3.out).canvas.hasManifest, false);
  assert.equal(store.getManifest('deck'), null);

  // Invalid JSON manifest rejected before request
  const r4 = await run(['render', 'deck', htmlFile, '--manifest', badJsonFile]);
  assert.equal(r4.code, 1);
  assert.match(r4.err, /manifest input must be valid JSON/);

  // Oversized manifest rejected locally by bounded reader / compacted byte check
  const r5 = await run(['render', 'deck', htmlFile, '--manifest', hugeManifestFile]);
  assert.equal(r5.code, 1);
  assert.match(r5.err, /exceeds .* byte limit/);

  // S2 regression: pretty-printed manifest > 64 KiB raw but <= 64 KiB compact succeeds
  const prettyManifestFile = path.join(stateDir, 'pretty.json');
  const prettyPayload = makeManifest(2);
  prettyPayload.pages[0].narration = 'a'.repeat(58 * 1024);
  const prettyText = `${' '.repeat(12 * 1024)}${JSON.stringify(prettyPayload, null, 2)}`;
  assert.ok(Buffer.byteLength(prettyText, 'utf8') > MAX_MANIFEST_BYTES);
  assert.ok(Buffer.byteLength(JSON.stringify(prettyPayload), 'utf8') <= MAX_MANIFEST_BYTES);
  writeFileSync(prettyManifestFile, prettyText, 'utf8');
  const rPretty = await run(['render', 'deck-pretty', htmlFile, '--manifest', prettyManifestFile]);
  assert.equal(rPretty.code, 0, rPretty.err);
  assert.equal(JSON.parse(rPretty.out).canvas.hasManifest, true);

  // Mismatched page count rejected by server (400)
  const r6 = await run(['render', 'deck', htmlFile, '--manifest', mismatchManifestFile]);
  assert.equal(r6.code, 1);
  assert.match(r6.err, /Error \(400\)/);

  // Arg parsing edge cases
  assert.throws(() => parseCanvasArgs(['render', 'deck', htmlFile, '--manifest']), /--manifest requires a value/);
  assert.throws(() => parseCanvasArgs(['render', 'deck', htmlFile, '--manifest=']), /--manifest requires a value/);
  assert.throws(() => parseCanvasArgs(['render', 'deck', '-', '--manifest', '-']), /Cannot read both HTML and manifest from stdin/);
});

test('POST /api/canvas/state enforces Origin, bounds, stale revisions, dedicated rate limit, and lifecycle updates', async t => {
  const stateDir = makeTempStateDir(t);
  let clock = 1_700_000_000_000;
  const { baseUrl, store } = await startTestCanvasServer(t, {
    stateDir,
    now: () => clock,
    rateLimit: { burst: 20, opsPerWindow: 10, windowMs: 10_000 },
  });

  const observed = [];
  const unsubscribe = store.subscribeState(state => observed.push(state));
  t.after(unsubscribe);

  store.render({ id: 'wt', html: makePaginatedHtml(4), manifest: makeManifest(4) });
  store.render({ id: 'plain', html: '<p>plain</p>' });

  const postState = (body, headers = {}) => fetch(`${baseUrl}/api/canvas/state`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: baseUrl, ...headers },
    body: JSON.stringify(body),
  });

  // Missing or bad Origin -> 403
  const noOrigin = await fetch(`${baseUrl}/api/canvas/state`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'wt', htmlRevision: 1, page: 2 }),
  });
  assert.equal(noOrigin.status, 403);
  assert.equal((await postState({ id: 'wt', htmlRevision: 1, page: 2 }, { Origin: 'https://evil.example' })).status, 403);

  // Wrong method -> 405
  const wrongMethod = await fetch(`${baseUrl}/api/canvas/state`);
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get('allow'), 'POST');

  // Oversized payload (> 2 KiB) -> 413
  const oversized = await postState({ id: 'wt', htmlRevision: 1, page: 1, extra: 'x'.repeat(3000) });
  assert.equal(oversized.status, 413);

  // Invalid payloads -> 400; missing canvas -> 404
  for (const bad of [
    { id: 'wt', htmlRevision: 1, page: 2, extra: 'drop' },
    { id: 'wt', htmlRevision: 1, page: '2' },
    { id: 'wt', htmlRevision: 1, page: 5 },
    { id: 'wt', htmlRevision: 0, page: 1 },
    { id: 'wt', htmlRevision: 1, page: 1, navSeq: -1 },
    { id: 'wt', htmlRevision: 1, page: 1, autoNarrate: 'yes' },
    { id: 'plain', htmlRevision: 1, page: 1 },
    { id: null, htmlRevision: 1, page: null },
  ]) {
    const res = await postState(bad);
    assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(bad)}`);
  }
  assert.equal((await postState({ id: 'missing', htmlRevision: 1, page: null })).status, 404);

  // Valid walkthrough page update
  openFixtureCanvases(store, ['wt']);
  const { navigation } = store.navigate({ id: 'wt', page: 3 });
  const ok1 = await postState({ id: 'wt', htmlRevision: 1, page: 3, navSeq: navigation.navSeq, autoNarrate: false });
  assert.equal(ok1.status, 200);
  const body1 = await ok1.json();
  assert.equal(body1.ignored, false);
  assert.deepEqual(body1.state, {
    activeCanvasId: 'wt',
    htmlRevision: 1,
    page: 3,
    navSeq: navigation.navSeq,
    autoNarrate: false,
    updatedAtMs: clock,
  });
  assert.equal(observed.at(-1).page, 3);

  // Stale htmlRevision returns 200 { ignored: true } without mutating state
  const stale = await postState({ id: 'wt', htmlRevision: 99, page: 1 });
  assert.equal(stale.status, 200);
  const staleBody = await stale.json();
  assert.equal(staleBody.ignored, true);
  assert.equal(store.getUiState().page, 3);

  // Tab switch to plain canvas (page: null) and collapse (id: null)
  const sw = await postState({ id: 'plain', htmlRevision: 1, page: null, navSeq: null, autoNarrate: false });
  assert.equal(sw.status, 200);
  assert.equal(store.getUiState().activeCanvasId, 'plain');
  assert.equal(store.getUiState().page, null);

  const cleared = await postState({ id: null, htmlRevision: null, page: null, navSeq: null, autoNarrate: false });
  assert.equal(cleared.status, 200);
  assert.equal(store.getUiState().activeCanvasId, null);

  // Re-render and close of active canvas keep server uiState consistent
  await postState({ id: 'wt', htmlRevision: 1, page: 2 });
  clock += 10_000; // refill bucket
  store.render({ id: 'wt', html: makePaginatedHtml(4), manifest: makeManifest(4) });
  assert.equal(store.getUiState().activeCanvasId, 'wt');
  assert.equal(store.getUiState().htmlRevision, 2);
  assert.equal(store.getUiState().page, null);
  store.close({ id: 'wt' });
  assert.equal(store.getUiState().activeCanvasId, null);

  // TTL expiration of active canvas clears uiState
  clock += 10_000;
  store.render({ id: 'exp', html: makePaginatedHtml(2), manifest: makeManifest(2) });
  await postState({ id: 'exp', htmlRevision: 1, page: 1 });
  assert.equal(store.getUiState().activeCanvasId, 'exp');
  clock += CANVAS_TTL_MS + 1;
  store.pruneExpired();
  assert.equal(store.getUiState().activeCanvasId, null);

  // S1 regression: /api/canvas/state uses its own TokenBucket independent of agent render/set-data/close
  clock += 60_000;
  store.render({ id: 'rl', html: makePaginatedHtml(2), manifest: makeManifest(2) });
  let limited = null;
  for (let i = 0; i < 25; i++) {
    const res = await postState({ id: 'rl', htmlRevision: 1, page: (i % 2) + 1 });
    if (res.status === 429) {
      limited = res;
      break;
    }
    assert.equal(res.status, 200);
  }
  assert.ok(limited, 'POST /api/canvas/state must enforce its own stateRateLimiter');
  assert.ok(Number(limited.headers.get('retry-after')) >= 1);
  // Agent writes (render / set-data) must NOT be starved by an exhausted state bucket
  assert.equal(store.setData({ id: 'rl', data: { ok: true } }).canvas.dataRevision, 1);
  assert.equal(store.render({ id: 'rl-agent', html: '<p>agent ok</p>' }).canvas.id, 'rl-agent');

  // Conversely, exhausting the agent write bucket must NOT starve POST /api/canvas/state
  clock += 60_000;
  for (let i = 0; i < 20; i++) store.setData({ id: 'rl', data: { i } });
  assert.throws(() => store.setData({ id: 'rl', data: { overflow: true } }), err => err.status === 429);
  const stateStillOk = await postState({ id: 'rl', htmlRevision: 1, page: 2 });
  assert.equal(stateStillOk.status, 200);
});


test('canvas navigate CLI and token route deliver bounded sequenced SSE commands with frame acknowledgments', async t => {
  const stateDir = makeTempStateDir(t);
  const { store, baseUrl, token, port } = await startTestCanvasServer(t, { stateDir, rateLimit: { burst: 100 } });
  store.render({ id: 'deck', html: makePaginatedHtml(3), manifest: makeManifest(3) });
  store.render({ id: 'plain', html: '<p>Plain</p>' });
  openFixtureCanvases(store, ['deck']);
  const post = (body, headers = {}) => fetch(`${baseUrl}/internal/canvas/navigate`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...headers }, body: JSON.stringify(body),
  });
  assert.equal((await post({ id: 'deck', page: 2 }, { Authorization: 'Bearer wrong' })).status, 403);
  assert.equal((await post({ id: 'deck', page: 2 }, { 'X-Forwarded-For': '127.0.0.1' })).status, 403);
  assert.equal((await fetch(`${baseUrl}/internal/canvas/navigate`, { headers: { Authorization: `Bearer ${token}` } })).status, 405);
  for (const body of [null, [], {}, { id: 'deck', page: '2' }, { id: 'deck', page: 0 }, { id: 'deck', page: 4 },
    { id: 'deck', page: 1.5 }, { id: 'deck', page: 201 }, { id: 'deck', page: 2, text: 'untrusted' }, { id: 'plain', page: 1 }]) {
    assert.equal((await post(body)).status, 400, JSON.stringify(body));
  }
  assert.equal((await post({ id: 'missing', page: 1 })).status, 404);
  assert.equal((await post({ id: 'deck', page: 1, text: 'x'.repeat(3000) })).status, 413);
  const controller = new AbortController();
  t.after(() => controller.abort());
  const response = await fetch(`${baseUrl}/api/canvas/events`, { signal: controller.signal });
  const reader = response.body.getReader();
  let buffer = '';
  async function event() {
    while (!buffer.includes('\n\n')) buffer += new TextDecoder().decode((await reader.read()).value);
    const end = buffer.indexOf('\n\n'), raw = buffer.slice(0, end); buffer = buffer.slice(end + 2);
    return { type: /^event: (.+)$/m.exec(raw)[1], data: JSON.parse(/^data: (.+)$/m.exec(raw)[1]) };
  }
  assert.equal((await event()).type, 'snapshot');
  let stdout = '', stderr = '';
  const code = await runCanvasCli({ argv: ['navigate', 'deck', '2'], env: { PORT: String(port), VOICE_STATE_DIR: stateDir },
    stdout: { write: text => { stdout += text; } }, stderr: { write: text => { stderr += text; } } });
  assert.equal(code, 0, stderr);
  const first = JSON.parse(stdout).navigation;
  assert.deepEqual(first, { id: 'deck', htmlRevision: 1, page: 2, navSeq: 1 });
  assert.deepEqual(await event(), { type: 'navigate', data: first });
  assert.equal(store.getUiState().page, null, 'command acceptance does not claim a frame painted');
  const second = (await (await post({ id: 'deck', page: 3 })).json()).navigation;
  assert.equal(second.navSeq, 2);
  assert.deepEqual(await event(), { type: 'navigate', data: second });
  assert.deepEqual(store.getPendingNavigations(), [second]);
  const observed = []; store.subscribeState(state => observed.push(state));
  const state = body => fetch(`${baseUrl}/api/canvas/state`, { method: 'POST', headers: { Origin: baseUrl, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...body, autoNarrate: false }) }).then(res => res.json());
  assert.equal((await state(first)).ignored, true, 'older sequence cannot roll back a newer command');
  assert.equal((await state({ ...second, page: 1 })).ignored, true, 'sequence and target page must both match');
  const ack = await state(second);
  assert.equal(ack.acknowledged, true);
  assert.equal(ack.state.page, 3);
  assert.equal((await state(second)).ignored, true, 'repeated delivery ack is idempotent');
  assert.equal(observed.length, 1);
  assert.deepEqual(store.getPendingNavigations(), []);
  await state({ id: 'deck', htmlRevision: 1, page: 1, navSeq: null });
  await state(second);
  assert.equal(store.getUiState().page, 1, 'a late duplicate ack cannot undo a manual page change');
  const next = (await (await post({ id: 'deck', page: 2 })).json()).navigation;
  await event();
  const reconnect = await fetch(`${baseUrl}/api/canvas/events`, { signal: controller.signal });
  const snapshot = await reconnect.body.getReader().read();
  assert.match(new TextDecoder().decode(snapshot.value), /"navigations":\[\{"id":"deck"/);
  store.render({ id: 'deck', html: makePaginatedHtml(3), manifest: makeManifest(3) });
  assert.equal((await state(next)).ignored, true);
  assert.deepEqual(store.getPendingNavigations(), [], 're-render invalidates pending navigation');
});

test('navigation sequence survives restart and pending commands clear on close, expiry and rate limits', t => {
  const stateDir = makeTempStateDir(t);
  let clock = 1000;
  const store = new CanvasStore({ stateDir, now: () => clock, rateLimit: { burst: 100 } });
  store.render({ id: 'deck', html: makePaginatedHtml(2), manifest: makeManifest(2) });
  openFixtureCanvases(store, ['deck']);
  assert.equal(store.navigate({ id: 'deck', page: 1 }).navigation.navSeq, 1);
  const restarted = new CanvasStore({ stateDir, now: () => clock, rateLimit: { burst: 100 } });
  assert.throws(() => restarted.navigate({ id: 'deck', page: 2 }), /Re-render/);
  openFixtureCanvases(restarted, ['deck']);
  assert.equal(restarted.navigate({ id: 'deck', page: 2 }).navigation.navSeq, 2);
  restarted.close({ id: 'deck' });
  assert.deepEqual(restarted.getPendingNavigations(), []);
  restarted.render({ id: 'deck', html: makePaginatedHtml(2), manifest: makeManifest(2) });
  openFixtureCanvases(restarted, ['deck']);
  restarted.navigate({ id: 'deck', page: 2 });
  clock += CANVAS_TTL_MS + 1;
  assert.deepEqual(restarted.list(), []);
  assert.deepEqual(restarted.getPendingNavigations(), []);
  restarted.render({ id: 'deck', html: makePaginatedHtml(2), manifest: makeManifest(2) });
  restarted.rateLimiter.tokens = 0;
  assert.throws(() => restarted.navigate({ id: 'deck', page: 1 }), error => error.status === 429);
});

test('canvas navigate CLI rejects malformed page numbers and extra arguments', () => {
  assert.deepEqual(parseCanvasArgs(['navigate', 'deck', '3']), { command: 'navigate', id: 'deck', page: 3 });
  for (const page of ['0', '-1', '2.5', '2e1', '01', ' 2', '201', 'Infinity', '9007199254740992']) {
    assert.throws(() => parseCanvasArgs(['navigate', 'deck', page]), /Page must be/);
  }
  assert.throws(() => parseCanvasArgs(['navigate', 'deck']), /Usage/);
  assert.throws(() => parseCanvasArgs(['navigate', 'deck', '2', 'extra']), /Usage/);
  assert.throws(() => parseCanvasArgs(['navigate', '../bad', '2']), /Invalid canvas id/);
});


test('navigation to another tab supersedes older pending delivery even across an SSE reconnect', t => {
  const store = new CanvasStore({ stateDir: makeTempStateDir(t) });
  for (const id of ['a', 'b']) store.render({ id, html: makePaginatedHtml(2), manifest: makeManifest(2) });
  openFixtureCanvases(store, ['a', 'b']);
  const older = store.navigate({ id: 'a', page: 2 }).navigation;
  const newer = store.navigate({ id: 'b', page: 1 }).navigation;
  assert.deepEqual(store.getPendingNavigations(), [newer]);
  assert.equal(store.updateState(older).ignored, true);
  assert.equal(store.updateState(newer).acknowledged, true);
  assert.deepEqual(store.getPendingNavigations(), [], 'reconnect cannot replay a superseded tab command');
  assert.equal(store.getUiState().activeCanvasId, 'b');
});


test('manual page/tab reports and a short delivery TTL retire abandoned commands before SSE reconnect', async t => {
  let clock = 1000;
  const { store, baseUrl } = await startTestCanvasServer(t, { stateDir: makeTempStateDir(t), now: () => clock });
  for (const id of ['a', 'b']) store.render({ id, html: makePaginatedHtml(3), manifest: makeManifest(3) });
  openFixtureCanvases(store, ['a', 'b']);
  const ackCoalescedAway = store.navigate({ id: 'a', page: 3 }).navigation;
  store.updateState({ id: 'a', htmlRevision: 1, page: 2, navSeq: null });
  assert.deepEqual(store.getPendingNavigations(), [], 'manual flip after an ack was coalesced retires the command');
  assert.equal(store.updateState(ackCoalescedAway).ignored, true);
  assert.equal(store.getUiState().page, 2);
  store.navigate({ id: 'a', page: 3 });
  store.updateState({ id: 'b', htmlRevision: 1, page: 2 });
  assert.deepEqual(store.getPendingNavigations(), [], 'manual switch to another tab retires the command');
  store.navigate({ id: 'a', page: 3 });
  store.updateState({ id: null });
  assert.deepEqual(store.getPendingNavigations(), [], 'collapse retires the command');
  const expired = store.navigate({ id: 'a', page: 3 }).navigation;
  clock += 2999;
  assert.equal(store.getPendingNavigations().length, 1);
  clock += 1;
  const abort = new AbortController(); t.after(() => abort.abort());
  const response = await fetch(`${baseUrl}/api/canvas/events`, { signal: abort.signal });
  const chunk = await response.body.getReader().read();
  assert.match(new TextDecoder().decode(chunk.value), /"navigations":\[\]/, 'new desktop must not receive expired navigation');
  assert.equal(store.updateState(expired).ignored, true, 'expired ack cannot change page state');
});


test('server and CLI reject never-opened or user-closed canvases until live re-render and connected view confirmation', async t => {
  const stateDir = makeTempStateDir(t);
  const { store, baseUrl, port, token } = await startTestCanvasServer(t, { stateDir, rateLimit: { burst: 100 } });
  for (const id of ['a', 'b']) store.render({ id, html: makePaginatedHtml(3), manifest: makeManifest(3) });
  const navigate = id => fetch(`${baseUrl}/internal/canvas/navigate`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ id, page: 2 }) });
  async function rejected(id) {
    const response = await navigate(id);
    assert.equal(response.status, id === 'missing' ? 404 : 409);
    assert.match((await response.json()).error, /Re-render/);
    let out = '', err = '';
    const code = await runCanvasCli({ argv: ['navigate', id, '2'], env: { PORT: String(port), VOICE_STATE_DIR: stateDir },
      stdout: { write: text => { out += text; } }, stderr: { write: text => { err += text; } } });
    assert.equal(code, 1); assert.equal(out, ''); assert.match(err, /Re-render/);
  }
  await rejected('a'); await rejected('missing');
  const abort = new AbortController(); t.after(() => abort.abort());
  const events = await fetch(`${baseUrl}/api/canvas/events`, { signal: abort.signal });
  const chunk = await events.body.getReader().read();
  const snapshot = JSON.parse(/^data: (.+)$/m.exec(new TextDecoder().decode(chunk.value))[1]);
  const viewId = snapshot.viewId;
  assert.match(viewId, /^[a-f0-9]{32}$/);
  await rejected('a'); // A stored snapshot alone never opens its records.
  const report = (canvases, headers = {}, extra = {}) => fetch(`${baseUrl}/api/canvas/open`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: baseUrl, ...headers }, body: JSON.stringify({ viewId, canvases, ...extra }) });
  const opened = [{ id: 'a', htmlRevision: 1 }];
  assert.equal((await report(opened, { Origin: 'https://wrong.example' })).status, 403);
  assert.equal((await fetch(`${baseUrl}/api/canvas/open`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ viewId, canvases: opened }) })).status, 403);
  assert.equal((await fetch(`${baseUrl}/api/canvas/open`)).status, 405);
  for (const canvases of [null, [null], [{ id: 'a', htmlRevision: '1' }], [{ id: 'a', htmlRevision: 1, html: '<p>drop</p>' }],
    [opened[0], opened[0]], Array(9).fill(opened[0])]) assert.equal((await report(canvases)).status, 400);
  assert.equal((await report(opened, {}, { extra: 'drop' })).status, 400);
  assert.equal((await report(opened, {}, { viewId: 'f'.repeat(32) })).status, 409);
  assert.equal((await report(opened)).status, 200);
  assert.equal((await navigate('a')).status, 200);
  await rejected('b');
  assert.equal((await report([])).status, 200); // UI close is a connected inventory change, not a server delete.
  await rejected('a');
  assert.equal(store.get('a').id, 'a', 'rejection keeps the stored canvas; navigation never reopens it');
  assert.deepEqual(store.getPendingNavigations(), []);
  store.render({ id: 'a', html: makePaginatedHtml(3), manifest: makeManifest(3) });
  // Stale revision claims cannot reopen a new render.
  assert.equal((await report(opened)).status, 200);
  await rejected('a');
  store.stateRateLimiter.tokens = 20; // Start the final lifecycle checks with a fresh state-report burst.
  assert.equal((await report([{ id: 'a', htmlRevision: 2 }])).status, 200);
  assert.equal((await navigate('a')).status, 200);
  abort.abort();
  for (let i = 0; i < 50 && store.views.has(viewId); i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(store.views.has(viewId), false, 'SSE disconnect revokes the open inventory');
  await rejected('a');
  assert.equal((await report([{ id: 'a', htmlRevision: 2 }])).status, 409, 'disconnected view IDs cannot re-register');
});

test('instance identity persists, migrates legacy records silently, and changes after removal', t => {
  const stateDir = makeTempStateDir(t);
  let now = 1_000;
  let store = new CanvasStore({ stateDir, now: () => now, ttlMs: 100, maxCanvases: 1 });
  const first = store.render({ id: 'board', html: '<p>One</p>' }).canvas;
  assert.match(first.instanceId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(store.render({ id: 'board', html: '<p>Two</p>' }).canvas.instanceId, first.instanceId);
  const events = [];
  store.subscribe(event => events.push(event));
  store.setData({ id: 'board', data: { n: 1 } });
  assert.equal(events[0].data.instanceId, first.instanceId);
  assert.equal(events[0].data.revision, 3);
  store = new CanvasStore({ stateDir, now: () => now });
  assert.equal(store.list()[0].instanceId, first.instanceId);
  const persisted = JSON.parse(readFileSync(canvasStatePath(stateDir), 'utf8'));
  delete persisted.canvases[0].instanceId;
  writeFileSync(canvasStatePath(stateDir), JSON.stringify(persisted), { mode: 0o600 });
  store = new CanvasStore({ stateDir, now: () => now, initialize: false, ttlMs: 100, maxCanvases: 1 });
  const migrationEvents = [];
  store.subscribe(event => migrationEvents.push(event));
  store.initialize();
  assert.deepEqual(migrationEvents, []);
  const migrated = store.get('board').instanceId;
  assert.notEqual(migrated, first.instanceId);
  assert.equal(new CanvasStore({ stateDir, now: () => now }).get('board').instanceId, migrated);
  store.close({ id: 'board' });
  const recreated = store.render({ id: 'board', html: '<p>New</p>' }).canvas;
  assert.notEqual(recreated.instanceId, migrated);
  now += 101;
  const expired = store.render({ id: 'board', html: '<p>After expiry</p>' }).canvas;
  assert.notEqual(expired.instanceId, recreated.instanceId);
  store.render({ id: 'other', html: '' }); // eviction also ends an instance
  assert.notEqual(store.render({ id: 'board', html: '' }).canvas.instanceId, expired.instanceId);
});

test('canvas CLI supports wait with delivery-path checks, CAS set-data flags, and render --data/--interactions', async t => {
  const stateDir = makeTempStateDir(t);
  const token = ensureCanvasToken(stateDir);
  const watcherDir = makeTempStateDir(t);
  writeFileSync(path.join(watcherDir, 'hook-token'), 'watcher-cli-token-123456\n', { mode: 0o600 });
  const hbPath = path.join(watcherDir, 'heartbeat');
  writeFileSync(hbPath, 'ok\n', { mode: 0o600 });
  const settingsPath = path.join(watcherDir, 'settings.json');
  writeFileSync(settingsPath, JSON.stringify({
    hooks: { PostToolUse: [{ hooks: [{ type: 'command', command: 'node voice/hooks/inject-voice-inbox.mjs' }] }] },
  }), { mode: 0o600 });

  // Verify verifyCanvasWaitDeliveryPath checks all prerequisites
  const goodEnv = {
    HC_TERMINAL_ID: 't9',
    ORCH_WATCH_HEARTBEAT_PATH: hbPath,
    ORCH_WATCH_STATE_DIR: watcherDir,
    ORCH_WATCH_PORT: '4792',
    CLAUDE_SETTINGS_PATH: settingsPath,
  };
  const goodExec = async () => ({ stdout: JSON.stringify({ address: 't9', state: 'live', status: { app: 'claude-code' } }) });
  assert.deepEqual(await verifyCanvasWaitDeliveryPath({ env: goodEnv, execImpl: goodExec, interactiveImpl: async () => 1234 }), { ok: true });
  // Subagent rejected
  assert.equal((await verifyCanvasWaitDeliveryPath({ env: { ...goodEnv, CLAUDE_AGENT_ID: 'sub-1' }, execImpl: goodExec, interactiveImpl: async () => 1234 })).reason, 'delivery_unavailable');
  // Wrong terminal / non-orch rejected
  assert.equal((await verifyCanvasWaitDeliveryPath({ env: { ...goodEnv, HC_TERMINAL_ID: 't2' }, execImpl: goodExec, interactiveImpl: async () => 1234 })).reason, 'delivery_unavailable');
  // Non-interactive Claude rejected
  assert.equal((await verifyCanvasWaitDeliveryPath({ env: goodEnv, execImpl: goodExec, interactiveImpl: async () => null })).reason, 'delivery_unavailable');
  // Missing/stale heartbeat rejected
  assert.equal((await verifyCanvasWaitDeliveryPath({ env: { ...goodEnv, ORCH_WATCH_HEARTBEAT_PATH: '' }, execImpl: goodExec, interactiveImpl: async () => 1234 })).reason, 'delivery_unavailable');
  assert.equal((await verifyCanvasWaitDeliveryPath({ env: goodEnv, execImpl: goodExec, interactiveImpl: async () => 1234, heartbeatStaleImpl: () => true })).reason, 'delivery_unavailable');
  // Missing watcher token rejected
  assert.equal((await verifyCanvasWaitDeliveryPath({ env: { ...goodEnv, ORCH_WATCH_STATE_DIR: makeTempStateDir(t) }, execImpl: goodExec, interactiveImpl: async () => 1234 })).reason, 'delivery_unavailable');
  // Missing PostToolUse hook config rejected
  const badSettings = path.join(watcherDir, 'bad-settings.json');
  writeFileSync(badSettings, JSON.stringify({ hooks: {} }), { mode: 0o600 });
  assert.equal((await verifyCanvasWaitDeliveryPath({ env: { ...goodEnv, CLAUDE_SETTINGS_PATH: badSettings }, execImpl: goodExec, interactiveImpl: async () => 1234 })).reason, 'delivery_unavailable');

  // Arg parsing validation
  assert.throws(() => parseCanvasArgs(['wait', 'chess', '--timeout', '26']));
  assert.throws(() => parseCanvasArgs(['set-data', 'chess', 'd.json', '--expected-data-revision', '-1']));
  assert.throws(() => parseCanvasArgs(['set-data', 'chess', 'd.json', '--instance-id', 'not-a-uuid']));
  const parsedWait = parseCanvasArgs(['wait', 'chess', '--timeout', '5', '--game-id', 'g-1']);
  assert.equal(parsedWait.command, 'wait');
  assert.equal(parsedWait.timeoutSec, 5);
  assert.equal(parsedWait.gameId, 'g-1');

  // Live local fixture server for CLI render + CAS set-data + wait
  const store = new CanvasStore({ stateDir });
  const handler = createCanvasHandler({
    store,
    canvasToken: token,
    actionSink: async () => ({ ok: true }),
    waitCooldownMs: 10,
    heartbeatMs: 0,
    authorizeClient: () => ({ ok: true }),
  });
  const server = http.createServer(async (req, res) => {
    if (!await handler.handleRequest(req, res, new URL(req.url, 'http://localhost').pathname)) {
      res.writeHead(404); res.end();
    }
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { handler.closeAllStreams(); server.close(); server.closeAllConnections(); });
  const port = server.address().port;

  const htmlFile = path.join(watcherDir, 'board.html');
  const dataFile = path.join(watcherDir, 'data.json');
  const interFile = path.join(watcherDir, 'inter.json');
  writeFileSync(htmlFile, '<p>Chess</p>');
  writeFileSync(dataFile, JSON.stringify({ gameId: 'g-cli', ply: 0, turn: 'w', playerSide: 'w' }));
  writeFileSync(interFile, JSON.stringify({ enabled: true, allowedTypes: ['chess.move'], mode: 'single_pending' }));

  const run = async (argv, extra = {}) => {
    let out = '', err = '';
    const code = await runCanvasCli({
      argv,
      env: { PORT: String(port), VOICE_STATE_DIR: stateDir, ...goodEnv, ...extra.env },
      stdout: { write: s => { out += s; } },
      stderr: { write: s => { err += s; } },
      execImpl: goodExec,
      interactiveImpl: async () => 1234,
      ...extra,
    });
    return { code, out, err };
  };

  // Render with --data and --interactions
  const rendered = await run(['render', 'chess', htmlFile, '--title', 'Chess', '--data', dataFile, '--interactions', interFile]);
  assert.equal(rendered.code, 0, rendered.err);
  const renderedJson = JSON.parse(rendered.out);
  const instanceId = renderedJson.canvas.instanceId;

  // CAS set-data succeeds with matching revision/instance and fails with 409 on stale revision
  writeFileSync(dataFile, JSON.stringify({ gameId: 'g-cli', ply: 0, turn: 'w', playerSide: 'w', note: 'ready' }));
  const casOk = await run(['set-data', 'chess', dataFile, '--expected-data-revision', '1', '--instance-id', instanceId]);
  assert.equal(casOk.code, 0, casOk.err);
  const casStale = await run(['set-data', 'chess', dataFile, '--expected-data-revision', '1', '--instance-id', instanceId]);
  assert.equal(casStale.code, 1);
  assert.match(casStale.err, /409/);

  // wait fails with delivery_unavailable when hook env missing (never reaches /internal/canvas/wait)
  const noDelivery = await run(['wait', 'chess', '--timeout', '1'], { env: { ORCH_WATCH_HEARTBEAT_PATH: '' } });
  assert.equal(noDelivery.code, 1);
  assert.match(noDelivery.err, /delivery_unavailable/);

  // wait succeeds with timeout when no action queued yet, returning ready:false without payload
  const waitTimeout = await run(['wait', 'chess', '--timeout=0.1', `--instance-id=${instanceId}`, '--game-id=g-cli', '--session-id=sess-cli', '--after-action-id=ca_00000000-0000-4000-8000-000000000001']);
  assert.equal(waitTimeout.code, 0, waitTimeout.err);
  const waitTimeoutJson = JSON.parse(waitTimeout.out);
  assert.equal(waitTimeoutJson.ready, false);
  assert.equal(waitTimeoutJson.status, 'timeout');

  // wait rejects missing canvas, disabled interactions, stale instance/game, and bad CLI flags
  assert.equal((await run(['wait', 'missing-canvas', '--timeout', '1'])).code, 1);
  assert.equal((await run(['wait', 'chess', '--timeout', '1', '--instance-id', '00000000-0000-4000-8000-000000000099'])).code, 1);
  assert.equal((await run(['wait', 'chess', '--timeout', '1', '--game-id', 'wrong-game'])).code, 1);
  store.render({ id: 'plain-cli', html: '<p>Plain</p>' });
  assert.equal((await run(['wait', 'plain-cli', '--timeout', '1'])).code, 1);
  assert.throws(() => parseCanvasArgs(['wait', 'chess', '--game-id', 'bad space']));
  assert.throws(() => parseCanvasArgs(['wait', 'chess', '--after-action-id', 'bad']));
  assert.throws(() => parseCanvasArgs(['wait', 'chess', '--session-id', 'bad space']));
  assert.throws(() => parseCanvasArgs(['wait', 'chess', '--unknown']));
  assert.throws(() => parseCanvasArgs(['set-data', 'chess', 'd.json', '--unknown']));
  assert.throws(() => parseCanvasArgs(['render', 'chess', '-', '--data', '-']));

  // B2: project-settings layout without ORCH_WATCH_HEARTBEAT_PATH or CLAUDE_SETTINGS_PATH in env
  const fakeHome = makeTempStateDir(t);
  const projectRoot = makeTempStateDir(t);
  const projectSubdir = path.join(projectRoot, 'nested', 'work');
  const projectClaudeDir = path.join(projectRoot, '.claude');
  const defaultWatcherDir = path.join(fakeHome, '.local', 'state', 'console-orch');
  const { mkdirSync } = await import('node:fs');
  mkdirSync(projectSubdir, { recursive: true });
  mkdirSync(projectClaudeDir, { recursive: true });
  mkdirSync(defaultWatcherDir, { recursive: true, mode: 0o700 });
  writeFileSync(path.join(defaultWatcherDir, 'hook-token'), 'default-watcher-token-123456\n', { mode: 0o600 });
  const projectHb = path.join(defaultWatcherDir, 'watcher-heartbeat.json');
  writeFileSync(projectHb, JSON.stringify({ updated_at_ms: Date.now() }), { mode: 0o600 });
  writeFileSync(path.join(projectClaudeDir, 'settings.json'), JSON.stringify({
    hooks: {
      PostToolUse: [{
        hooks: [{
          type: 'command',
          command: 'ORCH_WATCH_HEARTBEAT_PATH=~/.local/state/console-orch/watcher-heartbeat.json sh /opt/console/voice/hooks/inject-voice-inbox.sh',
        }],
      }],
    },
  }), { mode: 0o600 });

  assert.equal(
    extractCommandEnvVar('ORCH_WATCH_HEARTBEAT_PATH=~/.local/state/console-orch/watcher-heartbeat.json sh hook.sh', 'ORCH_WATCH_HEARTBEAT_PATH', fakeHome),
    projectHb,
  );
  assert.ok(candidateClaudeSettingsPaths({ env: {}, cwd: projectSubdir, homeDir: fakeHome }).includes(path.join(projectClaudeDir, 'settings.json')));

  // Neither ORCH_WATCH_HEARTBEAT_PATH nor CLAUDE_SETTINGS_PATH is set in env!
  const deployedVerify = await verifyCanvasWaitDeliveryPath({
    env: { HC_TERMINAL_ID: 't9', HOME: fakeHome },
    cwd: projectSubdir,
    homeDir: fakeHome,
    execImpl: goodExec,
    interactiveImpl: async () => 1234,
  });
  assert.deepEqual(deployedVerify, { ok: true });

  // Also works via settings.local.json with default watcher-heartbeat.json (no inline env var in hook command)
  const localProject = makeTempStateDir(t);
  mkdirSync(path.join(localProject, '.claude'), { recursive: true });
  writeFileSync(path.join(localProject, '.claude', 'settings.local.json'), JSON.stringify({
    hooks: { PostToolUse: [{ hooks: [{ type: 'command', command: 'sh /opt/console/voice/hooks/inject-voice-inbox.sh' }] }] },
  }), { mode: 0o600 });
  const localVerify = await verifyCanvasWaitDeliveryPath({
    env: { HC_TERMINAL_ID: 't9', HOME: fakeHome },
    cwd: localProject,
    homeDir: fakeHome,
    execImpl: goodExec,
    interactiveImpl: async () => 1234,
  });
  assert.deepEqual(localVerify, { ok: true });

  // Full CLI wait succeeds with NO injected ORCH_WATCH_HEARTBEAT_PATH / CLAUDE_SETTINGS_PATH
  let waitOut = '', waitErr = '';
  const deployedWaitCode = await runCanvasCli({
    argv: ['wait', 'chess', '--timeout', '0.1', '--instance-id', instanceId, '--game-id', 'g-cli'],
    env: { PORT: String(port), VOICE_STATE_DIR: stateDir, HC_TERMINAL_ID: 't9', HOME: fakeHome },
    cwd: projectSubdir,
    homeDir: fakeHome,
    stdout: { write: s => { waitOut += s; } },
    stderr: { write: s => { waitErr += s; } },
    execImpl: goodExec,
    interactiveImpl: async () => 1234,
  });
  assert.equal(deployedWaitCode, 0, waitErr);
  assert.equal(JSON.parse(waitOut).status, 'timeout');

  // N1: CLAUDE_PROJECT_DIR locates project hooks even when cwd has moved outside the project
  const outsideCwd = makeTempStateDir(t);
  const outsideFail = await verifyCanvasWaitDeliveryPath({
    env: { HC_TERMINAL_ID: 't9', HOME: fakeHome },
    cwd: outsideCwd,
    homeDir: fakeHome,
    execImpl: goodExec,
    interactiveImpl: async () => 1234,
  });
  assert.equal(outsideFail.ok, false);
  const viaProjectDir = await verifyCanvasWaitDeliveryPath({
    env: { HC_TERMINAL_ID: 't9', HOME: fakeHome, CLAUDE_PROJECT_DIR: projectRoot },
    cwd: outsideCwd,
    homeDir: fakeHome,
    execImpl: goodExec,
    interactiveImpl: async () => 1234,
  });
  assert.deepEqual(viaProjectDir, { ok: true });
});
