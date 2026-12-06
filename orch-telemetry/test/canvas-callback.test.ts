import type { TestContext } from 'node:test';
import type { AddressInfo } from 'node:net';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmodSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createCanvasStatusNotifier } from '../src/canvas-callback.ts';
import { HcWatcher } from '../src/hc-watcher.ts';
import { TaskStore } from '../src/task-store.ts';

function fixture(t: TestContext) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'canvas-callback-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tokenFile = path.join(dir, 'canvas-token');
  writeFileSync(tokenFile, 'callback-test-token\n', { mode: 0o600 });
  return { dir, tokenFile };
}
const entry = { kind: 'canvas_action', actionId: 'ca_12345678', canvasId: 'rules', source: 'console-canvas', target: 'orch',
  dedupeKey: 'canvas:rules:send_to_orch',
  message: '[canvas:rules] action=send_to_orch rev=1 actionId=ca_12345678 payload={}',
  statusCallbackUrl: 'http://127.0.0.1:4791/internal/canvas/action-status' };

test('callback uses configured private canvas-token, exact IDs, no redirects, one-second timeout and treats 404 as best effort', async t => {
  const { tokenFile } = fixture(t), calls: { url: string; init: RequestInit & { signal: AbortSignal } }[] = [], logs: string[] = [];
  const notify = createCanvasStatusNotifier({ tokenFile, callbackPort: 4791, log: event => logs.push(event), fetchImpl: async (url, init) => {
    calls.push({ url, init }); return { ok: calls.length !== 2 };
  } });
  for (const status of ['delivered', 'superseded', 'expired']) await notify(entry, status);
  assert.deepEqual(calls.map(call => JSON.parse(call.init.body as string)), ['delivered', 'superseded', 'expired'].map(status => ({ actionId: entry.actionId, canvasId: 'rules', status })));
  for (const { url, init } of calls) {
    assert.equal(url, entry.statusCallbackUrl); assert.equal((init.headers as Record<string, string>).Authorization, 'Bearer callback-test-token');
    assert.equal(init.redirect, 'error'); assert.equal(init.signal.aborted, false);
  }
  assert.deepEqual(logs, ['canvas_callback_failed']);
  await notify({ ...entry, statusCallbackUrl: 'http://outside.test:80/internal/canvas/action-status' }, 'delivered');
  assert.equal(calls.length, 3); assert.equal(logs.at(-1), 'canvas_callback_invalid_url');
});

test('missing, relative, unreadable, insecure and symlink token paths disable callbacks without leaking credentials or paths', async t => {
  const { dir, tokenFile } = fixture(t), link = path.join(dir, 'link'); symlinkSync(tokenFile, link);
  for (const file of [undefined, 'relative-token', path.join(dir, 'missing'), link]) {
    const logs: string[] = [], notify = createCanvasStatusNotifier({ tokenFile: file, callbackPort: 4791, fetchImpl: async () => assert.fail('disabled callback'), log: value => logs.push(value) });
    await notify(entry, 'delivered'); await notify(entry, 'expired');
    assert.deepEqual(logs, ['canvas_callback_disabled']);
  }
  chmodSync(tokenFile, 0o644);
  const logs: string[] = [], notify = createCanvasStatusNotifier({ tokenFile, callbackPort: 4791, fetchImpl: async () => assert.fail('insecure callback'), log: value => logs.push(value) });
  await notify(entry, 'delivered'); assert.deepEqual(logs, ['canvas_callback_disabled']);
});

test('actual callback server receives canvas bearer and a late 404 never changes durable delivery', async t => {
  const { dir, tokenFile } = fixture(t), requests: unknown[] = [];
  const server = http.createServer(async (req, res) => {
    let text = ''; for await (const chunk of req) text += chunk;
    assert.equal(JSON.parse(readFileSync(path.join(dir, 'watcher-state.json'), 'utf8')).spool.length, 0);
    requests.push({ auth: req.headers.authorization, body: JSON.parse(text) });
    res.writeHead(404); res.end();
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const logs: string[] = [], completed: Promise<unknown>[] = [];
  const poster = createCanvasStatusNotifier({ tokenFile, callbackPort: (server.address() as AddressInfo).port, log: event => logs.push(event) });
  const watcher = new HcWatcher({ store: new TaskStore(dir), router: { reconcile: async () => {} }, canvasCallbackPort: (server.address() as AddressInfo).port,
    notifyCanvasStatus: (item, status) => { const promise = poster(item, status); completed.push(promise); return promise; } });
  watcher.enqueue({ ...entry, statusCallbackUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/internal/canvas/action-status` });
  watcher.claim(); watcher.hook({ kind: 'confirm_claim', itemIds: [entry.actionId] });
  assert.equal(watcher.saved.spool.length, 0);
  await new Promise(resolve => setImmediate(resolve)); await Promise.all(completed);
  assert.deepEqual(requests, [{ auth: 'Bearer callback-test-token', body: { actionId: entry.actionId, canvasId: 'rules', status: 'delivered' } }]);
  assert.deepEqual(logs, ['canvas_callback_failed']);
  assert.equal(watcher.saved.spool.length, 0); assert.equal(watcher.saved.canvasSeenIds.length, 1);
});

test('callback network timeout aborts within one second while confirm/tick complete independently', async t => {
  const { dir, tokenFile } = fixture(t), logs: string[] = [], completed: Promise<unknown>[] = [];
  let aborted = false, abortReason: unknown = null;
  const notify = createCanvasStatusNotifier({ tokenFile, callbackPort: 4791, timeoutMs: 40, log: event => logs.push(event), fetchImpl: async (_url, init) =>
    new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => {
      aborted = true; abortReason = init.signal.reason; reject(init.signal.reason);
    }, { once: true })) });
  const watcher = new HcWatcher({ store: new TaskStore(dir), router: { reconcile: async () => {} }, canvasCallbackPort: 4791,
    notifyCanvasStatus: (item, status) => { const promise = notify(item, status); completed.push(promise); return promise; } });
  watcher.enqueue(entry); watcher.claim();
  const started = performance.now();
  watcher.hook({ kind: 'confirm_claim', itemIds: [entry.actionId] });
  await watcher.tick();
  assert.equal(watcher.saved.spool.length, 0);
  assert.equal(completed.length, 1);
  assert.equal(aborted, false);
  await Promise.all(completed);
  assert.equal(aborted, true);
  assert.equal((abortReason as Error | null)?.name, 'TimeoutError');
  assert.ok(performance.now() - started < 500);
  assert.deepEqual(logs, ['canvas_callback_failed']);
});


test('callback credentials never leave for an unconfigured or mismatched voice port', async t => {
  const { tokenFile } = fixture(t), requests: unknown[] = [], logs: string[] = [];
  for (const callbackPort of [undefined, 0, '4791', 4793]) {
    const notify = createCanvasStatusNotifier({ tokenFile, callbackPort, log: event => logs.push(event),
      fetchImpl: async (...args) => { requests.push(args); return { ok: true }; } });
    await notify(entry, 'delivered');
  }
  assert.deepEqual(requests, []);
  assert.deepEqual(logs, ['canvas_callback_disabled', 'canvas_callback_disabled', 'canvas_callback_disabled', 'canvas_callback_invalid_url']);
});
