import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '../src/config.mjs';
import { createAppServer } from '../src/server.mjs';
import { writePrivateJson } from '../src/private-state.mjs';

const apiKey = 'obviously-fake-openai-key-not-a-credential';
const hookToken = 'obviously-fake-server-hook-token';
const offer = 'v=0\r\ns=fake-offer\r\n', answer = 'v=0\r\ns=fake-answer\r\n';

function until(bus, predicate) {
  if (predicate()) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const check = () => { if (predicate()) { clearTimeout(timer); bus.off('change', check); resolve(); } };
    const timer = setTimeout(() => { bus.off('change', check); reject(new Error('Local mock condition timed out')); }, 3000);
    bus.on('change', check); check();
  });
}

function frame(payload, opcode = 1) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(JSON.stringify(payload));
  let header;
  if (data.length < 126) { header = Buffer.from([0x80 | opcode, data.length]); }
  else { header = Buffer.alloc(4); header[0] = 0x80 | opcode; header[1] = 126; header.writeUInt16BE(data.length, 2); }
  return Buffer.concat([header, data]);
}

async function mockSideband(bus, { autoStart = true, autoClose = true } = {}) {
  const clients = [], sockets = new Set();
  const server = http.createServer((req, res) => { res.writeHead(404); res.end(); });
  server.on('upgrade', (req, socket, head) => {
    sockets.add(socket); socket.on('close', () => sockets.delete(socket)); socket.on('error', () => {});
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const client = { url: req.url, auth: req.headers.authorization, received: [],
      send: event => socket.write(frame(event)), socket };
    clients.push(client); bus.emit('change');
    let buffered = Buffer.alloc(0);
    const decode = chunk => {
      buffered = Buffer.concat([buffered, chunk]);
      while (buffered.length >= 2) {
        const opcode = buffered[0] & 15, masked = Boolean(buffered[1] & 128);
        let length = buffered[1] & 127, offset = 2;
        if (length === 126) { if (buffered.length < 4) return; length = buffered.readUInt16BE(2); offset = 4; }
        else if (length === 127) { if (buffered.length < 10) return; length = Number(buffered.readBigUInt64BE(2)); offset = 10; }
        const maskOffset = offset; if (masked) offset += 4;
        if (buffered.length < offset + length) return;
        const data = Buffer.from(buffered.subarray(offset, offset + length));
        if (masked) for (let i = 0; i < data.length; i++) data[i] ^= buffered[maskOffset + i % 4];
        buffered = buffered.subarray(offset + length);
        if (opcode === 8) { socket.end(frame(data, 8)); return; }
        if (opcode === 9) { socket.write(frame(data, 10)); continue; }
        if (opcode !== 1) continue;
        const event = JSON.parse(data.toString()); client.received.push(event); bus.emit('change');
        if (event.type === 'session.close' && autoClose) client.send({ type: 'session.closed', reason: 'close_requested', usage: { seconds: 1 } });
      }
    };
    socket.on('data', decode); if (head.length) decode(head);
    if (autoStart) client.send({ type: 'session.started', event_id: 'started' });
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const port = server.address().port;
  class LocalWebSocket extends WebSocket {
    constructor(url, options) {
      const remote = new URL(url);
      assert.equal(remote.origin, 'wss://api.openai.com');
      super(`ws://127.0.0.1:${port}${remote.pathname}`, options);
    }
  }
  return { clients, origin: `ws://127.0.0.1:${port}`, WebSocketImpl: LocalWebSocket,
    setAutoClose: value => { autoClose = value; },
    close: () => new Promise(resolve => { for (const socket of sockets) socket.destroy(); server.close(resolve); }) };
}

async function fixture(t, options = {}) {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'voice-server-m4b-'));
  writeFileSync(path.join(stateDir, 'hook-token'), hookToken, { mode: 0o600 });
  const bus = new EventEmitter(); const upstream = await mockSideband(bus, options);
  const logs = [], requests = [], fetchCalls = [];
  const config = { ...loadConfig({ PORT: '0', VOICE_MODE: 'client', VOICE_STATE_DIR: stateDir, ...options.env }),
    transcriptGraceMs: 0, transcriptMaxGraceMs: 0 };
  let failures = options.failAttachments || 0;
  class RecoveringWebSocket extends upstream.WebSocketImpl {
    constructor(...args) { if (failures-- > 0) throw new Error('fake transient failure'); super(...args); }
  }
  let transportClosed = false;
  const server = createAppServer({ config, apiKey, stateDir, now: options.now,
    closeTimeoutMs: 50, WebSocketImpl: options.WebSocketImpl || RecoveringWebSocket,
    closeRetryMs: options.closeRetryMs, statusRetentionMs: options.statusRetentionMs, readOrchestratorStatus: options.readOrchestratorStatus,
    log: entry => { logs.push(entry); bus.emit('change'); },
    transport: { send: async request => { requests.push(request); bus.emit('change'); return { status: 'sent' }; },
      close: () => { transportClosed = true; } },
    fetchImpl: async (url, init) => {
      fetchCalls.push({ url, init }); bus.emit('change');
      if (options.fetchGate) await options.fetchGate;
      return new Response(JSON.stringify({ session: { id: `live_test${fetchCalls.length}` }, transport: { type: 'webrtc', sdp: answer } }), { status: 201 });
    } });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => {
    await server.shutdown();
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    await upstream.close(); rmSync(stateDir, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  const create = () => fetch(`${url}/api/session`, { method: 'POST', headers: { Origin: url, 'Content-Type': 'application/json' }, body: JSON.stringify({ sdp: offer }) });
  const hook = (body, headers = {}) => fetch(`${url}/internal/hook/stop`, { method: 'POST',
    headers: { Authorization: `Bearer ${hookToken}`, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const delegate = async () => {
    const client = upstream.clients.at(-1);
    client.send({ type: 'session.input_transcript.delta', event_id: 'input-1', start_ms: 1000, end_ms: 1100, delta: 'What is next?' });
    client.send({ type: 'session.delegation.created', event_id: 'delegate-1', offset_ms: 1100,
      delegation: { id: 'delegation-1', type: 'delegation', target: 'client' } });
    await until(bus, () => requests.length > 0);
    return requests.at(-1);
  };
  return { server, url, create, hook, delegate, bus, upstream, requests, logs, fetchCalls, stateDir,
    get transportClosed() { return transportClosed; } };
}

test('client mode completes the real local sideband → mocked transport → hook → commentary loop', async t => {
  const f = await fixture(t); const response = await f.create(); assert.equal(response.status, 201);
  assert.deepEqual(await response.json(), { session: { id: 'live_test1' }, transport: { type: 'webrtc', sdp: answer } });
  const client = f.upstream.clients[0];
  assert.equal(client.url, '/v1/live/sessions/live_test1/attach'); assert.equal(client.auth, `Bearer ${apiKey}`);
  const request = await f.delegate();
  assert.match(request.text, /User: What is next\?/);
  const pending = JSON.parse(readFileSync(path.join(f.stateDir, 'pending-request.json')));
  assert.equal(pending.id, request.requestId);
  const hookResponse = await f.hook({ id: request.requestId, message: 'Task Alpha is next.', hookEvent: 'Stop' });
  assert.equal(hookResponse.status, 200); assert.equal((await hookResponse.json()).accepted, true);
  await until(f.bus, () => client.received.some(event => event.type === 'session.commentary.append'));
  assert.deepEqual(client.received.find(event => event.type === 'session.commentary.append'), {
    type: 'session.commentary.append', delegation_id: 'delegation-1', event_id: `ans_${request.requestId}`, content: 'Task Alpha is next.',
  });
  assert.equal(existsSync(path.join(f.stateDir, 'pending-request.json')), false);
  assert.equal((await f.hook({ id: request.requestId, message: 'Duplicate.' })).status, 409);
  const logs = JSON.stringify(f.logs);
  for (const value of [apiKey, hookToken, offer, answer, request.text]) assert.ok(!logs.includes(value));
  assert.ok(!client.received.some(event => event.type === 'session.start'));
});

test('internal hook rejects forwarded identities, wrong bearer, unknown routes and wrong methods', async t => {
  const f = await fixture(t); await f.create(); const request = await f.delegate();
  const body = { id: request.requestId, message: 'Answer.' };
  for (const headers of [{ Authorization: 'Bearer obviously-fake-wrong-token' },
    { 'Tailscale-User-Login': 'user@example.com' }, { 'X-Forwarded-For': '127.0.0.1' }]) {
    assert.equal((await f.hook(body, headers)).status, 403);
  }
  const wrongMethod = await fetch(`${f.url}/internal/hook/stop`, { headers: { Authorization: `Bearer ${hookToken}` } });
  assert.equal(wrongMethod.status, 405); assert.equal(wrongMethod.headers.get('allow'), 'POST');
  assert.equal((await fetch(`${f.url}/internal/unknown`, { headers: { 'X-Forwarded-Host': 'localhost' } })).status, 403);
  assert.equal(f.upstream.clients[0].received.length, 0);
});

test('hook accepts only the same pending ID, timestamp, and age strictly under the configured reply window', async t => {
  let time = 1000;
  const f = await fixture(t, { now: () => time }); await f.create(); const request = await f.delegate();
  const pendingFile = path.join(f.stateDir, 'pending-request.json');
  assert.equal((await f.hook({ id: 'wrong-id', message: 'Wrong.' })).status, 409);
  time = 121_000; assert.equal((await f.hook({ id: request.requestId, message: 'Stale.' })).status, 409);
  time = 999; assert.equal((await f.hook({ id: request.requestId, message: 'Future.' })).status, 409);
  time = 2000;
  writePrivateJson(pendingFile, { id: request.requestId, sentAtMs: 1001 });
  assert.equal((await f.hook({ id: request.requestId, message: 'Altered.' })).status, 409);
  writePrivateJson(pendingFile, { id: request.requestId, sentAtMs: 1000 }); chmodSync(pendingFile, 0o644);
  assert.equal((await f.hook({ id: request.requestId, message: 'Insecure.' })).status, 409);
  chmodSync(pendingFile, 0o600); time = 120_999;
  assert.equal((await f.hook({ id: request.requestId, message: 'Fresh.' })).status, 200);
});

test('replayed event IDs and reflected audio do not duplicate dispatch', async t => {
  const f = await fixture(t); await f.create(); await f.delegate(); const client = f.upstream.clients[0];
  client.send({ type: 'session.input_audio.append', data: 'fake audio' });
  client.send({ type: 'session.output_audio.delta', data: 'fake audio' });
  client.send({ type: 'session.delegation.created', event_id: 'delegate-1', offset_ms: 1100, delegation: { id: 'delegation-1', target: 'client' } });
  const request = f.requests[0]; await f.hook({ id: request.requestId, message: 'One answer.' });
  await until(f.bus, () => client.received.some(event => event.type === 'session.commentary.append'));
  assert.equal(f.requests.length, 1);
  assert.equal(client.received.filter(event => event.type === 'session.commentary.append').length, 1);
});

test('close endpoint authorizes browser Origin and waits for confirmed session.closed', async t => {
  const f = await fixture(t); await f.create(); const client = f.upstream.clients[0];
  const endpoint = `${f.url}/api/session/live_test1/close`;
  assert.equal((await fetch(endpoint)).status, 405);
  assert.equal((await fetch(endpoint, { method: 'POST', headers: { Origin: 'https://evil.example' } })).status, 403);
  const response = await fetch(endpoint, { method: 'POST', headers: { Origin: f.url } });
  assert.equal(response.status, 200); assert.deepEqual(await response.json(), { ok: true, closed: true });
  assert.deepEqual(client.received.map(event => event.type), ['session.close']);
});

test('close before session.started is queued and sends no premature commands', async t => {
  const f = await fixture(t, { autoStart: false }); await f.create(); const client = f.upstream.clients[0];
  const closing = fetch(`${f.url}/api/session/live_test1/close`, { method: 'POST', headers: { Origin: f.url } });
  await until(f.bus, () => f.logs.some(event => event.event === 'session.close_requested'));
  assert.equal(client.received.length, 0);
  client.send({ type: 'session.started' });
  assert.equal((await closing).status, 200);
  assert.deepEqual(client.received.map(event => event.type), ['session.close']);
});

test('a new call closes the prior call before creating another upstream session', async t => {
  const f = await fixture(t); assert.equal((await f.create()).status, 201); const first = f.upstream.clients[0];
  assert.equal((await f.create()).status, 201);
  assert.equal(f.fetchCalls.length, 2); assert.deepEqual(first.received.map(event => event.type), ['session.close']);
  assert.equal(f.upstream.clients[1].url, '/v1/live/sessions/live_test2/attach');
});

test('unconfirmed prior closure blocks a new billed call', async t => {
  const f = await fixture(t, { autoClose: false }); await f.create();
  const response = await f.create(); assert.equal(response.status, 503);
  assert.equal(f.fetchCalls.length, 1);
  assert.match(JSON.stringify(f.logs), /session.close_unconfirmed/);
});

test('hard session cap sends session.close without a browser request', async t => {
  const f = await fixture(t, { env: { VOICE_MAX_SESSION_MS: '200' } });
  assert.equal((await f.create()).status, 201); const client = f.upstream.clients[0];
  await until(f.bus, () => client.received.some(event => event.type === 'session.close'));
  assert.equal(client.received.filter(event => event.type === 'session.close').length, 1);
});

test('server shutdown closes the sideband and cancels a pending Orchestrator request', async t => {
  const f = await fixture(t); await f.create(); const request = await f.delegate();
  assert.equal(await f.server.shutdown(), true); assert.equal(request.signal.aborted, true); assert.equal(f.transportClosed, true);
  assert.equal(existsSync(path.join(f.stateDir, 'pending-request.json')), false);
  assert.equal((await f.create()).status, 503);
});

test('simultaneous create attempts do not create concurrent upstream sessions', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const f = await fixture(t, { fetchGate: gate }); const first = f.create();
  await until(f.bus, () => f.fetchCalls.length === 1);
  assert.equal((await f.create()).status, 409); assert.equal(f.fetchCalls.length, 1);
  release(); assert.equal((await first).status, 201);
});

test('sideband setup errors never copy credentials into the HTTP response or logs', async t => {
  class FailingWebSocket { constructor() { throw new Error(apiKey); } }
  const f = await fixture(t, { WebSocketImpl: FailingWebSocket });
  for (let attempt = 0; attempt < 3; attempt++) {
    const response = await f.create(); assert.equal(response.status, 502);
    assert.ok(!(await response.text()).includes(apiKey));
  }
  assert.equal(f.fetchCalls.length, 3); assert.ok(!JSON.stringify(f.logs).includes(apiKey));
});

for (const signal of ['SIGINT', 'SIGTERM']) test(`CLI ${signal} closes the active local sideband before exiting`, async t => {
  const f = await fixture(t);
  const bootstrap = path.join(f.stateDir, 'mock-runtime.mjs'), keyPath = path.join(f.stateDir, 'fake-key');
  const hcPath = path.join(f.stateDir, 'hc');
  writeFileSync(hcPath, `#!/bin/sh
printf '{"state":"finished"}'
`, { mode: 0o700 });
  writeFileSync(keyPath, apiKey, { mode: 0o600 });
  writeFileSync(bootstrap, `const NativeWebSocket = globalThis.WebSocket;
    globalThis.WebSocket = class extends NativeWebSocket {
      constructor(url, options) { super(process.env.VOICE_TEST_WS_ORIGIN + new URL(url).pathname, options); }
    };
    globalThis.fetch = async () => new Response(JSON.stringify({ session: { id: 'live_cli' },
      transport: { type: 'webrtc', sdp: 'v=0-fake-answer' } }), { status: 201 });\n`, { mode: 0o600 });
  const child = spawn(process.execPath, ['--import', bootstrap, new URL('../src/server.mjs', import.meta.url).pathname], {
    env: { ...process.env, HOST: '127.0.0.1', PORT: '0', VOICE_MODE: 'client', OPENAI_KEY_FILE: keyPath,
      VOICE_STATE_DIR: f.stateDir, VOICE_HC_BIN: hcPath, PATH: `${f.stateDir}${path.delimiter}${process.env.PATH}`, VOICE_TEST_WS_ORIGIN: f.upstream.origin }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL'); });
  let output = '', buffered = '', port;
  child.stdout.on('data', chunk => {
    output += chunk; buffered += chunk;
    const lines = buffered.split('\n'); buffered = lines.pop();
    for (const line of lines) {
      const event = JSON.parse(line); if (event.event === 'server.listening') port = event.port;
    }
    f.bus.emit('change');
  });
  child.stderr.on('data', chunk => { output += chunk; });
  await until(f.bus, () => port);
  const url = `http://127.0.0.1:${port}`;
  assert.equal((await fetch(`${url}/api/session`, { method: 'POST', headers: { Origin: url, 'Content-Type': 'application/json' },
    body: JSON.stringify({ sdp: offer }) })).status, 201);
  const client = f.upstream.clients.at(-1);
  const exited = once(child, 'exit');
  const timer = setTimeout(() => child.kill('SIGKILL'), 3000);
  child.kill(signal);
  const [code, terminatedBy] = await exited; clearTimeout(timer);
  assert.equal(code, 0); assert.equal(terminatedBy, null);
  assert.deepEqual(client.received.map(event => event.type), ['session.close']);
  assert.ok(!output.includes(apiKey)); assert.ok(!output.includes(hookToken));
  const logPath = path.join(f.stateDir, 'server.jsonl');
  const persisted = readFileSync(logPath, 'utf8').trim().split('\n').map(JSON.parse);
  assert.ok(persisted.some(entry => entry.event === 'server.listening'));
  assert.equal(persisted.filter(entry => entry.event === 'session.usage' && entry.sessionId === 'live_cli').length, 1);
  assert.equal(statSync(logPath).mode & 0o777, 0o600);
});

test('a transient attachment failure does not wedge the next session creation', async t => {
  const f = await fixture(t, { failAttachments: 1 });
  assert.equal((await f.create()).status, 502);
  assert.equal((await f.create()).status, 201);
  assert.equal(f.fetchCalls.length, 2);
  const first = await fetch(`${f.url}/api/session/live_test1/status`);
  const status = await first.json();
  assert.equal(status.state, 'ended'); assert.equal(status.closed, true);
});

test('failed closure is retryable through a reattached sideband and is not cached forever', async t => {
  const f = await fixture(t, { autoClose: false }); await f.create();
  const endpoint = `${f.url}/api/session/live_test1/close`;
  const close = () => fetch(endpoint, { method: 'POST', headers: { Origin: f.url } });
  assert.equal((await close()).status, 504);
  const ended = await (await fetch(`${f.url}/api/session/live_test1/status`)).json();
  assert.equal(ended.state, 'ended'); assert.equal(ended.closed, false);
  f.upstream.setAutoClose(true);
  assert.equal((await close()).status, 200);
  assert.equal(f.upstream.clients.length, 2);
  assert.equal(f.upstream.clients[1].url, '/v1/live/sessions/live_test1/attach');
  assert.equal(f.upstream.clients[1].received.filter(event => event.type === 'session.close').length, 1);
  assert.equal((await (await fetch(`${f.url}/api/session/live_test1/status`)).json()).closed, true);
  assert.equal((await f.create()).status, 201);
});

test('mid-call sideband loss ends the bridge, reports browser status and allows reconnect', async t => {
  const f = await fixture(t); await f.create(); const request = await f.delegate();
  f.upstream.clients[0].socket.destroy();
  await until(f.bus, () => f.logs.some(event => event.event === 'session.closed' && event.sessionId === 'live_test1'));
  const response = await fetch(`${f.url}/api/session/live_test1/status`);
  const status = await response.json();
  assert.equal(status.state, 'ended'); assert.equal(status.reason, 'sideband_lost'); assert.equal(status.closed, true);
  assert.equal(request.signal.aborted, true);
  assert.equal(existsSync(path.join(f.stateDir, 'pending-request.json')), false);
  assert.equal((await f.create()).status, 201);
});

test('session status uses normal client authorization and exposes no credentials', async t => {
  const f = await fixture(t); await f.create(); const endpoint = `${f.url}/api/session/live_test1/status`;
  assert.equal((await fetch(endpoint, { headers: { 'Tailscale-User-Login': 'user@example.com' } })).status, 403);
  assert.equal((await fetch(endpoint, { method: 'POST', headers: { Origin: f.url } })).status, 405);
  const response = await fetch(endpoint); assert.equal(response.status, 200);
  const body = await response.text(); assert.ok(!body.includes(apiKey)); assert.ok(!body.includes(hookToken));
});

test('unconfirmed close retries stop and are pruned at the configured session deadline', async t => {
  const f = await fixture(t, { autoClose: false, env: { VOICE_MAX_SESSION_MS: '500' }, closeRetryMs: 20 });
  assert.equal((await f.create()).status, 201);
  const endpoint = `${f.url}/api/session/live_test1`;
  assert.equal((await fetch(`${endpoint}/close`, { method: 'POST', headers: { Origin: f.url } })).status, 504);
  await until(f.bus, () => f.logs.some(event => event.event === 'session.pruned' && event.sessionId === 'live_test1'));
  const attempts = f.upstream.clients.length;
  assert.ok(attempts >= 2);
  assert.equal((await fetch(`${endpoint}/status`)).status, 404);
  assert.equal((await fetch(`${endpoint}/close`, { method: 'POST', headers: { Origin: f.url } })).status, 404);
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(f.upstream.clients.length, attempts);
});

test('confirmed finished sessions are pruned after the short browser-status retention window', async t => {
  const f = await fixture(t, { statusRetentionMs: 20 }); await f.create();
  const endpoint = `${f.url}/api/session/live_test1`;
  assert.equal((await fetch(`${endpoint}/close`, { method: 'POST', headers: { Origin: f.url } })).status, 200);
  await until(f.bus, () => f.logs.some(event => event.event === 'session.pruned' && event.sessionId === 'live_test1'));
  assert.equal((await fetch(`${endpoint}/status`)).status, 404);
  assert.equal((await fetch(`${endpoint}/close`, { method: 'POST', headers: { Origin: f.url } })).status, 404);
  assert.equal((await f.create()).status, 201);
});

test('filler and a queued follow-up leave the sent request eligible for its HTTP hook reply', async t => {
  const f = await fixture(t); await f.create(); const first = await f.delegate();
  await until(f.bus, () => f.logs.some(event => event.event === 'sent' && event.requestId === first.requestId));
  const client = f.upstream.clients[0];
  client.send({ type: 'session.input_transcript.delta', event_id: 'filler-input', start_ms: 5000, end_ms: 5100, delta: 'Go ahead… Hello' });
  client.send({ type: 'session.delegation.created', event_id: 'filler-delegation', offset_ms: 5100, delegation: { id: 'filler', target: 'client' } });
  await until(f.bus, () => client.received.some(event => event.delegation_id === 'filler'));
  client.send({ type: 'session.input_transcript.delta', event_id: 'follow-input', start_ms: 7000, end_ms: 7100, delta: 'What about tomorrow?' });
  client.send({ type: 'session.delegation.created', event_id: 'follow-delegation', offset_ms: 7100, delegation: { id: 'follow-up', target: 'client' } });
  await until(f.bus, () => f.logs.some(event => event.event === 'follow_up_queued'));
  assert.equal(f.requests.length, 1);
  assert.equal(JSON.parse(readFileSync(path.join(f.stateDir, 'pending-request.json'))).id, first.requestId);
  const reply = await f.hook({ id: first.requestId, message: 'The brief is done and the planner is running.' });
  assert.equal(reply.status, 200); assert.equal((await reply.json()).accepted, true);
  await until(f.bus, () => f.requests.length === 2 && client.received.some(event => event.content === 'The brief is done and the planner is running.'));
  assert.match(f.requests[1].text, new RegExp(`Follow-up to ${first.requestId}`));
  assert.ok(!f.requests[1].text.includes('Supersedes'));
  assert.ok(!client.received.some(event => event.content?.includes('another turn')));
  const acceptedIndex = f.logs.findIndex(event => event.event === 'hook_accepted' && event.requestId === first.requestId);
  const followDispatch = f.logs.findIndex(event => event.event === 'dispatch' && event.requestId === f.requests[1].requestId);
  assert.ok(acceptedIndex >= 0 && followDispatch > acceptedIndex);
});

test('successful browser status polls are quiet while failures and other requests remain logged', async t => {
  const f = await fixture(t); await f.create();
  const count = () => f.logs.filter(event => event.event === 'request.completed').length;
  const before = count();
  for (let i = 0; i < 3; i++) assert.equal((await fetch(`${f.url}/api/session/live_test1/status`)).status, 200);
  assert.equal(count(), before);
  assert.equal((await fetch(`${f.url}/api/session/unknown/status`)).status, 404); assert.equal(count(), before + 1);
  assert.equal((await fetch(`${f.url}/api/health`)).status, 200); assert.equal(count(), before + 2);
});

test('session.closed logs upstream active usage once with the configured minute rate', async t => {
  const f = await fixture(t, { autoClose: false, env: { VOICE_USD_PER_MINUTE: '0.12' } });
  await f.create();
  f.upstream.clients[0].send({ type: 'session.closed', reason: 'session_limit', usage: { seconds: 90 } });
  await until(f.bus, () => f.logs.some(entry => entry.event === 'session.usage'));
  await f.server.shutdown();
  const usage = f.logs.filter(entry => entry.event === 'session.usage');
  assert.equal(usage.length, 1);
  assert.deepEqual({ ...usage[0], ts: undefined }, { ts: undefined, event: 'session.usage', sessionId: 'live_test1',
    reason: 'session_limit', usageSeconds: 90, estUsd: 0.18 });
});

test('shutdown without session.closed records previously known usage once without estimating active time', async t => {
  const f = await fixture(t, { autoClose: false }); await f.create();
  f.upstream.clients[0].send({ type: 'session.usage', usage: { seconds: 24 } });
  // A following delegation is observed after the usage event on the same socket.
  await f.delegate(); await f.server.shutdown(); await f.server.shutdown();
  const usage = f.logs.filter(entry => entry.event === 'session.usage');
  assert.equal(usage.length, 1); assert.equal(usage[0].reason, 'server_shutdown');
  assert.equal(usage[0].usageSeconds, 24); assert.equal(usage[0].estUsd, 0.02);
});

test('an unconfirmed end with no upstream usage does not invent billable usage', async t => {
  const f = await fixture(t, { autoClose: false }); await f.create(); await f.server.shutdown();
  assert.equal(f.logs.filter(entry => entry.event === 'session.usage').length, 0);
});


test('a live session speaks blocked reminders without a delegation and exposes only safe banner state', async t => {
  let state = { state: 'blocked', kind: 'question', text: 'private dialog text' };
  const f = await fixture(t, { env: { VOICE_BLOCKED_POLL_MS: '10', VOICE_BLOCKED_REPEAT_MS: '40' }, readOrchestratorStatus: async () => state });
  await f.create(); const client = f.upstream.clients[0];
  await until(f.bus, () => client.received.filter(event => event.type === 'session.instructions.append').length >= 2);
  const notices = client.received.filter(event => event.type === 'session.instructions.append');
  assert.ok(notices.every(event => event.delegation_id === null && event.content.includes('a question')));
  assert.ok(!JSON.stringify([client.received, f.logs]).includes('private dialog text'));
  assert.equal(new Set(notices.map(event => event.event_id)).size, notices.length);
  const status = await (await fetch(`${f.url}/api/session/live_test1/status`)).json();
  assert.deepEqual(status.orchestrator, { state: 'blocked', kind: 'question' });
  state = { state: 'working' };
  await until(f.bus, () => f.logs.some(entry => entry.event === 'orchestrator.unblocked'));
  await until(f.bus, () => client.received.some(event => event.content?.includes("Thanks, it's clear now")));
  assert.equal(client.received.filter(event => event.content?.includes("Thanks, it's clear now")).length, 1);
  await f.server.shutdown();
});
