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
import { ACTION_NONCE_TTL_MS, createCanvasActions, createWatcherSpoolAdapter, validateCanvasAction } from '../src/canvas-actions.mjs';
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
