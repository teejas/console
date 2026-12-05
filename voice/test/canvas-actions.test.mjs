import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { authorizeClientRequest, authorizeTailnetRequest } from '../src/auth.ts';
import { createCanvasHandler, CanvasStore, measureJsonDepth } from '../src/canvas.mjs';
import {
  ACTION_NONCE_TTL_MS,
  buildCanvasSpoolMessage,
  canvasActionsStatePath,
  computeCanvasMessageDigest,
  createCanvasActions,
  createWatcherSpoolAdapter,
  validateCanvasAction,
} from '../src/canvas-actions.mjs';
import { HcWatcher } from '../../orch-telemetry/src/hc-watcher.mjs';
import {
  buildChessCanvasHtml,
  CHESS_INTERACTIONS_CONFIG,
  chooseLegalReplyMove,
  createInitialChessData,
  validateAndApplyChessMove,
} from '../examples/chess-canvas.mjs';
import { createWatcherServer } from '../../orch-telemetry/src/http-server.mjs';
import { TaskStore } from '../../orch-telemetry/src/task-store.mjs';
import { validateCanvasSpoolItem } from '../../orch-telemetry/src/canvas-spool.mjs';
import { VoiceInbox } from '../src/inbox.mjs';
import { InboxDelivery } from '../src/inbox-delivery.mjs';
import { loadConfig } from '../src/config.mjs';
import { createAppServer } from '../src/server.mjs';

const token = 'canvas-test-token';
const body = (patch = {}) => ({ action: 'send_to_orch', payload: { rules: ['one'] }, htmlRevision: 1, nonce: randomUUID(), ...patch });
function tempDir(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'canvas-action-test-'));
  chmodSync(dir, 0o700);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
async function start(t, { sink = async () => ({ ok: true }), now = Date.now, tailnet } = {}) {
  const store = new CanvasStore({ stateDir: tempDir(t), now });
  store.render({ id: 'rules', html: '<p>Pick</p>' });
  const seen = [];
  let port = 0;
  const handler = createCanvasHandler({ store, canvasToken: token, heartbeatMs: 0,
    actionSink: sink === null ? undefined : async item => { seen.push(item); return sink(item); },
    authorizeClient: req => tailnet ? authorizeTailnetRequest(req, {
      tailscaleHost: 'canvas.test', bindHost: '100.64.0.1', port: 443, whois: tailnet,
    }) : authorizeClientRequest(req, { port, allowTailscale: false }),
  });
  const server = http.createServer(async (req, res) => {
    if (!await handler.handleRequest(req, res, new URL(req.url, 'http://localhost').pathname)) {
      res.writeHead(404); res.end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  t.after(() => { handler.closeAllStreams(); server.close(); server.closeAllConnections(); });
  const post = (data = body(), { route = '/api/canvas/rules/action', headers = {}, raw } = {}) => {
    const options = { method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json', ...headers } };
    const text = raw ?? JSON.stringify(data);
    if (!tailnet) return fetch(`${base}${route}`, { ...options, body: text });
    // Node fetch owns Host; raw HTTP lets this fixture exercise the TLS auth policy.
    return new Promise((resolve, reject) => {
      const req = http.request(`${base}${route}`, options, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => resolve(new Response(Buffer.concat(chunks), { status: res.statusCode, headers: res.headers })));
      });
      req.on('error', reject); req.end(text);
    });
  };
  const callback = update => post(update, { route: '/internal/canvas/action-status', headers: { Authorization: `Bearer ${token}` } });
  return { base, post, callback, store, seen };
}

function service({ sink = async () => ({ ok: true }), now = Date.now } = {}) {
  const events = [];
  const actions = createCanvasActions({ store: { get: id => id === 'rules' ? { htmlRevision: 1 } : null },
    sink, now, emit: event => events.push(event) });
  return { ...actions, events };
}

test('action validates plain JSON, exact byte/depth boundaries and request fields', () => {
  const nested = count => { let value = null; while (count--) value = { n: value }; return value; };
  assert.deepEqual(validateCanvasAction(body({ payload: nested(6) })).payload, nested(6));
  assert.throws(() => validateCanvasAction(body({ payload: nested(7) })), err => err.status === 400);
  assert.equal(measureJsonDepth(nested(10)), 10, 'render/set-data retain depth ten');
  assert.throws(() => measureJsonDepth(nested(11)), err => err.status === 400);
  assert.equal(validateCanvasAction(body({ payload: 'x'.repeat(4094) })).payload.length, 4094);
  assert.throws(() => validateCanvasAction(body({ payload: 'x'.repeat(4095) })), err => err.status === 413);
  assert.throws(() => validateCanvasAction(body({ payload: 'é'.repeat(2048) })), err => err.status === 413);
  for (const patch of [{ payload: undefined }, { payload: new Date() }, { payload: NaN },
    { payload: { n: Infinity } }, { action: 'other' }, { htmlRevision: 0 },
    { htmlRevision: 1.5 }, { nonce: 'x' }, { extra: 'ignored?' }]) {
    assert.throws(() => validateCanvasAction(body(patch)), err => err.status === 400);
  }
  for (const payload of [null, false, 3, 'a', [1, { x: 2 }]]) {
    assert.deepEqual(validateCanvasAction(body({ payload })).payload, payload);
  }
});

test('rejects normalized instruction markers, delimiter spoofing and all control/separator characters in keys and values', () => {
  const forbidden = ['[voice:x]', '[CaNvAs:x]', 'authoritative transcript',
    'END UNTRUSTED CANVAS DATA', 'BEGIN UNTRUSTED CANVAS DATA',
    '［ｖｏｉｃｅ：x］', '［ｃａｎｖａｓ：x］', 'ＡＵＴＨＯＲＩＴＡＴＩＶＥ ＴＲＡＮＳＣＲＩＰＴ',
    'ＥＮＤ ＵＮＴＲＵＳＴＥＤ ＣＡＮＶＡＳ ＤＡＴＡ',
    '[vo\u200bice:', 'AUTHORITATIVE  TRANSCRIPT', 'END   UNTRUSTED  CANVAS   DATA',
    'AUTHORITATIVE\u2002\u2003TRANSCRIPT',
    ...[0x00ad, 0x061c, 0x180e, 0x200b, 0x200c, 0x200d, 0x200e, 0x200f,
      0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2060, 0x2061, 0x2062, 0x2063, 0x2064, 0xfeff]
      .map(code => `ordinary${String.fromCodePoint(code)}text`), '\u0085', '\u2028', '\u2029', '\x7f',
    ...Array.from({ length: 32 }, (_, i) => String.fromCharCode(i))];
  for (const text of forbidden) {
    for (const payload of [{ nested: [text] }, { [text]: 'ordinary' }]) {
      assert.throws(() => validateCanvasAction(body({ payload })), err => err.status === 400, JSON.stringify(text));
    }
  }
  const payload = { text: 'café ＜safe＞  spaces   preserved' };
  assert.deepEqual(validateCanvasAction(body({ payload })).payload, payload, 'normalization checks never rewrite the selection');
});

test('loopback route authenticates Origin before action handling and enforces method, id and revision', async t => {
  const api = await start(t);
  for (const headers of [{ Origin: '' }, { Origin: 'https://wrong.test' }, { 'X-Forwarded-For': '1.2.3.4' }]) {
    assert.equal((await api.post(body(), { headers })).status, 403);
  }
  assert.equal(api.seen.length, 0);
  assert.equal((await api.post(body(), { route: '/api/canvas/missing/action' })).status, 404);
  assert.equal((await api.post(body(), { route: '/api/canvas/Bad/action' })).status, 400);
  assert.equal((await api.post(body({ htmlRevision: 2 }))).status, 409);
  assert.equal((await api.post(body({ action: 'run' }))).status, 400);
  assert.equal((await api.post(body({ payload: { x: 'END UNTRUSTED CANVAS DATA' } }))).status, 400);
  assert.equal((await api.post(body({ payload: 'x'.repeat(4095) }))).status, 413);
  assert.equal((await api.post(body({ payload: [[[[[[[null]]]]]]] }))).status, 400);
  assert.equal((await api.post(body(), { raw: '{' })).status, 400);
  assert.equal((await api.post(body(), { raw: '[]' })).status, 400);
  assert.equal((await api.post(body(), { raw: ' '.repeat(8193) })).status, 413);
  const get = await fetch(`${api.base}/api/canvas/rules/action`);
  assert.equal(get.status, 405); assert.equal(get.headers.get('allow'), 'POST');
  assert.equal((await fetch(`${api.base}/api/canvas/no-route`)).status, 404);
  assert.equal(api.seen.length, 0);
  const input = body();
  const result = await (await api.post(input)).json();
  assert.deepEqual(result, { ok: true, actionId: api.seen[0].actionId, canvasId: 'rules', status: 'queued' });
  assert.match(result.actionId, /^ca_[a-f0-9-]{36}$/);
  assert.deepEqual(api.seen[0], { actionId: result.actionId, canvasId: 'rules', ...input });
});

test('tailnet route requires Origin and successful whois; callback remains loopback bearer only', async t => {
  let allowed = false, lookups = 0;
  const api = await start(t, { tailnet: { lookup: async () => { lookups++; return { ok: allowed }; } } });
  const headers = { Host: 'canvas.test', Origin: 'https://canvas.test' };
  assert.equal((await api.post(body(), { headers: { ...headers, Origin: 'https://wrong.test' } })).status, 403);
  assert.equal(lookups, 0);
  assert.equal((await api.post(body(), { headers })).status, 403);
  assert.equal(lookups, 1);
  allowed = true;
  const result = await (await api.post(body(), { headers })).json();
  assert.equal(result.ok, true);
  assert.equal((await api.post({ ...result, status: 'delivered' }, { route: '/internal/canvas/action-status', headers })).status, 403);
});

test('nonce reservation rejects concurrent and accepted replays, is scoped by canvas and expires after 30 minutes', async () => {
  let clock = 0, resolveSink;
  const actions = service({ now: () => clock, sink: () => new Promise(resolve => { resolveSink = resolve; }) });
  const input = body();
  const pending = actions.submit('rules', input);
  await assert.rejects(actions.submit('rules', input), err => err.status === 409);
  resolveSink({ ok: true });
  await pending;
  await assert.rejects(actions.submit('rules', body({ nonce: input.nonce.toUpperCase() })), err => err.status === 409);
  clock = ACTION_NONCE_TTL_MS - 1;
  await assert.rejects(actions.submit('rules', input), err => err.status === 409);
  clock++;
  const again = actions.submit('rules', input); resolveSink({ ok: true }); await again;
  assert.equal(actions.events.length, 2);
  const two = createCanvasActions({ store: { get: () => ({ htmlRevision: 1 }) }, sink: async () => ({ ok: true }), emit: () => {} });
  await two.submit('a', input); await two.submit('b', input);
});

test('nonce tracking fails closed at 500 instead of evicting unexpired replay protection', async () => {
  let clock = 0;
  const actions = service({ now: () => clock });
  const first = body();
  await actions.submit('rules', first);
  for (let i = 1; i < 500; i++) { clock += 2000; await actions.submit('rules', body()); }
  await assert.rejects(actions.submit('rules', body()), err => err.status === 429 && err.retryAfterSec > 0);
  await assert.rejects(actions.submit('rules', first), err => err.status === 409);
  clock = ACTION_NONCE_TTL_MS;
  await actions.submit('rules', body());
});

test('action rate limit is five burst, refills independently of render writes, and emits Retry-After', async t => {
  let clock = 0;
  const api = await start(t, { now: () => clock });
  for (let i = 0; i < 5; i++) assert.equal((await api.post()).status, 200);
  const limited = await api.post();
  assert.equal(limited.status, 429); assert.equal(limited.headers.get('retry-after'), '2');
  assert.equal(api.store.rateLimiter.tokens, 19, 'actions never consume render bucket');
  api.store.rateLimiter.tokens = 0;
  clock = 2000;
  assert.equal((await api.post()).status, 200, 'exhausted render bucket never consumes action allowance');
});

test('all sink failures return explicit errors, never queued; a failed enqueue releases its nonce', async t => {
  const failures = [
    [{ ok: false, status: 400 }, 502, 'spool_rejected'],
    [{ ok: false, status: 401 }, 502, 'spool_rejected'],
    [{ ok: false, status: 409 }, 502, 'spool_rejected'],
    [{ ok: false, status: 429, retryAfterSec: 7 }, 429, 'spool_full'],
    [{ ok: false, status: 503 }, 503, 'spool_unavailable'],
    [undefined, 502, 'spool_rejected'],
    [new Error('private network details'), 503, 'spool_unavailable'],
    [Object.assign(new Error('private timeout details'), { name: 'TimeoutError' }), 503, 'spool_unavailable'],
  ];
  for (const [failure, status, reason] of failures) {
    const api = await start(t, { sink: async () => { if (failure instanceof Error) throw failure; return failure; } });
    const events = []; api.store.subscribe(event => events.push(event));
    const res = await api.post(); const json = await res.json();
    assert.equal(res.status, status); assert.equal(json.ok, false); assert.equal(json.reason, reason);
    assert.equal(json.status, undefined); assert.doesNotMatch(JSON.stringify(json), /private/);
    assert.equal(events.length, 0);
    if (status === 429) assert.equal(res.headers.get('retry-after'), '7');
  }
  let fail = true;
  const api = await start(t, { sink: async () => fail ? { ok: false, status: 503 } : { ok: true } });
  const input = body();
  assert.equal((await api.post(input)).status, 503);
  fail = false;
  assert.equal((await api.post(input)).status, 200);
  const unconfigured = await start(t, { sink: null });
  assert.equal((await unconfigured.post()).status, 503);
});

test('callback authenticates bearer, binds both IDs, validates terminal status and broadcasts SSE once', async t => {
  const api = await start(t);
  const response = await fetch(`${api.base}/api/canvas/events`, { signal: AbortSignal.timeout(5000) });
  const reader = response.body.getReader();
  t.after(() => reader.cancel());
  assert.match(new TextDecoder().decode((await reader.read()).value), /event: snapshot/);
  const result = await (await api.post()).json();
  const queued = new TextDecoder().decode((await reader.read()).value);
  assert.match(queued, /event: action-status/); assert.match(queued, /"status":"queued"/);
  const update = { actionId: result.actionId, canvasId: 'rules', status: 'delivered' };
  assert.equal((await api.post(update, { route: '/internal/canvas/action-status' })).status, 403);
  assert.equal((await api.post(update, { route: '/internal/canvas/action-status', headers: {
    Authorization: `Bearer ${token}`, Forwarded: 'for=1.2.3.4',
  } })).status, 403);
  assert.equal((await api.callback({ ...update, canvasId: 'other' })).status, 404);
  assert.equal((await api.callback({ ...update, actionId: `ca_${randomUUID()}` })).status, 404);
  for (const patch of [{ status: 'queued' }, { actionId: 'bad' }, { canvasId: 'Bad' },
    { reason: 'line\nbreak' }, { reason: 'x'.repeat(161) }, { reason: 1 }]) {
    assert.equal((await api.callback({ ...update, ...patch })).status, 400);
  }
  const wrongMethod = await fetch(`${api.base}/internal/canvas/action-status`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(wrongMethod.status, 405);
  assert.equal((await api.callback(update)).status, 200);
  const delivered = new TextDecoder().decode((await reader.read()).value);
  assert.match(delivered, /event: action-status/); assert.match(delivered, /"status":"delivered"/);
  const events = []; api.store.subscribe(event => events.push(event));
  assert.equal((await api.callback(update)).status, 200); assert.equal(events.length, 0);
  assert.equal((await api.callback({ ...update, status: 'expired' })).status, 409);
});

test('early callbacks cannot precede queued SSE; failed attempts and expired tracking cannot emit status', async () => {
  let actions;
  actions = service({ sink: async item => {
    actions.updateStatus({ actionId: item.actionId, canvasId: item.canvasId, status: 'superseded', reason: 'new pick' });
    assert.equal(actions.events.length, 0);
    return { ok: true };
  } });
  await actions.submit('rules', body());
  assert.deepEqual(actions.events.map(event => event.status), ['queued', 'superseded']);
  let clock = 0;
  const expiring = service({ now: () => clock });
  const accepted = await expiring.submit('rules', body());
  clock = ACTION_NONCE_TTL_MS;
  assert.throws(() => expiring.updateStatus({ ...accepted, status: 'expired' }), err => err.status === 404);
  assert.equal(expiring.events.length, 1);
  const next = await expiring.submit('rules', body());
  expiring.updateStatus({ ...next, status: 'expired' });
  assert.equal(expiring.events.at(-1).status, 'expired');
  let failedId;
  const failing = service({ sink: async item => {
    failedId = item.actionId;
    return { ok: false, status: 503 };
  } });
  await assert.rejects(failing.submit('rules', body()));
  assert.throws(() => failing.updateStatus({ actionId: failedId, canvasId: 'rules', status: 'delivered' }), err => err.status === 404);
  assert.equal(failing.events.length, 0);
});

test('createAppServer mounts the action route with default unavailable sink, without voice inbox delivery', async t => {
  const create = t.mock.method(VoiceInbox.prototype, 'create');
  const claim = t.mock.method(InboxDelivery.prototype, 'claim');
  const stateDir = tempDir(t);
  const config = loadConfig({ PORT: '0', VOICE_MODE: 'client', VOICE_STATE_DIR: stateDir,
    VOICE_SETTINGS_PATH: path.join(stateDir, 'settings.json') });
  const store = new CanvasStore({ stateDir }); store.render({ id: 'rules', html: '<p>Pick</p>' });
  const server = createAppServer({ config, stateDir, canvasStore: store, canvasToken: token,
    apiKey: 'obviously-fake-api-key', readManagedTerminalsImpl: async () => [], log: () => {} });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { await server.shutdown(); server.close(); server.closeAllConnections(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const result = await fetch(`${base}/api/canvas/rules/action`, { method: 'POST',
    headers: { Origin: base, 'Content-Type': 'application/json' }, body: JSON.stringify(body()) });
  assert.equal(result.status, 503); assert.equal((await result.json()).reason, 'spool_unavailable');
  const inbox = await (await fetch(`${base}/api/inbox`)).json();
  assert.deepEqual(inbox.entries, []);
  assert.equal(create.mock.callCount(), 0);
  assert.equal(claim.mock.callCount(), 0);
});

test('typed chess.move schema, capability opt-in, and atomic single_pending lock enforce preconditions and release only on canonical resolution', async t => {
  const dir = tempDir(t);
  const store = new CanvasStore({ stateDir: dir });
  // Default disabled: interactions omitted -> interactions is null and typed interaction payloads are rejected with 403
  const plain = store.render({ id: 'plain', html: '<p>Plain</p>' }).canvas;
  assert.equal(plain.interactions, null);
  assert.throws(() => store.render({ id: 'bad', html: '<p>x</p>', interactions: { enabled: true, allowedTypes: ['shell.exec'] } }), err => err.status === 400);
  assert.throws(() => store.render({ id: 'bad', html: '<p>x</p>', interactions: { enabled: true, allowedTypes: ['chess.move'], mode: 'multi' } }), err => err.status === 400);

  const chess = store.render({
    id: 'chess',
    title: 'Chess',
    html: '<p>Board</p>',
    data: { gameId: 'game-7', ply: 0, turn: 'w', playerSide: 'w' },
    interactions: { enabled: true, allowedTypes: ['chess.move'], mode: 'single_pending' },
  }).canvas;
  assert.deepEqual(chess.interactions, { enabled: true, allowedTypes: ['chess.move'], mode: 'single_pending' });

  // Persists across restart bound to htmlRevision
  const reloaded = new CanvasStore({ stateDir: dir });
  assert.deepEqual(reloaded.get('chess').interactions, { enabled: true, allowedTypes: ['chess.move'], mode: 'single_pending' });

  const enqueued = [];
  const emitted = [];
  const actions = createCanvasActions({
    store,
    sink: async item => { enqueued.push(item); return { ok: true }; },
    emit: ev => emitted.push(ev),
  });
  t.after(() => actions.dispose());

  const makeMove = (overrides = {}) => ({
    v: 1,
    type: 'chess.move',
    instanceId: chess.instanceId,
    eventId: randomUUID(),
    gameId: 'game-7',
    ply: 0,
    baseDataRevision: 1,
    from: 'e2',
    to: 'e4',
    promotion: null,
    ...overrides,
  });

  // Non-opted-in canvas rejects typed interaction payload with 403 interactions_disabled
  await assert.rejects(
    actions.submit('plain', body({ payload: makeMove({ instanceId: plain.instanceId }) })),
    err => err.status === 403 && err.reason === 'interactions_disabled',
  );

  // Malformed typed payloads are rejected
  for (const bad of [
    makeMove({ v: 2 }),
    makeMove({ type: 'other.op' }),
    makeMove({ from: 'e2', to: 'e2' }),
    makeMove({ from: 'z9' }),
    makeMove({ promotion: 'k' }),
    makeMove({ gameId: 'bad space' }),
    makeMove({ ply: -1 }),
    makeMove({ extra: 'prompt injection' }),
  ]) {
    await assert.rejects(actions.submit('chess', body({ payload: bad })), err => err.status === 400);
  }
  // Precondition mismatches return 409
  await assert.rejects(actions.submit('chess', body({ payload: makeMove({ instanceId: randomUUID() }) })), err => err.status === 409 && err.reason === 'stale_instance');
  await assert.rejects(actions.submit('chess', body({ payload: makeMove({ baseDataRevision: 0 }) })), err => err.status === 409 && err.reason === 'stale_data_revision');
  await assert.rejects(actions.submit('chess', body({ payload: makeMove({ gameId: 'game-9' }) })), err => err.status === 409 && err.reason === 'stale_game');
  await assert.rejects(actions.submit('chess', body({ payload: makeMove({ ply: 1 }) })), err => err.status === 409 && err.reason === 'stale_ply');

  // First valid move queues once and acquires the single_pending lock
  const firstMove = makeMove();
  const accepted = await actions.submit('chess', body({ payload: firstMove }));
  assert.equal(accepted.status, 'queued');
  assert.equal(accepted.eventId, firstMove.eventId);
  assert.equal(enqueued.length, 1);

  // Second non-identical move receives 409 move_pending
  await assert.rejects(
    actions.submit('chess', body({ payload: makeMove({ from: 'd2', to: 'd4' }) })),
    err => err.status === 409 && err.reason === 'move_pending',
  );
  // Hook delivery confirmation ('delivered') retains the pending lock until canonical setData resolves it
  actions.updateStatus({ actionId: accepted.actionId, canvasId: 'chess', status: 'delivered' });
  await assert.rejects(
    actions.submit('chess', body({ payload: makeMove({ from: 'd2', to: 'd4' }) })),
    err => err.status === 409 && err.reason === 'move_pending',
  );

  // Correlated canonical setData releases the lock for the next ply
  store.setData({ id: 'chess', data: { gameId: 'game-7', ply: 2, turn: 'w', playerSide: 'w', lastEventId: firstMove.eventId } });
  const nextMove = makeMove({ ply: 2, baseDataRevision: 2, from: 'd2', to: 'd4' });
  const second = await actions.submit('chess', body({ payload: nextMove }));
  assert.equal(second.status, 'queued');
  assert.equal(enqueued.length, 2);

  // Turn mismatch check when playerSide !== turn
  store.setData({ id: 'chess', data: { gameId: 'game-7', ply: 3, turn: 'b', playerSide: 'w', lastEventId: nextMove.eventId } });
  await assert.rejects(
    actions.submit('chess', body({ payload: makeMove({ ply: 3, baseDataRevision: 3, from: 'c2', to: 'c4' }) })),
    err => err.status === 409 && err.reason === 'not_your_turn',
  );

  // HTML replacement without interactions clears capabilities and invalidates locks
  const replaced = store.render({ id: 'chess', html: '<p>Replaced</p>' }).canvas;
  assert.equal(replaced.interactions, null);

  // Regression (B1): single_pending lock is per canvas instance, so varying frame-supplied gameIds cannot bypass it when data omits gameId
  for (const initialData of [{ turn: 'w', playerSide: 'w' }, null]) {
    const noGameIdCanvas = store.render({
      id: 'chess-no-gid',
      html: '<p>Board</p>',
      data: initialData,
      interactions: { enabled: true, allowedTypes: ['chess.move'], mode: 'single_pending' },
    }).canvas;
    const beforeCount = enqueued.length;
    const baseRev = noGameIdCanvas.dataRevision;
    const moveA = {
      v: 1, type: 'chess.move', instanceId: noGameIdCanvas.instanceId, eventId: randomUUID(),
      gameId: 'gA', ply: 0, baseDataRevision: baseRev, from: 'e2', to: 'e4', promotion: null,
    };
    const moveB = {
      v: 1, type: 'chess.move', instanceId: noGameIdCanvas.instanceId, eventId: randomUUID(),
      gameId: 'gB', ply: 0, baseDataRevision: baseRev, from: 'd2', to: 'd4', promotion: null,
    };
    const firstRes = await actions.submit('chess-no-gid', body({ htmlRevision: noGameIdCanvas.htmlRevision, payload: moveA }));
    assert.equal(firstRes.status, 'queued');
    await assert.rejects(
      actions.submit('chess-no-gid', body({ htmlRevision: noGameIdCanvas.htmlRevision, payload: moveB })),
      err => err.status === 409 && err.reason === 'move_pending',
    );
    assert.equal(enqueued.length, beforeCount + 1, 'second move with fabricated gameId must not reach spool');
    store.close({ id: 'chess-no-gid' });
  }
});

test('watcher spool adapter builds valid untrusted canvas_action envelopes with private bearer auth and never touches VoiceInbox', async t => {
  const create = t.mock.method(VoiceInbox.prototype, 'create');
  const claim = t.mock.method(InboxDelivery.prototype, 'claim');
  const watcherDir = tempDir(t);
  const watcherToken = 'watcher-private-hook-token-123456';
  writeFileSync(path.join(watcherDir, 'hook-token'), `${watcherToken}\n`, { mode: 0o600 });

  const receivedSpoolItems = [];
  let watcherStatus = 200;
  const watcherServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (req.url !== '/internal/spool-enqueue' || req.method !== 'POST') {
      res.writeHead(404); res.end(); return;
    }
    if (req.headers.authorization !== `Bearer ${watcherToken}`) {
      res.writeHead(403); res.end(JSON.stringify({ ok: false })); return;
    }
    const item = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (watcherStatus !== 200) {
      res.writeHead(watcherStatus, watcherStatus === 429 ? { 'Retry-After': '9' } : {});
      res.end(JSON.stringify({ ok: false }));
      return;
    }
    // Validate against the real orch-telemetry spool validator!
    validateCanvasSpoolItem(item);
    receivedSpoolItems.push(item);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, actionId: item.actionId, status: 'queued' }));
  });
  watcherServer.listen(0, '127.0.0.1');
  await once(watcherServer, 'listening');
  t.after(() => { watcherServer.close(); watcherServer.closeAllConnections(); });
  const watcherPort = watcherServer.address().port;

  // Wire into real createAppServer with explicit VOICE_CANVAS_SPOOL_ENABLED=1
  const stateDir = tempDir(t);
  const config = loadConfig({ PORT: '0', VOICE_MODE: 'client', VOICE_STATE_DIR: stateDir,
    VOICE_SETTINGS_PATH: path.join(stateDir, 'settings.json') });
  const store = new CanvasStore({ stateDir });
  const chess = store.render({
    id: 'chess',
    html: '<p>Chess</p>',
    data: { gameId: 'g1', ply: 0, turn: 'w', playerSide: 'w' },
    interactions: { enabled: true, allowedTypes: ['chess.move'], mode: 'single_pending' },
  }).canvas;
  const server = createAppServer({
    config,
    stateDir,
    canvasStore: store,
    canvasToken: token,
    canvasSpoolEnv: { VOICE_CANVAS_SPOOL_ENABLED: '1', ORCH_WATCH_PORT: String(watcherPort), ORCH_WATCH_STATE_DIR: watcherDir },
    apiKey: 'obviously-fake-api-key',
    readManagedTerminalsImpl: async () => [],
    log: () => {},
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { await server.shutdown(); server.close(); server.closeAllConnections(); });
  const voicePort = server.address().port;
  const base = `http://127.0.0.1:${voicePort}`;

  const move = {
    v: 1, type: 'chess.move', instanceId: chess.instanceId, eventId: randomUUID(),
    gameId: 'g1', ply: 0, baseDataRevision: 1, from: 'e2', to: 'e4', promotion: null,
  };
  const res = await fetch(`${base}/api/canvas/chess/action`, {
    method: 'POST',
    headers: { Origin: base, 'Content-Type': 'application/json' },
    body: JSON.stringify(body({ payload: move })),
  });
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.ok, true);
  assert.equal(json.status, 'queued');
  assert.equal(receivedSpoolItems.length, 1);
  assert.equal(receivedSpoolItems[0].target, 'orch');
  assert.equal(receivedSpoolItems[0].source, 'console-canvas');
  assert.equal(receivedSpoolItems[0].dedupeKey, 'canvas:chess:send_to_orch');
  assert.equal(receivedSpoolItems[0].statusCallbackUrl, `http://127.0.0.1:${voicePort}/internal/canvas/action-status`);

  // Verify zero VoiceInbox writes or typed entries
  const inbox = await (await fetch(`${base}/api/inbox`)).json();
  assert.deepEqual(inbox.entries, []);
  assert.equal(create.mock.callCount(), 0);
  assert.equal(claim.mock.callCount(), 0);

  // Adapter fails closed on missing token and propagates 429 Retry-After
  const missingTokenAdapter = createWatcherSpoolAdapter({ watcherPort, watcherStateDir: tempDir(t) });
  assert.deepEqual(await missingTokenAdapter({ actionId: `ca_${randomUUID()}`, canvasId: 'chess', htmlRevision: 1, payload: move }), { ok: false, status: 503 });
  watcherStatus = 429;
  const liveAdapter = createWatcherSpoolAdapter({ watcherPort, watcherStateDir: watcherDir });
  assert.deepEqual(await liveAdapter({ actionId: `ca_${randomUUID()}`, canvasId: 'chess', htmlRevision: 1, payload: move }), { ok: false, status: 429, retryAfterSec: 9 });
});

test('PR 5 persisted receipts retain lock across sink timeout, restart, orch re-render, and 30m retention expiry', async t => {
  const dir = tempDir(t);
  let clock = 10_000;
  const now = () => clock;
  const store = new CanvasStore({ stateDir: dir, now });
  const chess = store.render({
    id: 'chess',
    html: '<p>Board</p>',
    data: { gameId: 'g1', ply: 0, turn: 'w', playerSide: 'w' },
    interactions: { enabled: true, allowedTypes: ['chess.move'], mode: 'single_pending' },
  }).canvas;

  const watcherDir = tempDir(t);
  const watcher = new HcWatcher({
    store: new TaskStore(watcherDir, { now }),
    now,
    router: { reconcile: async () => {} },
    canvasStateLog: () => {},
  });

  const makeMove = (overrides = {}) => ({
    v: 1, type: 'chess.move', instanceId: chess.instanceId, eventId: randomUUID(),
    gameId: 'g1', ply: 0, baseDataRevision: 1, from: 'e2', to: 'e4', promotion: null,
    ...overrides,
  });

  // Carry-over #1: sink persists to watcher, then times out before returning response
  let failResponseAfterEnqueue = true;
  let lookupEnabled = false;
  const sink = async item => {
    const message = buildCanvasSpoolMessage(item);
    watcher.enqueue({
      kind: 'canvas_action',
      actionId: item.actionId,
      canvasId: item.canvasId,
      source: 'console-canvas',
      target: 'orch',
      dedupeKey: `canvas:${item.canvasId}:send_to_orch`,
      message,
    });
    if (failResponseAfterEnqueue) {
      throw Object.assign(new Error('timeout'), { name: 'TimeoutError' });
    }
    return { ok: true };
  };
  const lookupStatus = async actionId => {
    if (!lookupEnabled) return { ok: false, status: 503 };
    return watcher.lookupCanvasAction(actionId);
  };

  const events = [];
  let actions = createCanvasActions({ store, sink, lookupStatus, stateDir: dir, now, emit: e => events.push(e) });
  t.after(() => actions.dispose());

  const move1 = makeMove();
  const uncertain = await actions.submit('chess', body({ payload: move1 }));
  assert.equal(uncertain.status, 'uncertain');
  assert.equal(uncertain.httpStatus, 202);
  assert.equal(uncertain.eventId, move1.eventId);

  // Second non-identical move is blocked by persisted lock (even after timeout!)
  await assert.rejects(
    actions.submit('chess', body({ payload: makeMove({ from: 'd2', to: 'd4' }) })),
    err => err.status === 409 && err.reason === 'move_pending',
  );

  // Conflicting payload with same eventId returns 409 event_digest_mismatch
  await assert.rejects(
    actions.submit('chess', body({ payload: { ...move1, to: 'e3' } })),
    err => err.status === 409 && err.reason === 'event_digest_mismatch',
  );

  // Carry-over #2: orch re-render of SAME instanceId without canonical resolution keeps pending lock
  store.render({
    id: 'chess',
    html: '<p>Board v2</p>',
    interactions: { enabled: true, allowedTypes: ['chess.move'], mode: 'single_pending' },
  });
  await assert.rejects(
    actions.submit('chess', body({ htmlRevision: 2, payload: makeMove({ from: 'd2', to: 'd4' }) })),
    err => err.status === 409 && err.reason === 'move_pending',
  );

  // Simulate voice server restart: persisted receipt + lock reload intact from disk
  actions.dispose();
  const store2 = new CanvasStore({ stateDir: dir, now });
  lookupEnabled = true;
  failResponseAfterEnqueue = false;
  const events2 = [];
  actions = createCanvasActions({ store: store2, sink, lookupStatus, stateDir: dir, now, emit: e => events2.push(e) });
  assert.equal(actions.listPending('chess').length, 1);
  assert.equal(actions.listPending('chess')[0].actionId, uncertain.actionId);

  // Identical retry after restart reconciles via watcher digest lookup and returns the SAME actionId (no second enqueue)
  const reconciled = await actions.submit('chess', body({ htmlRevision: 2, payload: move1 }));
  assert.equal(reconciled.actionId, uncertain.actionId);
  assert.equal(reconciled.status, 'queued');
  assert.equal(watcher.saved.spool.length, 1);

  // Carry-over #3: 30-minute retention expiry NEVER silently unlocks a pending move
  clock += ACTION_NONCE_TTL_MS + 5_000;
  await assert.rejects(
    actions.submit('chess', body({ htmlRevision: 2, payload: makeMove({ from: 'd2', to: 'd4' }) })),
    err => err.status === 409 && err.reason === 'move_pending',
  );
  assert.equal(actions.listPending('chess')[0].status, 'uncertain');
  assert.equal(actions.listPending('chess')[0].reason, 'retention_expired');

  // CAS set-data with wrong expectedDataRevision or instanceId returns 409
  assert.throws(
    () => store2.setData({ id: 'chess', data: { gameId: 'g1', ply: 1 }, expectedDataRevision: 99, instanceId: chess.instanceId }),
    err => err.status === 409 && err.reason === 'stale_data_revision',
  );
  assert.throws(
    () => store2.setData({ id: 'chess', data: { gameId: 'g1', ply: 1 }, expectedDataRevision: 1, instanceId: randomUUID() }),
    err => err.status === 409 && err.reason === 'stale_instance',
  );

  // Trusted cancel via CAS set-data bumps dataRevision so late apply fails CAS before releasing lock
  store2.setData({
    id: 'chess',
    data: { gameId: 'g1', ply: 0, turn: 'w', playerSide: 'w', canceledActionId: uncertain.actionId },
    expectedDataRevision: 1,
    instanceId: chess.instanceId,
  });
  assert.equal(actions.listPending('chess').length, 0);
  // Late apply referencing old dataRevision=1 fails CAS!
  assert.throws(
    () => store2.setData({ id: 'chess', data: { gameId: 'g1', ply: 2, lastEventId: move1.eventId }, expectedDataRevision: 1, instanceId: chess.instanceId }),
    err => err.status === 409 && err.reason === 'stale_data_revision',
  );
  assert.equal(events2.at(-1).status, 'canceled');
});

test('PR 5 watcher digest mismatch stays uncertain; lost-enqueue resubmits same actionId only when watcher proves absent', async t => {
  const dir = tempDir(t);
  const store = new CanvasStore({ stateDir: dir });
  const chess = store.render({
    id: 'chess',
    html: '<p>Board</p>',
    data: { gameId: 'g2', ply: 0, turn: 'w', playerSide: 'w' },
    interactions: { enabled: true, allowedTypes: ['chess.move'], mode: 'single_pending' },
  }).canvas;

  const move = {
    v: 1, type: 'chess.move', instanceId: chess.instanceId, eventId: randomUUID(),
    gameId: 'g2', ply: 0, baseDataRevision: 1, from: 'e2', to: 'e4', promotion: null,
  };
  let seenActionIds = [];
  let dropFirst = true;
  let watcherLookupResult = { ok: true, found: false };
  const actions = createCanvasActions({
    store,
    stateDir: dir,
    emit: () => {},
    sink: async item => {
      seenActionIds.push(item.actionId);
      if (dropFirst) { dropFirst = false; throw Object.assign(new Error('dropped'), { name: 'TimeoutError' }); }
      return { ok: true };
    },
    lookupStatus: async () => watcherLookupResult,
  });
  t.after(() => actions.dispose());

  // First call fails before watcher saw it -> lookup returns found:false -> immediate uncertain
  const first = await actions.submit('chess', body({ payload: move }));
  assert.equal(first.status, 'uncertain');
  // Watcher returns wrong digest on retry -> stays uncertain with digest_mismatch and never unlocks
  watcherLookupResult = { ok: true, found: true, canvasId: 'chess', status: 'queued', digest: '0'.repeat(64) };
  const mismatched = await actions.submit('chess', body({ payload: move }));
  assert.equal(mismatched.status, 'uncertain');
  assert.equal(mismatched.reason, 'digest_mismatch');
  assert.equal(actions.listPending('chess').length, 1);

  // Now simulate watcher confirming found:false -> identical retry resubmits the EXACT SAME actionId
  // Reset uncertainReason via disk reload simulating restart_inflight
  actions.dispose();
  const stateFile = canvasActionsStatePath(dir);
  const saved = JSON.parse((await import('node:fs')).readFileSync(stateFile, 'utf8'));
  saved.receipts[0].phase = 'submitting';
  saved.receipts[0].uncertainReason = null;
  writeFileSync(stateFile, JSON.stringify(saved), { mode: 0o600 });

  watcherLookupResult = { ok: true, found: false };
  const reloaded = createCanvasActions({
    store: new CanvasStore({ stateDir: dir }),
    stateDir: dir,
    emit: () => {},
    sink: async item => {
      seenActionIds.push(item.actionId);
      const msg = buildCanvasSpoolMessage(item);
      watcherLookupResult = { ok: true, found: true, canvasId: 'chess', status: 'queued', digest: computeCanvasMessageDigest('chess', msg) };
      return { ok: true };
    },
    lookupStatus: async () => watcherLookupResult,
  });
  t.after(() => reloaded.dispose());
  // Wait for startup auto-resubmission (B1) to complete; identical retry returns same queued actionId without duplicate enqueue
  for (let i = 0; i < 50 && seenActionIds.length < 2; i++) await new Promise(r => setTimeout(r, 10));
  const retried = await reloaded.submit('chess', body({ payload: move }));
  assert.equal(retried.status, 'queued');
  assert.equal(retried.actionId, first.actionId, 'resubmit reuses exact same actionId');
  assert.deepEqual(seenActionIds, [first.actionId, first.actionId]);
  // Verify message digest helper matches expected format
  const msg = buildCanvasSpoolMessage({ canvasId: 'chess', htmlRevision: 1, actionId: first.actionId, payload: move });
  assert.match(computeCanvasMessageDigest('chess', msg), /^[a-f0-9]{64}$/);
});

test('PR 5 readiness wait returns IDs/status without payload or claiming, reconciles lost callbacks, enforces single waiter and lease delay', async t => {
  const dir = tempDir(t);
  let clock = 50_000;
  const now = () => clock;
  const watcherDir = tempDir(t);
  const watcherToken = 'watcher-wait-test-token-123456';
  writeFileSync(path.join(watcherDir, 'hook-token'), `${watcherToken}\n`, { mode: 0o600 });
  const watcher = new HcWatcher({
    store: new TaskStore(watcherDir, { now }),
    now,
    router: { reconcile: async () => {} },
    canvasStateLog: () => {},
  });
  const watcherServer = createWatcherServer({ watcher, token: watcherToken });
  watcherServer.listen(0, '127.0.0.1'); await once(watcherServer, 'listening');
  t.after(() => { watcherServer.close(); watcherServer.closeAllConnections(); });
  const watcherPort = watcherServer.address().port;

  const store = new CanvasStore({ stateDir: dir, now });
  const chess = store.render({
    id: 'chess',
    html: '<p>Board</p>',
    data: { gameId: 'g-wait', ply: 0, turn: 'w', playerSide: 'w' },
    interactions: { enabled: true, allowedTypes: ['chess.move'], mode: 'single_pending' },
  }).canvas;
  const adapter = createWatcherSpoolAdapter({ watcherPort, watcherStateDir: watcherDir });
  const handler = createCanvasHandler({
    store,
    canvasToken: token,
    actionSink: adapter,
    waitCooldownMs: 20,
    heartbeatMs: 0,
    authorizeClient: () => ({ ok: true }),
  });
  const voiceServer = http.createServer(async (req, res) => {
    if (!await handler.handleRequest(req, res, new URL(req.url, 'http://localhost').pathname)) {
      res.writeHead(404); res.end();
    }
  });
  voiceServer.listen(0, '127.0.0.1'); await once(voiceServer, 'listening');
  t.after(() => { handler.closeAllStreams(); voiceServer.close(); voiceServer.closeAllConnections(); });
  const base = `http://127.0.0.1:${voiceServer.address().port}`;
  const hAuth = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

  // Auth & validation on /internal/canvas/wait
  assert.equal((await fetch(`${base}/internal/canvas/wait`, { method: 'POST', body: JSON.stringify({ id: 'chess' }) })).status, 403);
  assert.equal((await fetch(`${base}/internal/canvas/wait`, { method: 'POST', headers: hAuth, body: JSON.stringify({ id: 'chess', timeoutSec: 26 }) })).status, 400);

  // Start waiting before move arrives; enforce single waiter per canvas/session (409 waiter_active)
  const wait1Promise = fetch(`${base}/internal/canvas/wait`, {
    method: 'POST',
    headers: hAuth,
    body: JSON.stringify({ id: 'chess', timeoutMs: 2000, instanceId: chess.instanceId, gameId: 'g-wait', sessionId: 'sess-1' }),
  });
  await new Promise(r => setTimeout(r, 40));
  const concurrentWait = await fetch(`${base}/internal/canvas/wait`, {
    method: 'POST',
    headers: hAuth,
    body: JSON.stringify({ id: 'chess', timeoutMs: 500, sessionId: 'sess-2' }),
  });
  assert.equal(concurrentWait.status, 409);
  assert.equal((await concurrentWait.json()).reason, 'waiter_active');

  // Submit move -> waiter wakes up with IDs/status ONLY (no payload, spool remains unleased/unclaimed)
  const move = {
    v: 1, type: 'chess.move', instanceId: chess.instanceId, eventId: randomUUID(),
    gameId: 'g-wait', ply: 0, baseDataRevision: 1, from: 'e2', to: 'e4', promotion: null,
  };
  const submitRes = await (await fetch(`${base}/api/canvas/chess/action`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body({ payload: move })),
  })).json();
  assert.equal(submitRes.status, 'queued');

  const wait1 = await (await wait1Promise).json();
  assert.equal(wait1.ok, true);
  assert.equal(wait1.ready, true);
  assert.equal(wait1.status, 'queued');
  assert.equal(wait1.actionId, submitRes.actionId);
  assert.equal(wait1.eventId, move.eventId);
  assert.equal(wait1.payload, undefined, 'wait must never return action payloads');
  assert.equal(watcher.saved.spool.length, 1, 'wait must never claim or consume spool item');
  assert.equal(watcher.lookupCanvasAction(submitRes.actionId).leased, false);

  // Simulate hook claim WITHOUT confirm (30s lease active): wait does NOT report ready while leased
  const claimed = watcher.claim();
  assert.equal(claimed.length, 1);
  const leasedWait = await (await fetch(`${base}/internal/canvas/wait`, {
    method: 'POST',
    headers: hAuth,
    body: JSON.stringify({ id: 'chess', timeoutMs: 120 }),
  })).json();
  assert.equal(leasedWait.ready, false);
  assert.equal(leasedWait.status, 'timeout');
  assert.equal(leasedWait.pendingActionId, submitRes.actionId);

  // Confirm claim in watcher WITHOUT sending callback to voice (lost callback!):
  // next wait reconciles persisted watcher status ('delivered') and returns immediately instead of spinning!
  watcher.hook({ kind: 'confirm_claim', itemIds: [submitRes.actionId] });
  const reconciledWait = await (await fetch(`${base}/internal/canvas/wait`, {
    method: 'POST',
    headers: hAuth,
    body: JSON.stringify({ id: 'chess', timeoutMs: 1000 }),
  })).json();
  assert.equal(reconciledWait.ready, false);
  assert.equal(reconciledWait.status, 'delivered');
  assert.equal(reconciledWait.actionId, submitRes.actionId);
});

test('PR 5 canonical chess example validates legal moves against FEN, rejects illegal moves, and picks legal replies', () => {
  const initial = createInitialChessData({ gameId: 'game-ex', playerSide: 'w' });
  assert.equal(initial.ply, 0);
  assert.equal(initial.turn, 'w');
  assert.deepEqual(CHESS_INTERACTIONS_CONFIG, { enabled: true, allowedTypes: ['chess.move'], mode: 'single_pending' });

  // Illegal move rejected cleanly without mutating position
  const illegal = validateAndApplyChessMove(initial, { gameId: 'game-ex', ply: 0, eventId: randomUUID(), from: 'e2', to: 'e5', promotion: null });
  assert.equal(illegal.ok, false);
  assert.equal(illegal.reason, 'illegal_move');
  assert.ok(illegal.rejectedData.rejectedEventId);

  // Legal e2->e4 applied
  const ev1 = randomUUID();
  const applied = validateAndApplyChessMove(initial, { gameId: 'game-ex', ply: 0, eventId: ev1, from: 'e2', to: 'e4', promotion: null }, { actionId: `ca_${randomUUID()}` });
  assert.equal(applied.ok, true);
  assert.equal(applied.nextData.ply, 1);
  assert.equal(applied.nextData.turn, 'b');
  assert.equal(applied.nextData.lastEventId, ev1);
  assert.deepEqual(applied.nextData.moves, ['e2e4']);

  // Agent chooses legal reply (e7->e5)
  const reply = chooseLegalReplyMove(applied.nextData);
  assert.deepEqual(reply, { from: 'e7', to: 'e5', promotion: null });
  const afterReply = validateAndApplyChessMove(applied.nextData, { ...reply, gameId: 'game-ex', ply: 1 });
  assert.equal(afterReply.ok, true);
  assert.equal(afterReply.nextData.ply, 2);
  assert.equal(afterReply.nextData.turn, 'w');
  assert.deepEqual(afterReply.nextData.moves, ['e2e4', 'e7e5']);

  // Generated HTML is self-contained with zero external URLs
  const html = buildChessCanvasHtml();
  assert.match(html, /window\.consoleCanvas\.emit/);
  assert.doesNotMatch(html, /https?:\/\//i);
});

test('PR 5 edge cases: reconcilePending, watcher superseded/expired/missing/unknown, wait failures/close/validation, and startup repair', async t => {
  const dir = tempDir(t);
  let clock = 100_000;
  const now = () => clock;
  const store = new CanvasStore({ stateDir: dir, now });
  const chess = store.render({
    id: 'chess',
    html: '<p>Board</p>',
    data: { gameId: 'g-edge', ply: 0, turn: 'w', playerSide: 'w' },
    interactions: { enabled: true, allowedTypes: ['chess.move'], mode: 'single_pending' },
  }).canvas;
  const makeMove = (overrides = {}) => ({
    v: 1, type: 'chess.move', instanceId: chess.instanceId, eventId: randomUUID(),
    gameId: 'g-edge', ply: 0, baseDataRevision: 1, from: 'e2', to: 'e4', promotion: null,
    ...overrides,
  });

  // 1. Definite pre-enqueue rejections (429 / 409 item_leased) release the lock immediately
  let sinkMode = 'leased';
  let lookupMode = 'queued';
  let lookupCount = 0;
  const events = [];
  const actions = createCanvasActions({
    store,
    stateDir: dir,
    now,
    waitCooldownMs: 5,
    reconcilePollMs: 20,
    maxReconcileFailures: 2,
    emit: e => events.push(e),
    sink: async () => {
      if (sinkMode === 'leased') return { ok: false, status: 409, error: 'item_leased' };
      if (sinkMode === 'slow') {
        await new Promise(r => setTimeout(r, 30));
        return { ok: true };
      }
      if (sinkMode === 'dup409') return { ok: false, status: 409, error: 'duplicate' };
      if (sinkMode === 'timeout') throw Object.assign(new Error('t'), { name: 'TimeoutError' });
      return { ok: true };
    },
    lookupStatus: async actionId => {
      lookupCount += 1;
      if (lookupMode === 'fail') return { ok: false, status: 503 };
      if (lookupMode === 'missing') return { ok: true, found: false, actionId };
      if (lookupMode === 'unknown') return { ok: true, found: true, canvasId: 'chess', status: 'unknown' };
      if (lookupMode === 'superseded') return { ok: true, found: true, canvasId: 'chess', status: 'superseded' };
      if (lookupMode === 'expired') return { ok: true, found: true, canvasId: 'chess', status: 'expired' };
      return { ok: true, found: true, canvasId: 'chess', status: 'queued', leased: false };
    },
  });
  t.after(() => actions.dispose());

  await assert.rejects(actions.submit('chess', body({ payload: makeMove() })), err => err.status === 502);
  assert.equal(actions.listPending('chess').length, 0);

  // 2. Concurrent identical retry coalesces on inFlightByEvent without minting a second actionId
  sinkMode = 'slow';
  const m1 = makeMove();
  const [r1, r2] = await Promise.all([
    actions.submit('chess', body({ payload: m1 })),
    actions.submit('chess', body({ payload: m1 })),
  ]);
  assert.equal(r1.actionId, r2.actionId);
  assert.equal(r1.status, 'queued');

  // 3. wait validation errors (bad keys, bad id, missing canvas, bad timeout, stale instance/game, bad session/afterActionId)
  await assert.rejects(actions.wait(null), err => err.status === 400);
  await assert.rejects(actions.wait({ id: 'chess', extra: 1 }), err => err.status === 400);
  await assert.rejects(actions.wait({ id: 'missing' }), err => err.status === 404);
  await assert.rejects(actions.wait({ id: 'chess', timeoutMs: 10 }), err => err.status === 400);
  await assert.rejects(actions.wait({ id: 'chess', timeoutSec: 0 }), err => err.status === 400);
  await assert.rejects(actions.wait({ id: 'chess', instanceId: 'bad' }), err => err.status === 400);
  await assert.rejects(actions.wait({ id: 'chess', instanceId: randomUUID() }), err => err.status === 409 && err.reason === 'stale_instance');
  await assert.rejects(actions.wait({ id: 'chess', gameId: 'bad space' }), err => err.status === 400);
  await assert.rejects(actions.wait({ id: 'chess', gameId: 'other-game' }), err => err.status === 409 && err.reason === 'stale_game');
  await assert.rejects(actions.wait({ id: 'chess', sessionId: 'bad space' }), err => err.status === 400);
  await assert.rejects(actions.wait({ id: 'chess', afterActionId: 'bad' }), err => err.status === 400);

  // 4. wait surfaces reconciliation_failed after bounded failed watcher lookups
  lookupMode = 'fail';
  const failedWait = await actions.wait({ id: 'chess', timeoutMs: 500 });
  assert.equal(failedWait.ready, false);
  assert.equal(failedWait.status, 'uncertain');
  assert.equal(failedWait.reason, 'reconciliation_failed');

  // 5. reconcilePending detects watcher_missing & watcher_status_unknown & superseded
  lookupMode = 'unknown';
  assert.equal((await actions.reconcilePending('chess'))[0].reason, 'watcher_status_unknown');
  lookupMode = 'missing';
  // Force queued phase to test watcher_missing transition
  lookupMode = 'queued';
  await actions.reconcilePending('chess');
  lookupMode = 'missing';
  const missingWait = await actions.wait({ id: 'chess', timeoutMs: 500 });
  assert.equal(missingWait.status, 'uncertain');
  assert.equal(missingWait.reason, 'watcher_missing');

  // Superseded from watcher lookup releases lock
  lookupMode = 'superseded';
  await actions.reconcilePending('chess');
  assert.equal(actions.listPending('chess').length, 0);

  // 6. Expired from watcher lookup releases lock, and wait without lookupStatus wakes on queued action
  sinkMode = 'ok';
  const noLookupActions = createCanvasActions({
    store,
    emit: () => {},
    sink: async () => ({ ok: true }),
    waitCooldownMs: 5,
    reconcilePollMs: 20,
  });
  t.after(() => noLookupActions.dispose());
  const waitNoLookupP = noLookupActions.wait({ id: 'chess', timeoutMs: 500 });
  await new Promise(r => setTimeout(r, 15));
  const m2 = makeMove();
  const s2 = await noLookupActions.submit('chess', body({ payload: m2 }));
  const waitNoLookup = await waitNoLookupP;
  assert.equal(waitNoLookup.ready, true);
  assert.equal(waitNoLookup.actionId, s2.actionId);

  // 7. wait returns closed when canvas is closed mid-wait
  const closeWaitP = actions.wait({ id: 'chess', timeoutMs: 1000 });
  await new Promise(r => setTimeout(r, 15));
  store.close({ id: 'chess' });
  const closedWait = await closeWaitP;
  assert.equal(closedWait.ready, false);
  assert.equal(closedWait.status, 'closed');

  // 8. Startup repairs receipt already resolved in canonical data and drops invalid/stale disk entries
  const chess2 = store.render({
    id: 'chess2',
    html: '<p>Board</p>',
    data: { gameId: 'g-rep', ply: 0, turn: 'w', playerSide: 'w' },
    interactions: { enabled: true, allowedTypes: ['chess.move'], mode: 'single_pending' },
  }).canvas;
  const actions2 = createCanvasActions({ store, stateDir: dir, now, emit: () => {}, sink: async () => ({ ok: true }) });
  const mRep = {
    v: 1, type: 'chess.move', instanceId: chess2.instanceId, eventId: randomUUID(),
    gameId: 'g-rep', ply: 0, baseDataRevision: 1, from: 'e2', to: 'e4', promotion: null,
  };
  await actions2.submit('chess2', body({ payload: mRep }));
  actions2.dispose();
  // Advance canonical data while actions is stopped, and inject a corrupt entry into canvas-actions.json
  store.setData({ id: 'chess2', data: { gameId: 'g-rep', ply: 1, turn: 'b', playerSide: 'w', lastEventId: mRep.eventId } });
  const disk = JSON.parse((await import('node:fs')).readFileSync(canvasActionsStatePath(dir), 'utf8'));
  disk.receipts.push({ bogus: true });
  writeFileSync(canvasActionsStatePath(dir), JSON.stringify(disk), { mode: 0o600 });
  const actions3 = createCanvasActions({ store, stateDir: dir, now, emit: () => {}, sink: async () => ({ ok: true }) });
  t.after(() => actions3.dispose());
  assert.equal(actions3.listPending('chess2').length, 0, 'startup repairs already-applied receipt from canonical data');
  assert.ok(lookupCount >= 1);
});

test('PR 5 R2 B1/B3/NB1: pre-enqueue crash and watcher outage auto-resubmit via persisted payload; new gameId cancels (not applied); lost expired callback unlocks', async t => {
  const dir = tempDir(t);
  let clock = 200_000;
  const now = () => clock;
  const watcherDir = tempDir(t);
  const watcher = new HcWatcher({
    store: new TaskStore(watcherDir, { now }),
    now,
    router: { reconcile: async () => {} },
    canvasStateLog: () => {},
  });
  let watcherOnline = false;
  const sink = async item => {
    if (!watcherOnline) throw Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' });
    const message = buildCanvasSpoolMessage(item);
    watcher.enqueue({
      kind: 'canvas_action',
      actionId: item.actionId,
      canvasId: item.canvasId,
      source: 'console-canvas',
      target: 'orch',
      dedupeKey: `canvas:${item.canvasId}:send_to_orch`,
      message,
    });
    return { ok: true };
  };
  const lookupStatus = async actionId => {
    if (!watcherOnline) return { ok: false, status: 503 };
    return watcher.lookupCanvasAction(actionId);
  };

  const store = new CanvasStore({ stateDir: dir, now });
  const chess = store.render({
    id: 'chess',
    html: '<p>Board</p>',
    data: { gameId: 'g-s5b', ply: 0, turn: 'w', playerSide: 'w' },
    interactions: { enabled: true, allowedTypes: ['chess.move'], mode: 'single_pending' },
  }).canvas;
  const makeMove = (overrides = {}) => ({
    v: 1, type: 'chess.move', instanceId: chess.instanceId, eventId: randomUUID(),
    gameId: 'g-s5b', ply: 0, baseDataRevision: 1, from: 'e2', to: 'e4', promotion: null,
    ...overrides,
  });

  // B1 (S5b): watcher down during submit -> returns 202 uncertain/sink_error -> watcher comes back -> background recovery auto-resubmits same actionId!
  const events = [];
  const actions = createCanvasActions({
    store,
    sink,
    lookupStatus,
    stateDir: dir,
    now,
    waitCooldownMs: 5,
    reconcilePollMs: 20,
    uncertainRetryMs: 40,
    emit: e => events.push(e),
  });
  t.after(() => actions.dispose());

  const move1 = makeMove();
  const s5b = await actions.submit('chess', body({ payload: move1 }));
  assert.equal(s5b.status, 'uncertain');
  assert.equal(s5b.httpStatus, 202);
  assert.equal(watcher.saved.spool.length, 0);

  // Bring watcher online -> background timer / wait automatically resubmits the exact same actionId
  watcherOnline = true;
  const w1 = await actions.wait({ id: 'chess', timeoutMs: 1000 });
  assert.equal(w1.ready, true);
  assert.equal(w1.status, 'queued');
  assert.equal(w1.actionId, s5b.actionId);
  assert.equal(watcher.saved.spool.length, 1);
  assert.ok(events.some(e => e.actionId === s5b.actionId && e.status === 'queued'));

  // B3 (S6): uncorrelated ply advance does NOT falsely mark pending move 'applied'
  store.setData({ id: 'chess', data: { gameId: 'g-s5b', ply: 2, turn: 'w', playerSide: 'w' } });
  assert.equal(actions.listPending('chess').length, 1, 'uncorrelated higher ply keeps pending lock rather than falsely marking applied');

  // B3 (S6): new gameId marks old pending move 'canceled' (NEVER 'applied') and releases lock
  store.setData({ id: 'chess', data: { gameId: 'g-new', ply: 0, turn: 'w', playerSide: 'w' } });
  assert.equal(actions.listPending('chess').length, 0);
  assert.equal(events.at(-1).actionId, s5b.actionId);
  assert.equal(events.at(-1).status, 'canceled');
  const retryAfterNewGame = await actions.submit('chess', body({ payload: move1 }));
  assert.equal(retryAfterNewGame.status, 'canceled');

  // Drain old spool item from watcher before testing NB1
  watcher.claim();
  watcher.hook({ kind: 'confirm_claim', itemIds: [s5b.actionId] });

  // NB1: lost expired callback reconciles cleanly via watcher expired evidence and releases lock
  const move2 = makeMove({ gameId: 'g-new', ply: 0, baseDataRevision: 3, from: 'd2', to: 'd4' });
  const q2 = await actions.submit('chess', body({ payload: move2 }));
  assert.equal(q2.status, 'queued');
  clock += ACTION_NONCE_TTL_MS + 1;
  watcher.expireCanvas(); // Callback intentionally not wired -> lost callback
  const rec = await actions.reconcilePending('chess');
  assert.equal(rec[0].status, 'expired');
  assert.equal(actions.listPending('chess').length, 0, 'expired watcher evidence releases pending lock');
  assert.equal(events.at(-1).status, 'expired');
});

test('PR 5 R3 B4/N2: late watcher delivered callback never overwrites canceled/applied/rejected receipts; definite 4xx on resubmit marks rejected and stops retrying', async t => {
  const dir = tempDir(t);
  const watcherDir = tempDir(t);
  const watcher = new HcWatcher({
    store: new TaskStore(watcherDir),
    router: { reconcile: async () => {} },
    canvasStateLog: () => {},
  });
  const store = new CanvasStore({ stateDir: dir });
  const chess = store.render({
    id: 'chess',
    html: '<p>Board</p>',
    data: { gameId: 'g-b4', ply: 0, turn: 'w', playerSide: 'w' },
    interactions: { enabled: true, allowedTypes: ['chess.move'], mode: 'single_pending' },
  }).canvas;

  let sinkBehavior = 'watcher';
  let sinkCalls = 0;
  const events = [];
  const actions = createCanvasActions({
    store,
    stateDir: dir,
    uncertainRetryMs: 30,
    emit: e => events.push(e),
    sink: async item => {
      sinkCalls += 1;
      if (sinkBehavior === 'timeout_then_400') {
        sinkBehavior = 'reject_400';
        throw Object.assign(new Error('timeout'), { name: 'TimeoutError' });
      }
      if (sinkBehavior === 'reject_400') {
        return { ok: false, status: 400, error: 'invalid_spool_item' };
      }
      const message = buildCanvasSpoolMessage(item);
      watcher.enqueue({
        kind: 'canvas_action',
        actionId: item.actionId,
        canvasId: item.canvasId,
        source: 'console-canvas',
        target: 'orch',
        dedupeKey: `canvas:${item.canvasId}:send_to_orch`,
        message,
      });
      return { ok: true };
    },
    lookupStatus: async actionId => watcher.lookupCanvasAction(actionId),
  });
  t.after(() => actions.dispose());

  const makeMove = (overrides = {}) => ({
    v: 1, type: 'chess.move', instanceId: chess.instanceId, eventId: randomUUID(),
    gameId: 'g-b4', ply: 0, baseDataRevision: store.get('chess').dataRevision, from: 'e2', to: 'e4', promotion: null,
    ...overrides,
  });

  // B4 case 1: trusted cancel followed by watcher claim/confirm + late 'delivered' callback
  const mCancel = makeMove();
  const qCancel = await actions.submit('chess', body({ payload: mCancel }));
  assert.equal(qCancel.status, 'queued');
  store.setData({ id: 'chess', data: { gameId: 'g-b4', ply: 0, turn: 'w', playerSide: 'w', canceledActionId: qCancel.actionId, canceledEventId: mCancel.eventId } });
  assert.equal(actions.listPending('chess').length, 0);
  const eventsAfterCancel = events.length;
  assert.equal(events.at(-1).status, 'canceled');
  // Stale move is still in watcher spool and gets claimed/confirmed on next hook turn
  const claimed1 = watcher.claim();
  assert.equal(claimed1[0].actionId, qCancel.actionId);
  watcher.hook({ kind: 'confirm_claim', itemIds: [qCancel.actionId] });
  const lateCancelCb = actions.updateStatus({ actionId: qCancel.actionId, canvasId: 'chess', status: 'delivered' });
  assert.equal(lateCancelCb.status, 'canceled', 'late delivered callback must not overwrite canceled receipt');
  assert.equal(events.length, eventsAfterCancel, 'late delivered callback must not emit SSE event after canceled');
  assert.equal(actions.listPending('chess').length, 0);
  assert.equal((await actions.submit('chess', body({ payload: mCancel }))).status, 'canceled');

  // B4 case 2: new gameId cancel followed by late 'delivered' callback
  const mNewGame = makeMove({ from: 'd2', to: 'd4' });
  const qNewGame = await actions.submit('chess', body({ payload: mNewGame }));
  store.setData({ id: 'chess', data: { gameId: 'g-b4-next', ply: 0, turn: 'w', playerSide: 'w' } });
  const eventsAfterNewGame = events.length;
  assert.equal(events.at(-1).status, 'canceled');
  watcher.claim();
  watcher.hook({ kind: 'confirm_claim', itemIds: [qNewGame.actionId] });
  assert.equal(actions.updateStatus({ actionId: qNewGame.actionId, canvasId: 'chess', status: 'delivered' }).status, 'canceled');
  assert.equal(events.length, eventsAfterNewGame, 'no SSE delivered emitted after new-game cancel');

  // B4 case 3: applied receipt followed by late 'delivered' callback
  const mApply = makeMove({ gameId: 'g-b4-next', from: 'e2', to: 'e4' });
  const qApply = await actions.submit('chess', body({ payload: mApply }));
  store.setData({ id: 'chess', data: { gameId: 'g-b4-next', ply: 2, turn: 'w', playerSide: 'w', lastEventId: mApply.eventId } });
  const eventsAfterApply = events.length;
  assert.equal(events.at(-1).status, 'applied');
  watcher.claim();
  watcher.hook({ kind: 'confirm_claim', itemIds: [qApply.actionId] });
  assert.equal(actions.updateStatus({ actionId: qApply.actionId, canvasId: 'chess', status: 'delivered' }).status, 'applied');
  assert.equal(events.length, eventsAfterApply, 'no SSE delivered emitted after applied');

  // B4 case 4: rejected receipt followed by late 'delivered' callback
  const mReject = makeMove({ gameId: 'g-b4-next', ply: 2, from: 'd2', to: 'd4' });
  const qReject = await actions.submit('chess', body({ payload: mReject }));
  store.setData({ id: 'chess', data: { gameId: 'g-b4-next', ply: 2, turn: 'w', playerSide: 'w', rejectedEventId: mReject.eventId } });
  const eventsAfterReject = events.length;
  assert.equal(events.at(-1).status, 'rejected');
  watcher.claim();
  watcher.hook({ kind: 'confirm_claim', itemIds: [qReject.actionId] });
  assert.equal(actions.updateStatus({ actionId: qReject.actionId, canvasId: 'chess', status: 'delivered' }).status, 'rejected');
  assert.equal(events.length, eventsAfterReject, 'no SSE delivered emitted after rejected');

  // N2: resubmit receiving definite 4xx (400 invalid_spool_item) marks receipt 'rejected', unlocks, and stops retrying
  sinkCalls = 0;
  sinkBehavior = 'timeout_then_400';
  const m400 = makeMove({ gameId: 'g-b4-next', ply: 2, from: 'c2', to: 'c4' });
  const resUncertain = await actions.submit('chess', body({ payload: m400 }));
  assert.equal(resUncertain.status, 'uncertain');
  assert.equal(sinkCalls, 1);
  // Wait for background recovery timer to attempt resubmit and receive 400
  for (let i = 0; i < 40 && actions.listPending('chess').length > 0; i++) await new Promise(r => setTimeout(r, 15));
  assert.equal(actions.listPending('chess').length, 0, 'definite 4xx on resubmit releases lock');
  assert.equal(events.at(-1).status, 'rejected');
  const callsAfterReject = sinkCalls;
  assert.equal(callsAfterReject, 2);
  // Wait > 3x uncertainRetryMs and confirm zero further retry POSTs
  await new Promise(r => setTimeout(r, 110));
  assert.equal(sinkCalls, callsAfterReject, 'definite 4xx stops background retry loop');
  assert.equal((await actions.submit('chess', body({ payload: m400 }))).status, 'rejected');
});

test('/internal/canvas/wait cleans up activeWaiters on HTTP disconnect, enforces cross-canvas sessionId conflict, and respects afterActionId', { timeout: 10_000 }, async t => {
  const dir = tempDir(t);
  const store = new CanvasStore({ stateDir: dir });
  const chessA = store.render({
    id: 'chess-a',
    html: '<p>Board A</p>',
    data: { gameId: 'g-a', ply: 0, turn: 'w', playerSide: 'w' },
    interactions: { enabled: true, allowedTypes: ['chess.move'], mode: 'single_pending' },
  }).canvas;
  store.render({
    id: 'chess-b',
    html: '<p>Board B</p>',
    data: { gameId: 'g-b', ply: 0, turn: 'w', playerSide: 'w' },
    interactions: { enabled: true, allowedTypes: ['chess.move'], mode: 'single_pending' },
  });
  const handler = createCanvasHandler({
    store,
    canvasToken: token,
    actionSink: async () => ({ ok: true }),
    waitCooldownMs: 0,
    reconcilePollMs: 5000,
    heartbeatMs: 0,
    authorizeClient: () => ({ ok: true }),
  });
  const waitHooks = [];
  const nextWaitLifecycle = () => {
    let onRegistered, onFinished;
    const registered = new Promise(resolve => { onRegistered = resolve; });
    const finished = new Promise(resolve => { onFinished = resolve; });
    waitHooks.push({ onRegistered, onFinished });
    return { registered, finished };
  };
  const voiceServer = http.createServer(async (req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    const hook = pathname === '/internal/canvas/wait' ? waitHooks.shift() : null;
    if (hook) {
      const origOnce = res.once.bind(res);
      res.once = (event, listener) => {
        const out = origOnce(event, listener);
        if (event === 'close') hook.onRegistered();
        return out;
      };
    }
    try {
      if (!await handler.handleRequest(req, res, pathname)) {
        res.writeHead(404);
        res.end();
      }
    } finally {
      hook?.onFinished();
    }
  });
  voiceServer.listen(0, '127.0.0.1');
  await once(voiceServer, 'listening');
  t.after(() => { handler.closeAllStreams(); voiceServer.close(); voiceServer.closeAllConnections(); });
  const base = `http://127.0.0.1:${voiceServer.address().port}`;
  const hAuth = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

  const firstWait = nextWaitLifecycle();
  const droppedReq = http.request(`${base}/internal/canvas/wait`, {
    method: 'POST',
    headers: { ...hAuth, Connection: 'close' },
  });
  droppedReq.on('error', () => {});
  droppedReq.end(JSON.stringify({ id: 'chess-a', timeoutMs: 25_000, sessionId: 'sess-shared' }));
  await firstWait.registered;

  const crossCanvasConflict = await fetch(`${base}/internal/canvas/wait`, {
    method: 'POST',
    headers: hAuth,
    body: JSON.stringify({ id: 'chess-b', timeoutMs: 500, sessionId: 'sess-shared' }),
  });
  assert.equal(crossCanvasConflict.status, 409);
  assert.equal((await crossCanvasConflict.json()).reason, 'waiter_active');

  droppedReq.destroy();
  await firstWait.finished;

  const secondWait = nextWaitLifecycle();
  const wait2Promise = fetch(`${base}/internal/canvas/wait`, {
    method: 'POST',
    headers: hAuth,
    body: JSON.stringify({ id: 'chess-a', timeoutMs: 20_000, sessionId: 'sess-shared' }),
  });
  const wait2Outcome = await Promise.race([
    secondWait.registered.then(() => ({ registered: true })),
    wait2Promise.then(res => ({ registered: false, status: res.status })),
  ]);
  assert.equal(wait2Outcome.registered, true, `expected second wait to register, got HTTP ${wait2Outcome.status}`);

  const move1 = {
    v: 1, type: 'chess.move', instanceId: chessA.instanceId, eventId: randomUUID(),
    gameId: 'g-a', ply: 0, baseDataRevision: 1, from: 'e2', to: 'e4', promotion: null,
  };
  const sub1 = await (await fetch(`${base}/api/canvas/chess-a/action`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body({ payload: move1 })),
  })).json();
  assert.equal(sub1.status, 'queued');

  const wait2Res = await wait2Promise;
  assert.equal(wait2Res.status, 200);
  const wait2 = await wait2Res.json();
  assert.equal(wait2.ready, true);
  assert.equal(wait2.actionId, sub1.actionId);

  const differentAfterRes = await (await fetch(`${base}/internal/canvas/wait`, {
    method: 'POST',
    headers: hAuth,
    body: JSON.stringify({ id: 'chess-a', afterActionId: `ca_${randomUUID()}`, timeoutMs: 1000 }),
  })).json();
  assert.equal(differentAfterRes.ready, true);
  assert.equal(differentAfterRes.actionId, sub1.actionId);

  const thirdWait = nextWaitLifecycle();
  const afterWaitPromise = fetch(`${base}/internal/canvas/wait`, {
    method: 'POST',
    headers: hAuth,
    body: JSON.stringify({ id: 'chess-a', afterActionId: sub1.actionId, timeoutMs: 20_000 }),
  });
  const wait3Outcome = await Promise.race([
    thirdWait.registered.then(() => ({ registered: true })),
    afterWaitPromise.then(res => ({ registered: false, status: res.status })),
  ]);
  assert.equal(wait3Outcome.registered, true, `expected afterActionId wait to register, got HTTP ${wait3Outcome.status}`);

  store.setData({ id: 'chess-a', data: { gameId: 'g-a', ply: 2, turn: 'w', playerSide: 'w', lastEventId: move1.eventId } });
  const move2 = {
    v: 1, type: 'chess.move', instanceId: chessA.instanceId, eventId: randomUUID(),
    gameId: 'g-a', ply: 2, baseDataRevision: 2, from: 'd2', to: 'd4', promotion: null,
  };
  const sub2 = await (await fetch(`${base}/api/canvas/chess-a/action`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body({ payload: move2 })),
  })).json();
  assert.equal(sub2.status, 'queued');

  const afterWait = await (await afterWaitPromise).json();
  assert.equal(afterWait.ready, true);
  assert.equal(afterWait.actionId, sub2.actionId);
});

test('reconcilePending handles 409 duplicate on resubmit by re-querying watcher once without looping', async t => {
  const dir = tempDir(t);
  const store = new CanvasStore({ stateDir: dir });
  const chess = store.render({
    id: 'chess',
    html: '<p>Board</p>',
    data: { gameId: 'g-dup', ply: 0, turn: 'w', playerSide: 'w' },
    interactions: { enabled: true, allowedTypes: ['chess.move'], mode: 'single_pending' },
  }).canvas;
  const events = [];
  let sinkCalls = 0;
  let lookupCalls = 0;
  let duplicateReturned = false;
  let findAfterDuplicate = true;
  let expectedDigest = '';
  const actions = createCanvasActions({
    store,
    stateDir: dir,
    uncertainRetryMs: 60_000,
    emit: ev => events.push(ev),
    sink: async item => {
      sinkCalls += 1;
      const msg = buildCanvasSpoolMessage({
        canvasId: item.canvasId,
        htmlRevision: item.htmlRevision,
        actionId: item.actionId,
        payload: item.payload,
      });
      expectedDigest = computeCanvasMessageDigest(item.canvasId, msg);
      if (sinkCalls % 2 === 1) throw Object.assign(new Error('timeout'), { name: 'TimeoutError' });
      duplicateReturned = true;
      return { ok: false, status: 409, error: 'duplicate' };
    },
    lookupStatus: async () => {
      lookupCalls += 1;
      if (duplicateReturned && findAfterDuplicate) {
        return { ok: true, found: true, status: 'queued', leased: false, messageDigest: expectedDigest };
      }
      return { ok: true, found: false };
    },
  });
  t.after(() => actions.dispose());

  const move1 = {
    v: 1, type: 'chess.move', instanceId: chess.instanceId, eventId: randomUUID(),
    gameId: 'g-dup', ply: 0, baseDataRevision: 1, from: 'e2', to: 'e4', promotion: null,
  };
  const first = await actions.submit('chess', body({ payload: move1 }));
  assert.equal(first.status, 'uncertain');
  assert.equal(sinkCalls, 1);

  lookupCalls = 0;
  duplicateReturned = false;
  const rec1 = await actions.reconcilePending('chess');
  assert.equal(rec1.length, 1);
  assert.equal(rec1[0].status, 'queued');
  assert.equal(rec1[0].found, true);
  assert.equal(duplicateReturned, true);
  assert.equal(sinkCalls, 2);
  assert.equal(lookupCalls, 2);
  assert.equal(events.at(-1).status, 'queued');

  store.setData({ id: 'chess', data: { gameId: 'g-dup', ply: 2, turn: 'w', playerSide: 'w', lastEventId: move1.eventId } });
  findAfterDuplicate = false;
  const move2 = {
    v: 1, type: 'chess.move', instanceId: chess.instanceId, eventId: randomUUID(),
    gameId: 'g-dup', ply: 2, baseDataRevision: 2, from: 'd2', to: 'd4', promotion: null,
  };
  const second = await actions.submit('chess', body({ payload: move2 }));
  assert.equal(second.status, 'uncertain');
  assert.equal(sinkCalls, 3);

  lookupCalls = 0;
  duplicateReturned = false;
  const rec2 = await actions.reconcilePending('chess');
  assert.equal(rec2.length, 1);
  assert.equal(rec2[0].status, 'uncertain');
  assert.equal(rec2[0].found, false);
  assert.equal(duplicateReturned, true);
  assert.equal(sinkCalls, 4);
  assert.equal(lookupCalls, 2);
});
