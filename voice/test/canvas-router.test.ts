import { Hono } from 'hono';
import { getRequestListener } from '@hono/node-server';
import type { HttpEnvironment } from '../src/http-helpers.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http, { type IncomingHttpHeaders } from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { compileFunction } from 'node:vm';
import { createCanvasActions } from '../src/canvas-actions.mjs';
import { CanvasError, CanvasStore, createCanvasApp, createCanvasHandler, listCanvasRoutes, type CanvasHandlerOptions } from '../src/canvas.ts';
import { readJsonBody, RequestBodyError } from '../src/http-helpers.ts';
import { Readable } from 'node:stream';

const referenceSource = readFileSync(new URL('./fixtures/canvas-handler-before.txt', import.meta.url), 'utf8');
const referenceFactory = compileFunction(
  `${referenceSource.replace('export function createCanvasHandler', 'function createCanvasHandler')}\nreturn createCanvasHandler;`,
  ['CanvasError', 'createCanvasActions', 'authorizeInternalCanvas', 'MAX_RENDER_BODY_BYTES', 'MAX_SET_DATA_BODY_BYTES', 'MAX_CLOSE_BODY_BYTES', 'MAX_STATE_BODY_BYTES'],
)(CanvasError, createCanvasActions, undefined, 448 * 1024, 80 * 1024, 4 * 1024, 2 * 1024) as typeof createCanvasHandler;

const viewId = 'a'.repeat(32);
const nonce = '12345678-1234-4234-8234-123456789abc';
const manifest = { version: 1, kind: 'walkthrough', pages: [1, 2].map(index => ({ index, slug: `page-${index}`, title: `Page ${index}`, narration: 'A page', facts: [] })) };
const cases = [
  { method: 'GET', route: '/internal/canvas', body: undefined, status: 200 },
  { method: 'POST', route: '/internal/canvas/render', body: { id: 'board', html: '<p>updated</p>', manifest }, status: 200 },
  { method: 'POST', route: '/internal/canvas/set-data', body: { id: 'board', data: { value: 2 } }, status: 200 },
  { method: 'POST', route: '/internal/canvas/close', body: { id: 'board' }, status: 200 },
  { method: 'POST', route: '/internal/canvas/navigate', body: { id: 'board', page: 2 }, status: 200 },
  { method: 'POST', route: '/internal/canvas/action-status', body: { actionId: 'ca_12345678', canvasId: 'board', status: 'delivered' }, status: 404 },
  { method: 'POST', route: '/internal/canvas/wait', body: { id: 'board', timeoutMs: 50 }, status: 200 },
  { method: 'POST', route: '/api/canvas/board/action', body: { action: 'send_to_orch', payload: { move: 'e4' }, htmlRevision: 1, nonce }, status: 200 },
  { method: 'POST', route: '/api/canvas/open', body: { viewId, canvases: [{ id: 'board', htmlRevision: 1 }] }, status: 200 },
  { method: 'POST', route: '/api/canvas/state', body: { id: 'board', htmlRevision: 1, page: 1 }, status: 200 },
  { method: 'GET', route: '/api/canvas', body: undefined, status: 200 },
  { method: 'GET', route: '/api/canvas/events', body: undefined, status: 200 },
];

async function fixture(t: TestContext, factory: typeof createCanvasHandler, overrides: Partial<CanvasHandlerOptions> = {}) {
  const stateDir = mkdtempSync(path.join(tmpdir(), 'canvas-router-parity-'));
  const store = new CanvasStore({ stateDir, now: () => 1000, rateLimit: { burst: 1000 }, stateRateLimit: { burst: 1000 } });
  store.render({ id: 'board', html: '<p>initial</p>', manifest, data: { value: 1 } });
  store.registerView = () => { store.views.set(viewId, new Map()); return viewId; };
  store.registerView();
  store.updateOpenCanvases({ viewId, canvases: [{ id: 'board', htmlRevision: 1 }] });
  const handler = factory({ store, canvasToken: 'fixture-token', heartbeatMs: 0,
    authorizeInternal: req => ({ ok: req.headers?.authorization === 'Bearer fixture-token', status: 403, reason: 'forbidden' }),
    authorizeClient: req => ({ ok: req.headers['x-client-auth'] === 'yes' }),
    actionSink: async () => ({ ok: true }), ...overrides });
  const server = http.createServer(async (req, res) => {
    if (await handler.handleRequest(req, res, new URL(req.url!, 'http://localhost').pathname)) return;
    res.writeHead(404); res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    handler.closeAllStreams();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(stateDir, { recursive: true, force: true });
  });
  return { server, port: (server.address() as { port: number }).port, store, handler };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
type Reply = { status: number; headers: IncomingHttpHeaders; body: string };

function request(f: Fixture, method: string, route: string, body?: string, authorized = true, chunked = false, host = '127.0.0.1'): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: f.port, path: route, method, headers: {
      Host: host,
      ...(authorized ? { Authorization: 'Bearer fixture-token', 'x-client-auth': 'yes' } : {}),
      ...(body === undefined || chunked ? {} : { 'Content-Length': Buffer.byteLength(body) }),
    } }, res => {
      let received = '';
      const finish = () => {
        const { date: _date, ...headers } = res.headers;
        resolve({ status: res.statusCode!, headers, body: received });
      };
      res.on('data', chunk => {
        received += chunk;
        if (String(res.headers['content-type']).startsWith('text/event-stream') && received.includes('\n\n')) {
          finish(); req.destroy();
        }
      });
      res.once('end', finish);
      res.once('error', reject);
    });
    req.once('error', reject);
    req.setTimeout(5000, () => req.destroy(new Error(`Timed out: ${method} ${route}`)));
    if (chunked && body !== undefined) {
      req.write(body.slice(0, Math.floor(body.length / 2)));
      setImmediate(() => req.end(body.slice(Math.floor(body.length / 2))));
    } else req.end(body);
  });
}

function normalized(reply: Reply) {
  return { ...reply, body: reply.body.replace(/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/g, 'fixture-uuid') };
}

for (const route of cases) {
  test(`Hono preserves ${route.method} ${route.route}, headers, auth and unsupported methods`, async t => {
    for (const method of new Set([route.method, 'GET', 'POST', 'HEAD', 'PUT', 'OPTIONS', 'DELETE'])) {
      const old = await fixture(t, referenceFactory);
      const next = await fixture(t, createCanvasHandler);
      const body = method === 'POST' ? JSON.stringify(route.body ?? {}) : undefined;
      for (const authorized of [false, true]) {
        const before = await request(old, method, route.route, body, authorized);
        const after = await request(next, method, route.route, body, authorized);
        assert.deepEqual(normalized(after), normalized(before), `${method} ${route.route}, authorized=${authorized}`);
        assert.equal(after.status, authorized ? method === route.method ? route.status : 405 : 403);
      }
    }
  });
}

test('unknown, trailing-slash and encoded canvas routes retain auth-first 403/404/405 behavior', async t => {
  const old = await fixture(t, referenceFactory);
  const next = await fixture(t, createCanvasHandler);
  for (const route of ['/internal/canvas/nope', '/api/canvas/nope', '/api/canvas/', '/internal/canvas/', '/api/canvas/board/action/', '/api/canvas/a%2Fb/action', '/api/canvas/%62oard/action', '/api/canvas/:id/action']) {
    for (const method of ['GET', 'POST', 'HEAD']) {
      for (const authorized of [false, true]) {
        const before = await request(old, method, route, method === 'POST' ? '{}' : undefined, authorized);
        const after = await request(next, method, route, method === 'POST' ? '{}' : undefined, authorized);
        assert.deepEqual(normalized(after), normalized(before), `${method} ${route}, authorized=${authorized}`);
      }
    }
  }
});

test('all JSON routes preserve malformed/non-object JSON and declared/chunked overflow responses', async t => {
  const limits: Record<string, number> = {
    '/internal/canvas/render': 448 * 1024, '/internal/canvas/set-data': 80 * 1024,
    '/internal/canvas/close': 4 * 1024, '/internal/canvas/navigate': 2 * 1024,
    '/internal/canvas/action-status': 1024, '/internal/canvas/wait': 2048,
    '/api/canvas/board/action': 8 * 1024, '/api/canvas/open': 2 * 1024, '/api/canvas/state': 2 * 1024,
  };
  const old = await fixture(t, referenceFactory);
  const next = await fixture(t, createCanvasHandler);
  for (const [route, limit] of Object.entries(limits)) {
    for (const body of ['', '{', 'null', '[]', '1', 'true', '"text"']) {
      const before = await request(old, 'POST', route, body);
      const after = await request(next, 'POST', route, body);
      assert.deepEqual(after, before, route);
      assert.equal(after.status, 400);
    }
    for (const chunked of [false, true]) {
      const body = ' '.repeat(limit) + '{}';
      const before = await request(old, 'POST', route, body, true, chunked);
      const after = await request(next, 'POST', route, body, true, chunked);
      assert.deepEqual(after, before, `${route}, chunked=${chunked}`);
      assert.equal(after.status, 413);
    }
  }
});

test('canvas errors preserve Retry-After, reason and generic error masking', async t => {
  for (const error of [new CanvasError(429, 'limited', { retryAfterSec: 3, reason: 'busy' }), new CanvasError(409, 'stale'), new Error('private detail'), 'private string', { detail: 'private object' }, null]) {
    const old = await fixture(t, referenceFactory);
    const next = await fixture(t, createCanvasHandler);
    old.store.list = next.store.list = () => { throw error; };
    assert.deepEqual(await request(next, 'GET', '/api/canvas'), await request(old, 'GET', '/api/canvas'));
  }
});

test('SSE caps and closeAllStreams preserve headers and release view registrations', async t => {
  for (const factory of [referenceFactory, createCanvasHandler]) {
    const f = await fixture(t, factory, { maxSseClients: 0 });
    const reply = await request(f, 'GET', '/api/canvas/events');
    assert.equal(reply.status, 503);
    assert.deepEqual(JSON.parse(reply.body), { error: 'Too many canvas event streams' });
  }
  const old = await fixture(t, referenceFactory, { heartbeatMs: 5 });
  const next = await fixture(t, createCanvasHandler, { heartbeatMs: 5 });
  for (const f of [old, next]) {
    const req = http.get({ host: '127.0.0.1', port: f.port, path: '/api/canvas/events', headers: { 'x-client-auth': 'yes' } });
    const [res] = await once(req, 'response');
    await once(res, 'data');
    f.handler.closeAllStreams();
    await once(res, 'end');
    assert.equal(f.store.views.size, 0);
  }
});

test('aborted and errored bodies map to Invalid request body', async () => {
  for (const event of ['close', 'error']) {
    const req = new Readable({ read() {} }) as http.IncomingMessage;
    req.headers = {}; req.complete = false;
    const reading = readJsonBody(req, 1024);
    req.emit(event, new Error('aborted'));
    await assert.rejects(reading, error => error instanceof RequestBodyError && error.status === 400 && error.message === 'Invalid request body');
  }
});

test('route listing is stable and the legacy handler fixture remains frozen', () => {
  assert.equal(listCanvasRoutes().length, cases.length);
  assert.deepEqual(listCanvasRoutes(), listCanvasRoutes());
  assert.equal(createHash('sha256').update(referenceSource).digest('hex'), 'af28dda75fd3b1b11aad918bf8e03950bc209cb7cffeacf3efaa2ce13248770a');
});


test('action status updates retain their successful response and duplicate-final behavior', async t => {
  const old = await fixture(t, referenceFactory);
  const next = await fixture(t, createCanvasHandler);
  const replies: Reply[][] = [];
  for (const f of [old, next]) {
    const submitted = await request(f, 'POST', '/api/canvas/board/action', JSON.stringify(cases[7].body));
    const { actionId } = JSON.parse(submitted.body);
    const body = JSON.stringify({ actionId, canvasId: 'board', status: 'delivered' });
    replies.push([await request(f, 'POST', '/internal/canvas/action-status', body),
      await request(f, 'POST', '/internal/canvas/action-status', body)]);
  }
  assert.deepEqual(replies[1].map(normalized), replies[0].map(normalized));
  for (const reply of replies.flat()) assert.equal(reply.status, 200);
});

test('client disconnects during a canvas body leave stores unchanged and preserve global Request/Response', async t => {
  const original = { Request, Response };
  for (const factory of [referenceFactory, createCanvasHandler]) {
    const f = await fixture(t, factory);
    const received = once(f.server, 'request');
    const req = http.request({ host: '127.0.0.1', port: f.port, path: '/internal/canvas/render', method: 'POST',
      headers: { Authorization: 'Bearer fixture-token', 'Content-Length': 1000 } });
    req.on('error', () => {});
    req.write('{"id":"interrupted"');
    const [incoming] = await received;
    const closed = once(incoming, 'close').catch(() => {});
    req.destroy();
    await closed;
    assert.equal(f.store.get('interrupted'), null);
  }
  assert.equal(Request, original.Request);
  assert.equal(Response, original.Response);
});


test('malformed Host headers preserve internal authorization and client 403-first behavior', async t => {
  const old = await fixture(t, referenceFactory);
  const next = await fixture(t, createCanvasHandler);
  for (const host of ['invalid host', '[broken', '']) {
    for (const route of ['/internal/canvas', '/api/canvas', '/internal/canvas/missing', '/api/canvas/missing']) {
      for (const authorized of [false, true]) {
        const before = await request(old, 'GET', route, undefined, authorized, false, host);
        const after = await request(next, 'GET', route, undefined, authorized, false, host);
        assert.deepEqual(normalized(after), normalized(before), `${route}, host=${host}, authorized=${authorized}`);
      }
    }
  }
});


test('mounting the canvas sub-app preserves encoded-path validation in a parent Hono router', async t => {
  const mountedFactory: typeof createCanvasHandler = options => {
    const { app, closeAllStreams } = createCanvasApp(options);
    const parent = new Hono<HttpEnvironment>();
    parent.route('/', app);
    const listener = getRequestListener(parent.fetch, { overrideGlobalObjects: false });
    return { closeAllStreams, handleRequest: async (req, res) => { await listener(req, res); return true; } };
  };
  const old = await fixture(t, referenceFactory);
  const mounted = await fixture(t, mountedFactory);
  for (const route of ['/api/canvas/%62oard/action', '/api/canvas/%73tate', '/internal/canvas/%72ender', '/api/canvas/:id/action']) {
    const before = await request(old, 'POST', route, '{}');
    const after = await request(mounted, 'POST', route, '{}');
    assert.deepEqual(normalized(after), normalized(before), route);
  }
});


function rawRequest(f: Fixture, version: '1.0' | '1.1', method: string, route: string, body?: string): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(f.port, '127.0.0.1');
    const chunks: Buffer[] = [];
    socket.setTimeout(5000, () => socket.destroy(new Error(`Timed out: HTTP/${version} ${method} ${route}`)));
    socket.once('error', reject);
    socket.on('data', chunk => chunks.push(chunk));
    socket.once('connect', () => socket.write([
      `${method} ${route} HTTP/${version}`,
      `Host: 127.0.0.1:${f.port}`,
      'Authorization: Bearer fixture-token',
      'x-client-auth: yes',
      'Connection: close',
      ...(body === undefined ? [] : [`Content-Length: ${Buffer.byteLength(body)}`]),
      '',
      body ?? '',
    ].join('\r\n')));
    socket.once('end', () => {
      const response = Buffer.concat(chunks).toString('utf8');
      const boundary = response.indexOf('\r\n\r\n');
      if (boundary < 0) { reject(new Error('Missing HTTP response headers')); return; }
      const [statusLine, ...lines] = response.slice(0, boundary).split('\r\n');
      const headers: IncomingHttpHeaders = {};
      for (const line of lines) {
        const colon = line.indexOf(':');
        const name = line.slice(0, colon).toLowerCase();
        if (name !== 'date') headers[name] = line.slice(colon + 1).trim();
      }
      resolve({ status: Number(statusLine.split(' ')[1]), headers, body: response.slice(boundary + 4) });
    });
  });
}

test('HTTP/1.0 and HTTP/1.1 preserve legacy JSON headers and wire framing', async t => {
  const old = await fixture(t, referenceFactory);
  const next = await fixture(t, createCanvasHandler);
  for (const version of ['1.0', '1.1'] as const) {
    for (const [method, route, body] of [
      ['GET', '/api/canvas', undefined],
      ['POST', '/api/canvas/open', '{}'],
      ['HEAD', '/api/canvas', undefined],
    ] as const) {
      const before = await rawRequest(old, version, method, route, body);
      const after = await rawRequest(next, version, method, route, body);
      assert.deepEqual(normalized(after), normalized(before), `HTTP/${version} ${method} ${route}`);
      if (version === '1.0') {
        assert.equal(after.headers['transfer-encoding'], undefined);
        if (method !== 'HEAD') assert.doesNotThrow(() => JSON.parse(after.body));
      }
    }
  }
});
