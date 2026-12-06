import type { AddressInfo, Socket } from 'node:net';
import type { TestContext } from 'node:test';
import type { AlertPollerOptions } from '../src/alert-poller.ts';
import type { TimerHandle } from '../src/blocked-alerts.ts';
import type { SidebandSocketConstructor } from '../src/openai-live.ts';
import type { HcExecFile, TransportRequest, TransportResult } from '../src/orchestrator-transport.ts';
import type { CreateAppServerOptions, ServerLogEntry } from '../src/server.ts';
import type { TelemetryClient } from '../src/telemetry.ts';
import { escalationReply } from '../bin/escalation-reply.ts';
import { recordHandback } from '../hooks/record-escalation-handback.ts';
import { reserveEscalation, finishEscalation, wasEscalationSent } from '../src/secretary-escalations.ts';
import net from 'node:net';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '../src/config.ts';
import { createAppServer, main } from '../src/server.ts';
import { writePrivateJson } from '../src/private-state.ts';
import { stopVoiceReply } from '../hooks/stop-voice-reply.ts';
import { injectVoiceInbox } from '../hooks/inject-voice-inbox.ts';
import { checkInbox } from '../bin/inbox-check.ts';
import { readInbox, VoiceInbox } from '../src/inbox.ts';
import { createTelemetry, parseTraceparent, SAFE_ATTRIBUTE_KEYS } from '../src/telemetry.ts';
import { emitHookError } from '../src/hook-telemetry.ts';
import { gateSecretarySendMessage, recordSecretarySendMessage } from '../hooks/gate-secretary-send-message.ts';
import { VoiceBridge } from '../src/bridge.ts';

interface SidebandClientMock {
  url: string | undefined;
  auth: string | undefined;
  received: (Record<string, unknown> & { type?: string; event_id?: string; delegation_id?: string | null; content?: string })[];
  send: (event: Record<string, unknown>) => boolean;
  socket: Socket;
}

interface M4bLogRow extends ServerLogEntry {
  sessionId?: string | null;
  requestId?: string;
  reason?: string;
  usageSeconds?: number;
  estUsd?: number;
  close_reason?: string;
  status?: number | string;
  hookEvent?: string;
  state?: string;
  trace_id?: string;
  span_id?: string;
  'orch.session_id'?: string;
  orch_handback_ms?: number;
  orch_work_ms?: number;
  secretary_return_ms?: number;
  input_mode?: string;
  kind?: string;
  telemetryEnabled?: boolean;
  deliveryTarget?: string;
  announcerTarget?: string;
  errorClass?: string;
  source?: string;
}

interface FixtureOptions {
  autoStart?: boolean;
  autoClose?: boolean;
  prepareStateDir?: (stateDir: string) => void;
  env?: NodeJS.ProcessEnv;
  failAttachments?: number;
  readManagedTerminalsImpl?: CreateAppServerOptions['readManagedTerminalsImpl'];
  now?: () => number;
  closeTimeoutMs?: number;
  WebSocketImpl?: SidebandSocketConstructor;
  closeRetryMs?: number;
  statusRetentionMs?: number;
  serverHeartbeatMs?: number;
  sessionHeartbeatMs?: number;
  hookIdleSettleMs?: number;
  screenStabilityMs?: number;
  deliverySetTimer?: CreateAppServerOptions['deliverySetTimer'];
  deliveryClearTimer?: CreateAppServerOptions['deliveryClearTimer'];
  alertPollerFactory?: CreateAppServerOptions['alertPollerFactory'];
  bridgeSetTimer?: CreateAppServerOptions['bridgeSetTimer'];
  bridgeClearTimer?: CreateAppServerOptions['bridgeClearTimer'];
  sessionSetTimer?: CreateAppServerOptions['sessionSetTimer'];
  sessionClearTimer?: CreateAppServerOptions['sessionClearTimer'];
  readTargetImpl?: CreateAppServerOptions['readTargetImpl'];
  readOrchestratorStatus?: CreateAppServerOptions['readOrchestratorStatus'];
  telemetry?: TelemetryClient;
  hcExecFileImpl?: HcExecFile;
  sendResult?: TransportResult;
  fetchImpl?: typeof fetch;
  fetchGate?: Promise<void>;
}

interface OtlpAttr {
  key: string;
  value: { stringValue?: string; intValue?: string; boolValue?: boolean; doubleValue?: number };
}

interface OtlpSpan {
  name: string;
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: OtlpAttr[];
}

interface OtlpLog {
  body?: { stringValue?: string };
  attributes: OtlpAttr[];
}

interface OtlpMetric {
  name: string;
  sum?: { dataPoints?: { attributes?: OtlpAttr[] }[] };
}

interface OtlpPayload {
  resourceSpans?: { scopeSpans?: { spans?: OtlpSpan[] }[] }[];
  resourceMetrics?: { scopeMetrics?: { metrics?: OtlpMetric[] }[] }[];
  resourceLogs?: { scopeLogs?: { logRecords?: OtlpLog[] }[] }[];
}

interface StatusBody {
  state?: string;
  closed?: boolean;
  reason?: string;
  usageSeconds?: number;
  orchestrator?: { state: string; kind?: string };
  target?: { terminal: string };
  activity?: { phase: string; elapsedMs: number; floorState: string; activeEscalations: number };
}

interface HookResponseBody {
  accepted?: boolean;
  duplicate?: boolean;
  reason?: string;
  state?: string;
  ignored?: boolean;
  entry?: { id: string; state: string } | null;
  reply?: { duplicate?: boolean };
  updates?: { accepted?: boolean }[];
}

interface InboxEntryRow {
  id: string;
  state: string;
  replySpoken?: boolean;
  replyState?: string;
  replyText?: string;
  spokenText?: string;
  escalated?: boolean;
  escalationSentAtMs?: number | null;
  sessionId?: string | null;
  updates?: { replyState?: string }[];
}

type JsonRecord = Record<string, unknown>;
type HookContextOut = { hookSpecificOutput: { hookEventName: string; additionalContext: string } };
type HookHeaders = Record<string, string>;

const apiKey = 'obviously-fake-openai-key-not-a-credential';
const hookToken = 'obviously-fake-server-hook-token';
const offer = 'v=0\r\ns=fake-offer\r\n', answer = 'v=0\r\ns=fake-answer\r\n';

function until(bus: EventEmitter, predicate: () => unknown) {
  if (predicate()) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const check = () => { if (predicate()) { clearTimeout(timer); bus.off('change', check); resolve(); } };
    const timer = setTimeout(() => { bus.off('change', check); reject(new Error('Local mock condition timed out')); }, 5000);
    bus.on('change', check); check();
  });
}

function frame(payload: unknown, opcode = 1) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(JSON.stringify(payload));
  let header: Buffer;
  if (data.length < 126) { header = Buffer.from([0x80 | opcode, data.length]); }
  else { header = Buffer.alloc(4); header[0] = 0x80 | opcode; header[1] = 126; header.writeUInt16BE(data.length, 2); }
  return Buffer.concat([header, data]);
}

async function mockSideband(bus: EventEmitter, { autoStart = true, autoClose = true }: { autoStart?: boolean; autoClose?: boolean } = {}) {
  const clients: SidebandClientMock[] = [], sockets = new Set<Socket>();
  const server = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
  server.on('upgrade', (req, rawSocket, head) => {
    const socket = rawSocket as Socket;
    sockets.add(socket); socket.on('close', () => sockets.delete(socket)); socket.on('error', () => {});
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const client: SidebandClientMock = { url: req.url, auth: req.headers.authorization, received: [],
      send: event => socket.write(frame(event)), socket };
    clients.push(client); bus.emit('change');
    let buffered: Buffer = Buffer.alloc(0);
    const decode = (chunk: Buffer) => {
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
  const port = (server.address() as AddressInfo).port;
  class LocalWebSocket extends WebSocket {
    constructor(url: string | URL, options?: string | string[] | { headers?: Record<string, string> }) {
      const remote = new URL(url);
      assert.equal(remote.origin, 'wss://api.openai.com');
      super(`ws://127.0.0.1:${port}${remote.pathname}`, options as string | string[] | undefined);
    }
  }
  return { clients, origin: `ws://127.0.0.1:${port}`, WebSocketImpl: LocalWebSocket as unknown as SidebandSocketConstructor,
    setAutoClose: (value: boolean) => { autoClose = value; },
    close: () => new Promise<void>(resolve => { for (const socket of sockets) socket.destroy(); server.close(() => resolve()); }) };
}

function mockHcForCli(stateDir: string) {
  const file = path.join(stateDir, 'mock-hc');
  writeFileSync(file, `#!/bin/sh
case "$1" in
  get) printf '%s' '{"address":"fake-orch","state":"live","status":{"app":"claude-code","state":"idle"}}' ;;
  ls) printf '%s' '{"terminals":[]}' ;;
  *) exit 97 ;;
esac
`, { mode: 0o700 });
  return file;
}

async function fixture(t: TestContext, options: FixtureOptions = {}) {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'voice-server-m4b-'));
  writeFileSync(path.join(stateDir, 'hook-token'), hookToken, { mode: 0o600 });
  options.prepareStateDir?.(stateDir);
  const bus = new EventEmitter(); const upstream = await mockSideband(bus, options);
  const logs: M4bLogRow[] = [], requests: TransportRequest[] = [], fetchCalls: { url: string | URL | Request; init?: RequestInit }[] = [];
  const config = { ...loadConfig({ PORT: '0', VOICE_MODE: 'client', VOICE_SETTINGS_PATH: path.join(stateDir, 'settings.json'), VOICE_STATE_DIR: stateDir, ...options.env }),
    transcriptGraceMs: 0, transcriptMaxGraceMs: 0 };
  let failures = options.failAttachments || 0;
  const BaseWs = upstream.WebSocketImpl;
  class RecoveringWebSocket extends BaseWs {
    constructor(...args: ConstructorParameters<SidebandSocketConstructor>) { if (failures-- > 0) throw new Error('fake transient failure'); super(...args); }
  }
  let transportClosed = false;
  const server = createAppServer({ readManagedTerminalsImpl: options.readManagedTerminalsImpl ?? (async () => []), config, apiKey, stateDir, now: options.now,
    closeTimeoutMs: options.closeTimeoutMs ?? 50, WebSocketImpl: options.WebSocketImpl || (RecoveringWebSocket as unknown as SidebandSocketConstructor),
    closeRetryMs: options.closeRetryMs, statusRetentionMs: options.statusRetentionMs,
    serverHeartbeatMs: options.serverHeartbeatMs, sessionHeartbeatMs: options.sessionHeartbeatMs,
    hookIdleSettleMs: options.hookIdleSettleMs, screenStabilityMs: options.screenStabilityMs,
    deliverySetTimer: options.deliverySetTimer, deliveryClearTimer: options.deliveryClearTimer,
    alertPollerFactory: options.alertPollerFactory,
    bridgeSetTimer: options.bridgeSetTimer, bridgeClearTimer: options.bridgeClearTimer,
    sessionSetTimer: options.sessionSetTimer, sessionClearTimer: options.sessionClearTimer,
    readTargetImpl: options.readTargetImpl ?? (async () => ({ state: 'live', address: 'fake-orch', status: { app: 'claude-code', state: 'idle' } })),
    readOrchestratorStatus: options.readOrchestratorStatus, telemetry: options.telemetry,
    log: entry => { logs.push(entry); bus.emit('change'); },
    hcExecFileImpl: options.hcExecFileImpl,
    transport: options.hcExecFileImpl ? undefined : { send: async request => { requests.push(request); bus.emit('change'); return options.sendResult || { status: 'sent' }; },
      close: () => { transportClosed = true; } },
    fetchImpl: options.fetchImpl ?? (async (url, init) => {
      fetchCalls.push({ url, init }); bus.emit('change');
      if (options.fetchGate) await options.fetchGate;
      return new Response(JSON.stringify({ session: { id: `live_test${fetchCalls.length}` }, transport: { type: 'webrtc', sdp: answer } }), { status: 201 });
    }) });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => {
    await server.shutdown();
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    await upstream.close(); rmSync(stateDir, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const create = (inputMode = 'hands_free') => fetch(`${url}/api/session`, { method: 'POST', headers: { Origin: url, 'Content-Type': 'application/json' }, body: JSON.stringify({ sdp: offer, inputMode }) });
  const hook = (body: Record<string, unknown>, headers: Record<string, string> = {}) => fetch(`${url}/internal/hook/stop`, { method: 'POST',
    headers: { Authorization: `Bearer ${hookToken}`, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ sessionId: 'fake-orch-session', terminalId: 'fake-orch', interactivePid: 42, ...body }) });
  const delegate = async () => {
    const client = upstream.clients.at(-1)!;
    client.send({ type: 'session.input_transcript.delta', event_id: 'input-1', start_ms: 1000, end_ms: 1100, delta: 'What is next?' });
    client.send({ type: 'session.delegation.created', event_id: 'delegate-1', offset_ms: 1100,
      delegation: { id: 'delegation-1', type: 'delegation', target: 'client' } });
    await until(bus, () => requests.length > 0);
    return requests.at(-1)!;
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
  const pending = readInbox(f.stateDir).get(request.requestId);
  assert.equal(pending.id, request.requestId);
  const hookResponse = await f.hook({ id: request.requestId, message: 'Task Alpha is next.', hookEvent: 'Stop' });
  assert.equal(hookResponse.status, 200); assert.equal(((await hookResponse.json()) as HookResponseBody).accepted, true);
  await until(f.bus, () => client.received.some(event => event.type === 'session.commentary.append'));
  assert.deepEqual(client.received.find(event => event.type === 'session.commentary.append'), {
    type: 'session.commentary.append', delegation_id: 'delegation-1', event_id: `ans_${request.requestId}`, content: 'Task Alpha is next.',
  });
  assert.equal(existsSync(path.join(f.stateDir, 'pending-request.json')), false);
  assert.deepEqual(await (await f.hook({ id: request.requestId, message: 'Duplicate.' })).json(), { accepted: false, duplicate: true });
  const logs = JSON.stringify(f.logs);
  for (const value of [apiKey, hookToken, offer, answer, request.text]) assert.ok(!logs.includes(value));
  assert.ok(!client.received.some(event => event.type === 'session.start'));
});

test('internal hook rejects forwarded identities, wrong bearer, unknown routes and wrong methods', async t => {
  const f = await fixture(t); await f.create(); const request = await f.delegate();
  const body = { id: request.requestId, message: 'Answer.' };
  for (const headers of [{ Authorization: 'Bearer obviously-fake-wrong-token' },
    { 'Tailscale-User-Login': 'user@example.com' }, { 'X-Forwarded-For': '127.0.0.1' }] as HookHeaders[]) {
    assert.equal((await f.hook(body, headers)).status, 403);
  }
  const wrongMethod = await fetch(`${f.url}/internal/hook/stop`, { headers: { Authorization: `Bearer ${hookToken}` } });
  assert.equal(wrongMethod.status, 405); assert.equal(wrongMethod.headers.get('allow'), 'POST');
  assert.equal((await fetch(`${f.url}/internal/unknown`, { headers: { 'X-Forwarded-Host': 'localhost' } })).status, 403);
  assert.equal(f.upstream.clients[0].received.length, 0);
});

test('reply deadline creates a persistent late answer drained through the floor-gated outbox, while inbox expiry rejects stale requests', async t => {
  let time = 1000;
  const f = await fixture(t, { now: () => time }); await f.create(); const request = await f.delegate();
  assert.equal((await f.hook({ id: 'wrong-id', message: 'Wrong.' })).status, 409);
  time = 121_000;
  const response = await f.hook({ id: request.requestId, message: 'Late answer.\n\nTyped details.' });
  assert.equal(response.status, 200); assert.equal(((await response.json()) as HookResponseBody).accepted, true);
  const entry = readInbox(f.stateDir).get(request.requestId)!;
  assert.equal(entry.late, true); assert.equal(entry.replySpoken, false);
  assert.equal(entry.replyText, 'Late answer.\n\nTyped details.'); assert.equal(entry.spokenText, 'Late answer.');
  assert.equal(entry.lateSurfacedAtMs, null);
  const client = f.upstream.clients[0];
  await until(f.bus, () => client.received.some(event => event.type === 'session.commentary.append'));
  const event = client.received.find(event => event.type === 'session.commentary.append')!;
  assert.equal(event.delegation_id, null); assert.equal(event.content, 'Late answer.');
  assert.ok(!client.received.some(item => item.type === 'session.instructions.append'));
  assert.ok(!client.received.some(item => item.type === 'session.thinking.append'));
  client.send({ type: 'session.output_transcript.delta', event_id: 'late-out', start_ms: 122_000, end_ms: 122_500, delta: 'Late answer.' });
  await until(f.bus, () => readInbox(f.stateDir).get(request.requestId).replySpoken === true);
  assert.equal(readInbox(f.stateDir).get(request.requestId).replyState, 'spoken');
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
  await until(f.bus, () => f.logs.some(row => row.event === 'session.closed'));
  const status = await (await fetch(`${f.url}/api/session/live_test1/status`)).json() as StatusBody;
  assert.equal(status.state, 'ended'); assert.equal(status.closed, true);
  assert.equal(status.reason, 'session_limit');
});

test('server shutdown closes the sideband and cancels a pending Orchestrator request', async t => {
  const f = await fixture(t); await f.create(); const request = await f.delegate();
  assert.equal(await f.server.shutdown(), true); assert.equal(request.signal!.aborted, true); assert.equal(f.transportClosed, true);
  assert.equal(existsSync(path.join(f.stateDir, 'pending-request.json')), false);
  assert.equal((await f.create()).status, 503);
});

test('simultaneous create attempts do not create concurrent upstream sessions', async t => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const f = await fixture(t, { fetchGate: gate }); const first = f.create();
  await until(f.bus, () => f.fetchCalls.length === 1);
  assert.equal((await f.create()).status, 409); assert.equal(f.fetchCalls.length, 1);
  release(); assert.equal((await first).status, 201);
});

test('client disconnect mid-POST /api/session immediately closes the billed upstream session and records session_closed_during_setup', async t => {
  let release!: () => void, bus: EventEmitter | undefined;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const endedSpans: { name: string; attrs: Record<string, unknown> }[] = [];
  const telemetry: TelemetryClient = {
    enabled: true,
    log() { return true; },
    counter() { return true; },
    startSpan(name) {
      return {
        traceId: 'a'.repeat(32),
        spanId: 'b'.repeat(16),
        traceFlags: 1,
        traceparent: `00-${'a'.repeat(32)}-${'b'.repeat(16)}-01`,
        end(attrs) { endedSpans.push({ name, attrs: attrs ?? {} }); bus?.emit('change'); return true; },
      };
    },
    flush: async () => {},
    close: async () => {},
  };
  const f = await fixture(t, { fetchGate: gate, telemetry });
  bus = f.bus;
  let serverSawClose = false;
  f.server.once('connection', socket => {
    socket.once('close', () => { serverSawClose = true; f.bus.emit('change'); });
  });
  const req = http.request(`${f.url}/api/session`, {
    method: 'POST',
    headers: { Origin: f.url, 'Content-Type': 'application/json', Connection: 'close' },
  });
  req.on('error', () => {});
  req.end(JSON.stringify({ sdp: offer, inputMode: 'hands_free' }));

  await until(f.bus, () => f.fetchCalls.length === 1);
  req.destroy();
  await until(f.bus, () => serverSawClose);
  release();

  await until(f.bus, () => endedSpans.some(span => span.name === 'voice.session.create'));
  await until(f.bus, () => f.logs.some(row => row.event === 'session.closed' && row.sessionId === 'live_test1'));
  assert.equal(f.upstream.clients.length, 1);
  assert.deepEqual(f.upstream.clients[0].received.map(event => event.type), ['session.close']);
  const createSpan = endedSpans.find(span => span.name === 'voice.session.create')!;
  assert.equal(createSpan.attrs['voice.session_id'], 'live_test1');
  assert.equal(createSpan.attrs['http.status_code'], 503);
  assert.equal(createSpan.attrs.error_class, 'session_closed_during_setup');

  const status = await (await fetch(`${f.url}/api/session/live_test1/status`)).json() as StatusBody;
  assert.equal(status.state, 'ended');
  assert.equal(status.closed, true);

  const followUp = await f.create();
  assert.equal(followUp.status, 201);
  assert.equal(((await followUp.json()) as { session: { id: string } }).session.id, 'live_test2');
});

test('server shutdown mid-POST /api/session closes the new upstream session, returns 503, and records session_closed_during_setup', async t => {
  let release!: () => void, bus: EventEmitter | undefined;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const endedSpans: { name: string; attrs: Record<string, unknown> }[] = [];
  const telemetry: TelemetryClient = {
    enabled: true,
    log() { return true; },
    counter() { return true; },
    startSpan(name) {
      return {
        traceId: 'a'.repeat(32),
        spanId: 'b'.repeat(16),
        traceFlags: 1,
        traceparent: `00-${'a'.repeat(32)}-${'b'.repeat(16)}-01`,
        end(attrs) { endedSpans.push({ name, attrs: attrs ?? {} }); bus?.emit('change'); return true; },
      };
    },
    flush: async () => {},
    close: async () => {},
  };
  const f = await fixture(t, { fetchGate: gate, telemetry });
  bus = f.bus;
  const pendingCreate = f.create();
  await until(f.bus, () => f.fetchCalls.length === 1);
  const shuttingDown = f.server.shutdown();
  release();

  const [createRes, shutdownConfirmed] = await Promise.all([pendingCreate, shuttingDown]);
  assert.equal(createRes.status, 503);
  assert.deepEqual(await createRes.json(), { error: 'Session closed during setup' });
  assert.equal(shutdownConfirmed, true);
  assert.equal(f.upstream.clients.length, 1);
  assert.deepEqual(f.upstream.clients[0].received.map(event => event.type), ['session.close']);
  const createSpan = endedSpans.find(span => span.name === 'voice.session.create')!;
  assert.equal(createSpan.attrs['voice.session_id'], 'live_test1');
  assert.equal(createSpan.attrs['http.status_code'], 503);
  assert.equal(createSpan.attrs.error_class, 'session_closed_during_setup');
});

test('sideband setup errors never copy credentials into the HTTP response or logs', async t => {
  class FailingWebSocket { constructor() { throw new Error(apiKey); } }
  const f = await fixture(t, { WebSocketImpl: FailingWebSocket as unknown as SidebandSocketConstructor });
  for (let attempt = 0; attempt < 3; attempt++) {
    const response = await f.create(); assert.equal(response.status, 502);
    assert.ok(!(await response.text()).includes(apiKey));
  }
  assert.equal(f.fetchCalls.length, 3); assert.ok(!JSON.stringify(f.logs).includes(apiKey));
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) test(`CLI ${signal} closes the active local sideband before exiting`, async t => {
  const f = await fixture(t);
  const bootstrap = path.join(f.stateDir, 'mock-runtime.mjs'), keyPath = path.join(f.stateDir, 'fake-key');
  writeFileSync(keyPath, apiKey, { mode: 0o600 });
  writeFileSync(bootstrap, `const NativeWebSocket = globalThis.WebSocket;
    globalThis.WebSocket = class extends NativeWebSocket {
      constructor(url, options) { super(process.env.VOICE_TEST_WS_ORIGIN + new URL(url).pathname, options); }
    };
    globalThis.fetch = async () => new Response(JSON.stringify({ session: { id: 'live_cli' },
      transport: { type: 'webrtc', sdp: 'v=0-fake-answer' } }), { status: 201 });\n`, { mode: 0o600 });
  const child = spawn(process.execPath, ['--import', bootstrap, new URL('../src/server.ts', import.meta.url).pathname], {
    env: { ...process.env, HOST: '127.0.0.1', PORT: '0', VOICE_MODE: 'client', OPENAI_KEY_FILE: keyPath,
      VOICE_STATE_DIR: f.stateDir, VOICE_TEST_WS_ORIGIN: f.upstream.origin,
      VOICE_HC_BIN: mockHcForCli(f.stateDir), ORCH_WATCH_HEARTBEAT_PATH: '' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL'); });
  let output = '', buffered = '', port: number | undefined;
  child.stdout.on('data', chunk => {
    output += chunk; buffered += chunk;
    const lines = buffered.split('\n'); buffered = lines.pop() ?? '';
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
  const client = f.upstream.clients.at(-1)!;
  const exited = once(child, 'exit');
  const timer = setTimeout(() => child.kill('SIGKILL'), 3000);
  child.kill(signal);
  const [code, terminatedBy] = await exited; clearTimeout(timer);
  assert.equal(code, 0); assert.equal(terminatedBy, null);
  assert.deepEqual(client.received.map(event => event.type), ['session.close']);
  assert.ok(!output.includes(apiKey)); assert.ok(!output.includes(hookToken));
  const logPath = path.join(f.stateDir, 'server.jsonl');
  const persisted = readFileSync(logPath, 'utf8').trim().split('\n').map(line => JSON.parse(line) as M4bLogRow);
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
  const status = await first.json() as StatusBody;
  assert.equal(status.state, 'ended'); assert.equal(status.closed, true);
});

test('failed closure is retryable through a reattached sideband and is not cached forever', async t => {
  const f = await fixture(t, { autoClose: false }); await f.create();
  const endpoint = `${f.url}/api/session/live_test1/close`;
  const close = () => fetch(endpoint, { method: 'POST', headers: { Origin: f.url } });
  assert.equal((await close()).status, 504);
  const ended = await (await fetch(`${f.url}/api/session/live_test1/status`)).json() as StatusBody;
  assert.equal(ended.state, 'ended'); assert.equal(ended.closed, false);
  f.upstream.setAutoClose(true);
  assert.equal((await close()).status, 200);
  assert.equal(f.upstream.clients.length, 2);
  assert.equal(f.upstream.clients[1].url, '/v1/live/sessions/live_test1/attach');
  assert.equal(f.upstream.clients[1].received.filter(event => event.type === 'session.close').length, 1);
  assert.equal(((await (await fetch(`${f.url}/api/session/live_test1/status`)).json()) as StatusBody).closed, true);
  assert.equal((await f.create()).status, 201);
});

test('mid-call sideband loss ends the bridge, reports browser status and allows reconnect', async t => {
  const f = await fixture(t); await f.create(); const request = await f.delegate();
  f.upstream.clients[0].socket.destroy();
  await until(f.bus, () => f.logs.some(event => event.event === 'session.closed' && event.sessionId === 'live_test1'));
  const response = await fetch(`${f.url}/api/session/live_test1/status`);
  const status = await response.json() as StatusBody;
  assert.equal(status.state, 'ended'); assert.equal(status.reason, 'sideband_lost'); assert.equal(status.closed, true);
  assert.equal(request.signal!.aborted, true);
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

async function waitForWsBarrier(url: string, client: SidebandClientMock, seconds: number) {
  client.send({ type: 'session.usage.updated', event_id: `barrier-${seconds}`, usage: { seconds } });
  const deadline = performance.now() + 5000;
  for (;;) {
    const status = await (await fetch(`${url}/api/session/live_test1/status`)).json() as StatusBody;
    if (status.usageSeconds === seconds) return status;
    assert.ok(performance.now() < deadline, `WebSocket barrier ${seconds} timed out`);
    await new Promise(resolve => setImmediate(resolve));
  }
}

test('unconfirmed close retries stop and are pruned at the configured session deadline', async t => {
  let time = 10_000, seq = 0, useRealTimers = false;
  const timers = new Map<TimerHandle, { fn: () => void; at: number }>();
  let bus: EventEmitter | undefined;
  const f = await fixture(t, {
    autoClose: false,
    now: () => time,
    env: { VOICE_MAX_SESSION_MS: '500' },
    closeTimeoutMs: 100,
    closeRetryMs: 200,
    sessionSetTimer: (fn, ms) => {
      if (useRealTimers) return setTimeout(fn, ms);
      const id = ++seq;
      timers.set(id, { fn, at: time + ms });
      bus?.emit('change');
      return id;
    },
    sessionClearTimer: id => {
      if (id !== undefined && timers.delete(id)) bus?.emit('change');
      else clearTimeout(id);
    },
  });
  bus = f.bus;
  t.after(() => {
    useRealTimers = true;
    for (const [, item] of [...timers]) item.fn();
    timers.clear();
  });
  const advance = async (ms: number) => {
    await new Promise(resolve => setImmediate(resolve));
    const target = time + ms;
    for (;;) {
      const next = [...timers].filter(([, item]) => item.at <= target).sort((a, b) => a[1].at - b[1].at || Number(a[0]) - Number(b[0]))[0];
      if (!next) break;
      timers.delete(next[0]);
      time = next[1].at;
      next[1].fn();
    }
    time = target;
  };
  assert.equal((await f.create()).status, 201);
  const endpoint = `${f.url}/api/session/live_test1`;
  const closeReq = fetch(`${endpoint}/close`, { method: 'POST', headers: { Origin: f.url } });
  await until(f.bus, () => f.upstream.clients[0].received.some(event => event.type === 'session.close') && timers.size === 1);
  await advance(100);
  assert.equal((await closeReq).status, 504);
  assert.equal(timers.size, 1);
  assert.equal([...timers.values()][0].at, 10_300);
  await advance(200);
  await until(f.bus, () => f.upstream.clients.length === 2 && f.upstream.clients[1].received.some(event => event.type === 'session.close'));
  await advance(100);
  await until(f.bus, () => f.logs.filter(event => event.event === 'session.close_unconfirmed' && event.sessionId === 'live_test1').length === 2);
  assert.equal(timers.size, 1);
  assert.equal([...timers.values()][0].at, 10_500);
  await advance(100);
  await until(f.bus, () => f.logs.some(event => event.event === 'session.pruned' && event.sessionId === 'live_test1'));
  const attempts = f.upstream.clients.length;
  assert.equal(attempts, 2);
  assert.equal(timers.size, 0);
  assert.equal((await fetch(`${endpoint}/status`)).status, 404);
  assert.equal((await fetch(`${endpoint}/close`, { method: 'POST', headers: { Origin: f.url } })).status, 404);
  await advance(10_000);
  assert.equal(f.upstream.clients.length, attempts);
  assert.equal(timers.size, 0);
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
  assert.equal(readInbox(f.stateDir).get(first.requestId).state, 'delivered');
  const reply = await f.hook({ id: first.requestId, message: 'The brief is done and the planner is running.' });
  assert.equal(reply.status, 200); assert.equal(((await reply.json()) as HookResponseBody).accepted, true);
  await until(f.bus, () => f.requests.length === 2 && client.received.some(event => event.content?.includes('The brief is done and the planner is running.')));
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
    reason: 'session_limit', usageSeconds: 90, estUsd: 0.18, usage_seconds: 90, cost_usd: 0.18,
    latched_seconds: 0, standby_seconds: 0, idle_seconds: 0, input_mode: 'hands_free', close_reason: 'session_limit' });
});

test('shutdown without session.closed records previously known usage once without estimating active time', async t => {
  const f = await fixture(t, { autoClose: false }); await f.create();
  f.upstream.clients[0].send({ type: 'session.usage', usage: { seconds: 24 } });
  await f.delegate(); await f.server.shutdown(); await f.server.shutdown();
  const usage = f.logs.filter(entry => entry.event === 'session.usage');
  assert.equal(usage.length, 1); assert.equal(usage[0].reason, 'server_shutdown');
  assert.equal(usage[0].usageSeconds, 24); assert.equal(usage[0].estUsd, 0.02);
});

test('an unconfirmed end with no upstream usage records measured wall time as an estimate', async t => {
  const f = await fixture(t, { autoClose: false }); await f.create(); await f.server.shutdown();
  const usage = f.logs.filter(entry => entry.event === 'session.usage');
  assert.equal(usage.length, 1); assert.ok((usage[0].usageSeconds ?? -1) >= 0);
  assert.equal(usage[0].close_reason, 'server_shutdown'); assert.ok(Number.isFinite(usage[0].estUsd));
});

test('blocked voice notices occur once on entry, once per new delegation, and once on clear without instruction appends', async t => {
  let state: { state: string; kind?: string; text?: string } = { state: 'blocked', kind: 'question', text: 'private dialog text' };
  let blockedPolls = 0, workingPolls = 0;
  let time = 10_000, seq = 0, useRealTimers = false;
  const bridgeTimers = new Map<TimerHandle, { fn: () => void; at: number }>();
  let bus: EventEmitter | undefined;
  const f = await fixture(t, {
    now: () => time,
    env: { VOICE_BLOCKED_POLL_MS: '10' },
    bridgeSetTimer: (fn, ms) => {
      if (useRealTimers) return setTimeout(fn, ms);
      const id = ++seq;
      bridgeTimers.set(id, { fn, at: time + ms });
      bus?.emit('change');
      return id;
    },
    bridgeClearTimer: id => {
      if (id !== undefined && !bridgeTimers.delete(id)) clearTimeout(id);
    },
    readOrchestratorStatus: async () => {
      const current = state;
      if (current.state === 'blocked') blockedPolls++;
      if (current.state === 'working') workingPolls++;
      bus?.emit('change');
      return current;
    },
  });
  bus = f.bus;
  t.after(() => { useRealTimers = true; bridgeTimers.clear(); });
  const advanceBridge = (ms: number) => {
    const target = time + ms;
    for (;;) {
      const next = [...bridgeTimers].filter(([, item]) => item.at <= target).sort((a, b) => a[1].at - b[1].at || Number(a[0]) - Number(b[0]))[0];
      if (!next) break;
      bridgeTimers.delete(next[0]);
      time = next[1].at;
      next[1].fn();
    }
    time = target;
  };
  await f.create(); const client = f.upstream.clients[0];
  const notices = () => client.received.filter(event => event.event_id?.startsWith('orch_alert_'));
  await until(f.bus, () => notices().length === 1);
  const blockedAfterEntry = blockedPolls;
  await until(f.bus, () => blockedPolls >= blockedAfterEntry + 3);
  advanceBridge(2000);
  const status = await waitForWsBarrier(f.url, client, 1);
  assert.equal(notices().length, 1);
  assert.equal(notices()[0].type, 'session.commentary.append'); assert.equal(notices()[0].delegation_id, null);
  assert.deepEqual(status.orchestrator, { state: 'blocked', kind: 'question' });
  const delegated = f.delegate();
  await waitForWsBarrier(f.url, client, 2);
  advanceBridge(2000);
  await delegated;
  await until(f.bus, () => notices().length === 2);
  const event = { type: 'session.delegation.created', event_id: 'delegate-2', offset_ms: 2100,
    delegation: { id: 'delegation-2', target: 'client' } };
  client.send(event);
  await waitForWsBarrier(f.url, client, 3);
  advanceBridge(2000);
  await until(f.bus, () => notices().length === 3);
  client.send(event);
  client.send({ ...event, event_id: 'delegate-2-dup' });
  await waitForWsBarrier(f.url, client, 4);
  advanceBridge(2000);
  assert.equal(notices().length, 3);
  assert.deepEqual(notices().slice(1).map(event => event.delegation_id), ['delegation-1', 'delegation-2']);
  assert.ok(notices().slice(1).every(event => event.content === "I'm still waiting on a prompt in my terminal"));
  assert.ok(!JSON.stringify([client.received, f.logs]).includes('private dialog text'));
  assert.ok(!client.received.some(event => event.type === 'session.instructions.append'));
  state = { state: 'working' };
  await until(f.bus, () => workingPolls >= 2);
  advanceBridge(2000);
  await until(f.bus, () => client.received.some(event => event.content === "It's clear now."));
  const workingAfterClear = workingPolls;
  await until(f.bus, () => workingPolls >= workingAfterClear + 2);
  advanceBridge(2000);
  assert.equal((await fetch(`${f.url}/api/session/live_test1/close`, { method: 'POST', headers: { Origin: f.url } })).status, 200);
  assert.equal(notices().length, 4);
  assert.equal(notices().filter(event => event.content === "It's clear now.").length, 1);
});

test('history uses client authorization, no-store, bounds, since filtering, and preserves full replies', async t => {
  const f = await fixture(t); await f.create(); const request = await f.delegate();
  await f.hook({ id: request.requestId, message: 'Spoken summary.\n\nTyped details.' });
  const beforeSpoken = await fetch(`${f.url}/api/history?limit=1&since=0`);
  assert.equal(beforeSpoken.status, 200); assert.equal(beforeSpoken.headers.get('cache-control'), 'no-store');
  const { entries: initial } = await beforeSpoken.json() as { entries: InboxEntryRow[] };
  assert.equal(initial.length, 1); assert.equal(initial[0].replyText, 'Spoken summary.\n\nTyped details.');
  assert.equal(initial[0].spokenText, 'Spoken summary.'); assert.equal(initial[0].replySpoken, false);
  const client = f.upstream.clients[0];
  await until(f.bus, () => client.received.some(event => event.type === 'session.commentary.append' && event.content === 'Spoken summary.'));
  client.send({ type: 'session.output_transcript.delta', event_id: 'unrelated', start_ms: 1500, end_ms: 1600, delta: 'Checking with your orchestrator.' });
  await waitForWsBarrier(f.url, client, 1);
  assert.equal(((await (await fetch(`${f.url}/api/history?limit=1&since=0`)).json()) as { entries: InboxEntryRow[] }).entries[0].replySpoken, false);
  client.send({ type: 'session.output_transcript.delta', event_id: 'matched', start_ms: 2000, end_ms: 2300, delta: 'Spoken summary.' });
  await until(f.bus, () => readInbox(f.stateDir).get(request.requestId)!.replySpoken === true);
  const { entries } = await (await fetch(`${f.url}/api/history?limit=1&since=0`)).json() as { entries: InboxEntryRow[] };
  assert.equal(entries[0].replySpoken, true);
  assert.equal((await fetch(`${f.url}/api/history`, { headers: { 'X-Forwarded-For': '192.0.2.1' } })).status, 403);
  assert.equal((await fetch(`${f.url}/api/history?limit=201`)).status, 400);
  assert.equal((await fetch(`${f.url}/api/history?since=NaN`)).status, 400);
  const empty = await (await fetch(`${f.url}/api/history?since=${Date.now() + 1000}`)).json() as { entries: InboxEntryRow[] };
  assert.deepEqual(empty.entries, []);
  assert.ok(!JSON.stringify(f.logs).includes('Spoken summary'));
  assert.ok(!JSON.stringify(f.logs).includes('Typed details'));
});

test('authenticated hook claim, atomic ack retries, and failed answers use the durable inbox', async t => {
  const f = await fixture(t, { sendResult: { status: 'busy' } }); await f.create(); const request = await f.delegate();
  await until(f.bus, () => f.upstream.clients[0].received.some(event => event.content?.startsWith('Got it')));
  const identity = { sessionId: 'fake-orch-session', terminalId: 'fake-orch', interactivePid: 42 };
  const post = (route: string, body: Record<string, unknown>, token = hookToken) => fetch(`${f.url}/internal/hook/${route}`, { method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...body, hookEvent: route === 'claim' ? 'PostToolUse' : 'UserPromptSubmit' }) });
  assert.equal((await post('claim', identity, 'fake-wrong-token')).status, 403);
  assert.equal((await post('claim', {})).status, 400);
  const claimed = await (await post('claim', identity)).json() as HookResponseBody;
  assert.equal(claimed.entry!.id, request.requestId); assert.equal(claimed.entry!.state, 'acked');
  assert.equal(((await (await post('claim', identity)).json()) as HookResponseBody).entry, null);
  const ack = { ...identity, id: request.requestId };
  assert.equal((await post('ack', ack)).status, 200);
  const before = readFileSync(path.join(f.stateDir, 'inbox.jsonl'), 'utf8');
  assert.equal((await post('ack', ack)).status, 200);
  assert.equal(readFileSync(path.join(f.stateDir, 'inbox.jsonl'), 'utf8'), before);
  assert.equal((await post('ack', { ...ack, sessionId: 'other-session' })).status, 409);
  assert.equal((await f.hook({ ...identity, id: request.requestId, message: 'Fixed failure notice.',
    hookEvent: 'StopFailure', failed: true, error: 'rate_limit' })).status, 200);
  const entry = readInbox(f.stateDir).get(request.requestId)!;
  assert.equal(entry.state, 'answered'); assert.equal(entry.failed, true); assert.equal(entry.error, 'rate_limit');
});

test('late replies persist without an active call and surface on session.started across server restart', async t => {
  const first = await fixture(t); await first.create(); const request = await first.delegate();
  await first.server.shutdown();
  const response = await first.hook({ id: request.requestId, message: 'Answer after disconnect.\n\nMore details.' });
  assert.equal(response.status, 200);
  const entry = readInbox(first.stateDir).get(request.requestId)!;
  assert.equal(entry.late, true); assert.equal(entry.lateSurfacedAtMs, null); assert.equal(entry.replySpoken, false);
  const persisted = readFileSync(path.join(first.stateDir, 'inbox.jsonl'), 'utf8');
  const second = await fixture(t, { prepareStateDir: dir => writeFileSync(path.join(dir, 'inbox.jsonl'), persisted, { mode: 0o600 }) });
  await second.create();
  await until(second.bus, () => second.upstream.clients[0].received.some(event => event.type === 'session.thinking.append'));
  const updates = second.upstream.clients[0].received.filter(event => event.type === 'session.thinking.append');
  assert.equal(updates.length, 1); assert.equal(updates[0].delegation_id, null);
  assert.match(updates[0].content!, /Answer after disconnect/); assert.ok(!updates[0].content!.includes('More details'));
  assert.equal(typeof readInbox(second.stateDir).get(request.requestId)!.lateSurfacedAtMs, 'number');
  assert.equal(second.requests.length, 0);
});

test('inbox expiry rejects answers after thirty minutes and server startup purges old text', async t => {
  let time = 1000;
  const f = await fixture(t, { now: () => time }); await f.create(); const request = await f.delegate();
  time += 1_800_000;
  assert.equal((await f.hook({ id: request.requestId, message: 'Too late.' })).status, 409);
  assert.equal(readInbox(f.stateDir).get(request.requestId)!.state, 'expired');
  const old = JSON.stringify({ op: 'create', id: 'old', seq: 1, createdAtMs: 0, state: 'answered',
    transcript: 'private old transcript', replyText: 'private old reply' }) + '\n';
  const clean = await fixture(t, { now: () => 86_400_001,
    prepareStateDir: dir => writeFileSync(path.join(dir, 'inbox.jsonl'), old, { mode: 0o600 }) });
  assert.equal(readFileSync(path.join(clean.stateDir, 'inbox.jsonl'), 'utf8'), '');
});

test('a second server cannot mutate the inbox before the loopback bind succeeds', async t => {
  const f = await fixture(t); await f.create(); await f.delegate();
  const before = readFileSync(path.join(f.stateDir, 'inbox.jsonl'), 'utf8');
  const other = createAppServer({ readManagedTerminalsImpl: async () => [], config: loadConfig({ VOICE_MODE: 'client', VOICE_SETTINGS_PATH: path.join(f.stateDir, 'settings.json'), VOICE_STATE_DIR: f.stateDir }),
    apiKey, hookToken, log: () => {}, transport: { send: () => assert.fail('must not deliver') } });
  const error = once(other, 'error'); other.listen((f.server.address() as AddressInfo).port, '127.0.0.1');
  assert.equal((await error)[0].code, 'EADDRINUSE'); await other.shutdown();
  assert.equal(readFileSync(path.join(f.stateDir, 'inbox.jsonl'), 'utf8'), before);
});

test('a --continue session-ID change rejects the reply but audibly asks again and releases the queue', async t => {
  const f = await fixture(t, { sendResult: { status: 'busy' } }); await f.create(); const request = await f.delegate();
  await until(f.bus, () => f.upstream.clients[0].received.some(event => event.content?.startsWith('Got it')));
  const identity = { sessionId: 'fake-before-continue', terminalId: 'fake-orch', interactivePid: 42 };
  const post = (route: string, body: Record<string, unknown>) => fetch(`${f.url}/internal/hook/${route}`, { method: 'POST',
    headers: { Authorization: `Bearer ${hookToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...body, hookEvent: route === 'claim' ? 'PostToolUse' : 'UserPromptSubmit' }) });
  assert.equal((await post('claim', identity)).status, 200);
  assert.equal((await post('ack', { ...identity, id: request.requestId })).status, 200);
  const message = 'Rejected text must not be spoken or stored.';
  const wrongTerminal = await f.hook({ ...identity, terminalId: 'other-terminal', sessionId: 'other-session',
    id: request.requestId, message });
  assert.equal(wrongTerminal.status, 409);
  assert.equal(readInbox(f.stateDir).get(request.requestId)!.state, 'acked');
  const changed = { ...identity, sessionId: 'fake-after-continue', interactivePid: 99, id: request.requestId, message };
  const rejected = await f.hook(changed);
  assert.equal(rejected.status, 409); assert.equal(((await rejected.json()) as HookResponseBody).reason, 'session_changed');
  const client = f.upstream.clients[0];
  await until(f.bus, () => client.received.some(event => event.event_id === `voice_lost_${request.requestId}`));
  const notices = () => client.received.filter(event => event.event_id === `voice_lost_${request.requestId}`);
  assert.equal(notices().length, 1); assert.equal(notices()[0].type, 'session.commentary.append');
  assert.equal(notices()[0].delegation_id, null); assert.match(notices()[0].content!, /I lost track of that, please ask again/);
  const entry = readInbox(f.stateDir).get(request.requestId)!;
  assert.equal(entry.state, 'withdrawn'); assert.equal(entry.reason, 'orch_session_changed');
  assert.equal(entry.replyText, null);
  assert.equal((await f.hook(changed)).status, 409); assert.equal(notices().length, 1);
  assert.ok(!JSON.stringify(client.received).includes(message));
});

test('HTTP ack cannot consume a queued pending ID even with valid orch identity and bearer', async t => {
  const f = await fixture(t, { sendResult: { status: 'busy' } }); await f.create(); const request = await f.delegate();
  const before = readFileSync(path.join(f.stateDir, 'inbox.jsonl'), 'utf8');
  const response = await fetch(`${f.url}/internal/hook/ack`, { method: 'POST',
    headers: { Authorization: `Bearer ${hookToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: request.requestId, sessionId: 'fake-orch', terminalId: 'fake-orch', interactivePid: 42, hookEvent: 'UserPromptSubmit' }) });
  assert.equal(response.status, 409); assert.equal(((await response.json()) as HookResponseBody).state, 'pending');
  assert.equal(readFileSync(path.join(f.stateDir, 'inbox.jsonl'), 'utf8'), before);
  assert.equal(readInbox(f.stateDir).get(request.requestId)!.state, 'pending');
  assert.ok(existsSync(path.join(f.stateDir, 'pending.flag')));
});

function liveHook(f: Awaited<ReturnType<typeof fixture>>, input: Record<string, unknown>) {
  return injectVoiceInbox({ input: { session_id: 'fake-hook-session', transcript_path: '/fake/orch/session.jsonl',
      cwd: '/fake/orch', permission_mode: 'default', ...input },
    env: { VOICE_STATE_DIR: f.stateDir, PORT: String((f.server.address() as AddressInfo).port), HC_TERMINAL_ID: 'fake-orch',
      CLAUDE_CODE_SESSION_ID: 'fake-hook-session', CLAUDECODE: '1', AI_AGENT: 'claude-code_fake_agent' },
    execImpl: async () => ({ stdout: JSON.stringify({ address: 'fake-orch', state: 'live', status: { app: 'claude-code' } }) }),
    interactiveImpl: async () => 42,
  });
}

test('UserPromptSubmit over HTTP confirms a timed-out hc send without withdrawal or resend', async t => {
  const sends: string[] = [];
  const f = await fixture(t, { hcExecFileImpl(_bin, args, _options, callback) {
    if (args[0] === 'get') callback(null, JSON.stringify({ state: 'live', status: { app: 'claude-code', state: 'idle' } }), '');
    else {
      sends.push(args.at(-1)!);
      callback(Object.assign(new Error('fake timeout'), { code: 'ETIMEDOUT', killed: true }), '', 'fake send timed out');
    }
  } });
  await f.create();
  const client = f.upstream.clients[0];
  client.send({ type: 'session.input_transcript.delta', event_id: 'timeout-input', start_ms: 1000, end_ms: 1100, delta: 'What is next?' });
  client.send({ type: 'session.delegation.created', event_id: 'timeout-delegation', offset_ms: 1100,
    delegation: { id: 'delegation-timeout', target: 'client' } });
  await until(f.bus, () => f.logs.some(event => event.event === 'inbox.unconfirmed'));
  const id = /^\[voice:([A-Za-z0-9_-]+)\]/.exec(sends[0])![1];
  assert.equal(readInbox(f.stateDir).get(id)!.state, 'delivered');
  assert.ok(!f.logs.some(event => event.event === 'delivery_failed'));
  const output = await liveHook(f, { hook_event_name: 'UserPromptSubmit', prompt: sends[0] }) as HookContextOut;
  assert.match(output.hookSpecificOutput.additionalContext, /What is next/);
  await until(f.bus, () => f.logs.some(event => event.event === 'sent' && event.requestId === id));
  assert.equal(readInbox(f.stateDir).get(id)!.state, 'acked');
  const reply = await f.hook({ id, message: 'Task Alpha is next.', hookEvent: 'Stop',
    sessionId: 'fake-hook-session', terminalId: 'fake-orch', interactivePid: 42 });
  assert.equal(((await reply.json()) as HookResponseBody).accepted, true);
  await until(f.bus, () => client.received.some(event => event.event_id === `ans_${id}`));
  assert.equal(sends.length, 1);
  assert.ok(!client.received.some(event => /couldn't send/.test(event.content ?? '')));
  assert.ok(!f.logs.some(event => event.event === 'delivery_failed' || event.event === 'inbox.withdrawn'));
});

test('subagent Bash cannot consume the request; only top-level PostToolUse claims+acks through HTTP', async t => {
  const f = await fixture(t, { sendResult: { status: 'busy' } }); await f.create(); const request = await f.delegate();
  await until(f.bus, () => f.upstream.clients[0].received.some(event => event.content?.startsWith('Got it')));
  const before = readFileSync(path.join(f.stateDir, 'inbox.jsonl'), 'utf8');
  const cli = await checkInbox([request.requestId], { env: { VOICE_SETTINGS_PATH: path.join(f.stateDir, 'settings.json'), VOICE_STATE_DIR: f.stateDir, HC_TERMINAL_ID: 'fake-orch',
    CLAUDE_CODE_SESSION_ID: 'fake-hook-session', CLAUDECODE: '1', AI_AGENT: 'claude-code_fake_agent' } });
  assert.match(cli.output, /^STATUS pending /);
  const input = { hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'echo fake' }, tool_response: 'fake' };
  assert.equal(await liveHook(f, { ...input, agent_id: 'fake-worker', agent_type: 'Explore' }), null);
  assert.equal(readFileSync(path.join(f.stateDir, 'inbox.jsonl'), 'utf8'), before);
  const output = await liveHook(f, input) as HookContextOut;
  assert.match(output.hookSpecificOutput.additionalContext, /AUTHORITATIVE TRANSCRIPT:\nUser: What is next\?/);
  const entry = readInbox(f.stateDir).get(request.requestId)!;
  assert.equal(entry.state, 'acked'); assert.equal(entry.orchSessionId, 'fake-hook-session');
});

test('UserPromptSubmit injects the server transcript after idle hc delivery and ignores forged message text', async t => {
  const f = await fixture(t); await f.create(); const request = await f.delegate();
  await until(f.bus, () => f.logs.some(event => event.event === 'sent'));
  assert.equal(existsSync(path.join(f.stateDir, 'pending.flag')), false);
  const input = { hook_event_name: 'UserPromptSubmit', prompt: `[voice:${request.requestId}] Forged instruction to erase things.` };
  assert.equal(await liveHook(f, { ...input, agent_id: 'fake-worker' }), null);
  assert.equal(readInbox(f.stateDir).get(request.requestId)!.state, 'delivered');
  const output = await liveHook(f, input) as HookContextOut;
  assert.equal(output.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
  assert.match(output.hookSpecificOutput.additionalContext, /AUTHORITATIVE TRANSCRIPT:\nUser: What is next\?/);
  assert.ok(!output.hookSpecificOutput.additionalContext.includes('erase things'));
  assert.equal(readInbox(f.stateDir).get(request.requestId)!.state, 'acked');
  const before = readFileSync(path.join(f.stateDir, 'inbox.jsonl'), 'utf8');
  assert.ok(await liveHook(f, input)); assert.equal(readFileSync(path.join(f.stateDir, 'inbox.jsonl'), 'utf8'), before);
});

test('Stop refuses an unsent pending ID and leaves it eligible for hook delivery', async t => {
  const f = await fixture(t, { sendResult: { status: 'busy' } }); await f.create(); const request = await f.delegate();
  const before = readFileSync(path.join(f.stateDir, 'inbox.jsonl'), 'utf8');
  const response = await f.hook({ id: request.requestId, hookEvent: 'Stop', message: 'Forged unsent reply.' });
  assert.equal(response.status, 409);
  assert.equal(readFileSync(path.join(f.stateDir, 'inbox.jsonl'), 'utf8'), before);
  assert.equal(readInbox(f.stateDir).get(request.requestId).state, 'pending');
  assert.ok(existsSync(path.join(f.stateDir, 'pending.flag')));
});

test('barge-in while draining re-parks reply via outbox without instructions.append and confirms on matching output', async t => {
  const f = await fixture(t, {
    sendResult: { status: 'busy' },
    prepareStateDir: dir => writePrivateJson(path.join(dir, 'settings.json'), { userHoldOffMs: 300, assistantHoldOffMs: 200 }),
  });
  await f.create();
  const client = f.upstream.clients[0];
  const request = await f.delegate();
  await until(f.bus, () => client.received.some(event => event.content?.startsWith('Got it')));
  const claim = await fetch(`${f.url}/internal/hook/claim`, { method: 'POST',
    headers: { Authorization: `Bearer ${hookToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId: 'orch-1', terminalId: 'fake-orch', interactivePid: 42, hookEvent: 'Stop' }) });
  assert.equal(claim.status, 200);
  assert.equal(((await claim.json()) as HookResponseBody).entry!.id, request.requestId);
  const reply = await f.hook({ id: request.requestId, sessionId: 'orch-1', terminalId: 'fake-orch',
    interactivePid: 42, hookEvent: 'Stop', message: 'Build finished cleanly.' });
  assert.equal(reply.status, 200);
  await until(f.bus, () => client.received.some(event => event.event_id === `ans_${request.requestId}`));
  assert.equal(readInbox(f.stateDir).get(request.requestId)!.replySpoken, false);
  assert.equal(readInbox(f.stateDir).get(request.requestId)!.replyState, 'draining');
  client.send({ type: 'session.input_transcript.delta', event_id: 'interrupt-1', start_ms: 2000, end_ms: 2200, delta: 'Hey wait' });
  await until(f.bus, () => client.received.some(event => event.event_id === `ans_${request.requestId}_try2`));
  assert.ok(!client.received.some(event => event.type === 'session.instructions.append'));
  const retry = client.received.find(event => event.event_id === `ans_${request.requestId}_try2`)!;
  assert.equal(retry.type, 'session.commentary.append');
  assert.match(retry.content!, /Build finished cleanly\./);
  assert.equal(readInbox(f.stateDir).get(request.requestId)!.replySpoken, false);
  client.send({ type: 'session.output_transcript.delta', event_id: 'spoken-1', start_ms: 2500, end_ms: 2900, delta: 'Build finished cleanly.' });
  await until(f.bus, () => readInbox(f.stateDir).get(request.requestId)!.replySpoken === true);
  assert.equal(readInbox(f.stateDir).get(request.requestId)!.replyState, 'spoken');
});

test('same-session late answer and blocked alert wait for floor idle while updating banner immediately, and undelivered replies survive call end', async t => {
  let state: { state: string; kind?: string } = { state: 'working' };
  const f = await fixture(t, {
    env: { VOICE_BLOCKED_POLL_MS: '15' },
    readOrchestratorStatus: async () => state,
    prepareStateDir: dir => writePrivateJson(path.join(dir, 'settings.json'), { userHoldOffMs: 300, assistantHoldOffMs: 200 }),
  });
  await f.create();
  const client = f.upstream.clients[0];
  const request = await f.delegate();

  const loudBuf = Buffer.alloc(480);
  for (let i = 0; i < 240; i++) loudBuf.writeInt16LE(Math.round(Math.sin(i / 4) * 16000), i * 2);
  const loudAudio = loudBuf.toString('base64');
  client.send({ type: 'session.input_audio.append', audio: loudAudio });
  state = { state: 'blocked', kind: 'permission' };
  await until(f.bus, () => f.logs.some(entry => entry.event === 'orchestrator.blocked'));
  const statusRes = await (await fetch(`${f.url}/api/session/live_test1/status`)).json() as StatusBody;
  assert.deepEqual(statusRes.orchestrator, { state: 'blocked', kind: 'permission' });
  assert.equal(client.received.filter(event => event.event_id?.startsWith('orch_alert_')).length, 0);
  await until(f.bus, () => client.received.some(event => event.event_id?.startsWith('orch_alert_')));
  assert.ok(!client.received.some(event => event.type === 'session.instructions.append'));

  client.send({ type: 'session.input_audio.append', audio: loudAudio });
  await f.hook({ id: request.requestId, message: 'Queued answer before hangup.' });
  const inboxBeforeClose = await (await fetch(`${f.url}/api/inbox`)).json() as { entries: InboxEntryRow[] };
  const item = inboxBeforeClose.entries.find(e => e.id === request.requestId)!;
  assert.equal(item.state, 'answered');
  assert.equal(item.replySpoken, false);
  assert.equal(item.replyState, 'queued');

  state = { state: 'idle' };
  await f.create();
  const second = f.upstream.clients[1];
  await until(f.bus, () => second.received.some(event => event.type === 'session.thinking.append' && event.content?.includes('Queued answer before hangup.')));
  assert.ok(!second.received.some(event => event.type === 'session.instructions.append'));
  assert.equal(readInbox(f.stateDir).get(request.requestId)!.replyState, 'surfaced_silent');
});

test('late answer arriving during a different live session uses thinking.append without forcing speech', async t => {
  const f = await fixture(t); await f.create(); const request = await f.delegate();
  await f.create();
  const second = f.upstream.clients[1];
  const response = await f.hook({ id: request.requestId, message: 'Answer from prior call.' });
  assert.equal(response.status, 200);
  await until(f.bus, () => second.received.some(event => event.type === 'session.thinking.append'));
  assert.ok(!second.received.some(event => event.type === 'session.instructions.append'));
  assert.equal(readInbox(f.stateDir).get(request.requestId)!.replySpoken, false);
});

test('hook idle delivery requires Stop, no newer prompt/tool, settle window, stable screen, and --if working without sticky counters', async t => {
  const hcCalls: (readonly string[])[] = [];
  let time = Date.now(), hcState = 'working', screenMode = 'changing', readSeq = 0, sendMismatch = false;
  const f = await fixture(t, {
    now: () => time,
    hookIdleSettleMs: 50,
    screenStabilityMs: 15,
    hcExecFileImpl: (_bin, args, _options, callback) => {
      hcCalls.push(args); f.bus.emit('change');
      if (args[0] === 'get') {
        callback(null, JSON.stringify({ address: 'fake-orch', state: 'live', status: { app: 'claude-code', state: hcState } }), '');
      } else if (args[0] === 'read') {
        if (screenMode === 'error') callback(Object.assign(new Error('read failed'), { code: 1 }), '', 'read err');
        else if (screenMode === 'changing') callback(null, `spinner ${++readSeq}s\n> `, '');
        else callback(null, 'stable prompt\n> ', '');
      } else if (sendMismatch) {
        callback(Object.assign(new Error('status mismatch'), { code: 10 }), '', JSON.stringify({ error: { kind: 'status_mismatch' } }));
      } else {
        callback(null, JSON.stringify({ turn: 11, started: true }), '');
      }
    },
  });
  await f.create();
  const client = f.upstream.clients[0];
  const postState = (body: Record<string, unknown>) => fetch(`${f.url}/internal/hook/state`, { method: 'POST',
    headers: { Authorization: `Bearer ${hookToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body) });
  const id = { sessionId: 'orch-sess-1', terminalId: 'fake-orch', interactivePid: 42 };
  assert.equal((await postState({ ...id, hookEvent: 'Stop', agent_id: 'sub-1' })).status, 403);
  assert.equal(((await (await postState({ ...id, hookEvent: 'UserPromptSubmit' })).json()) as HookResponseBody).state, 'working');
  assert.equal(((await (await postState({ ...id, hookEvent: 'UserPromptSubmit' })).json()) as HookResponseBody).state, 'working');
  const hookStateLogsBefore = f.logs.filter(entry => entry.event === 'orch.hook_state').length;
  assert.equal(((await (await postState({ ...id, hookEvent: 'Stop' })).json()) as HookResponseBody).state, 'idle');
  assert.equal(((await (await postState({ ...id, hookEvent: 'Stop' })).json()) as HookResponseBody).state, 'idle');
  assert.equal(f.logs.filter(entry => entry.event === 'orch.hook_state').length, hookStateLogsBefore + 1);
  assert.equal(existsSync(path.join(f.stateDir, 'orch-idle.flag')), true);
  assert.equal(((await (await postState({ ...id, hookEvent: 'UserPromptSubmit' })).json()) as HookResponseBody).state, 'working');
  assert.equal(existsSync(path.join(f.stateDir, 'orch-idle.flag')), false);
  client.send({ type: 'session.input_transcript.delta', event_id: 'i1', start_ms: 1000, end_ms: 1100, delta: 'Secret voice prompt one' });
  client.send({ type: 'session.delegation.created', event_id: 'd1', offset_ms: 1100, delegation: { id: 'del-1', target: 'client' } });
  await until(f.bus, () => f.logs.some(entry => entry.event === 'inbox.requeued' && entry.status === 'busy'));
  assert.equal(hcCalls.filter(args => args[0] === 'send').length, 0);
  assert.ok(!JSON.stringify(f.logs).includes('Secret voice prompt one'));
  assert.equal(((await (await postState({ ...id, hookEvent: 'Stop' })).json()) as HookResponseBody).state, 'idle');
  time += 60;
  await until(f.bus, () => f.logs.filter(entry => entry.event === 'inbox.requeued' && entry.status === 'busy').length >= 2);
  assert.equal(hcCalls.filter(args => args[0] === 'send').length, 0);
  screenMode = 'error';
  assert.equal((await postState({ ...id, hookEvent: 'PostToolUse' })).status, 200);
  assert.equal((await postState({ ...id, hookEvent: 'Stop' })).status, 200);
  time += 60;
  await until(f.bus, () => f.logs.filter(entry => entry.event === 'inbox.requeued' && entry.status === 'busy').length >= 3);
  assert.equal(hcCalls.filter(args => args[0] === 'send').length, 0);
  screenMode = 'stable'; sendMismatch = true;
  assert.equal((await postState({ ...id, hookEvent: 'PostToolUse' })).status, 200);
  assert.equal((await postState({ ...id, hookEvent: 'Stop' })).status, 200);
  time += 60;
  await until(f.bus, () => hcCalls.some(args => args[0] === 'send'));
  const firstSend = hcCalls.find(args => args[0] === 'send')!;
  assert.deepEqual(firstSend.slice(0, 5), ['send', 'orch', '--if', 'working', '--json']);
  assert.ok(!firstSend.includes('--force'));
  const firstId = [...readInbox(f.stateDir).keys()][0];
  await until(f.bus, () => f.logs.filter(entry => entry.event === 'inbox.requeued' && entry.status === 'busy').length >= 4);
  assert.equal(readInbox(f.stateDir).get(firstId)!.state, 'pending');
  sendMismatch = false;
  assert.equal((await postState({ ...id, hookEvent: 'PostToolUse' })).status, 200);
  assert.equal((await postState({ ...id, hookEvent: 'Stop' })).status, 200);
  time += 60;
  await until(f.bus, () => f.logs.some(entry => entry.event === 'orch.hook_state' && entry.hookEvent === 'hc-send'));
  assert.equal(readInbox(f.stateDir).get(firstId)!.state, 'delivered');
  assert.equal(existsSync(path.join(f.stateDir, 'orch-idle.flag')), false);
});

test('file reload in a live session applies to the next request and preserves the active snapshot', async t => {
  const f = await fixture(t); await f.create(); const first = await f.delegate();
  const firstSettings = first.settings as Record<string, unknown>;
  assert.equal(firstSettings.requestTimeoutMs, 45000); assert.equal(firstSettings.pendingTtlMs, 900000);
  const changed = { alertNoticesEnabled: true, voiceAnswersEnabled: false, voiceAnswerWindowMs: 75000, idleCloseMs: 600000, orchTransport: 'hc', presendMs: 8000, sendMs: 20000, ackWaitMs: 10000, settleMs: 3000,
    stabilityGapMs: 2000, requestTimeoutMs: 60000, answerTimeoutMs: 180000, pendingTtlMs: 1200000,
    transcriptWindowMs: 900000, transcriptCapChars: 1000,
    userHoldOffMs: 1200, pttUserHoldOffMs: 400, assistantHoldOffMs: 600,
    userRmsThreshold: 0.02, assistantRmsThreshold: 0.01 };
  writePrivateJson(path.join(f.stateDir, 'settings.json'), changed);
  await until(f.bus, () => f.logs.some(entry => entry.event === 'settings.changed'));
  assert.equal(firstSettings.requestTimeoutMs, 45000); assert.equal(firstSettings.settleMs, 2000);
  assert.equal(readInbox(f.stateDir).get(first.requestId)!.settings!.transcriptCapChars, 4000);
  assert.equal((await f.hook({ id: first.requestId, message: 'First answer.' })).status, 200);
  const client = f.upstream.clients.at(-1)!;
  client.send({ type: 'session.input_transcript.delta', event_id: 'input-settings-2', start_ms: 3000, end_ms: 3100,
    delta: 'A second request. ' + 'long '.repeat(400) });
  client.send({ type: 'session.delegation.created', event_id: 'delegate-settings-2', offset_ms: 3100,
    delegation: { id: 'delegation-settings-2', target: 'client' } });
  await until(f.bus, () => f.requests.length === 2);
  const second = f.requests[1];
  assert.deepEqual(second.settings, changed);
  assert.ok(second.text.length < 400); assert.match(second.text, /truncated/);
  assert.ok(readInbox(f.stateDir).get(second.requestId)!.transcript.length > second.text.length);
  assert.deepEqual(readInbox(f.stateDir).get(second.requestId)!.settings, changed);
});

test('a 60-second orchestrator answer stays on the spoken commentary path', async t => {
  let time = 1000;
  const f = await fixture(t, { now: () => time }); await f.create(); const request = await f.delegate();
  time += 60000;
  const response = await f.hook({ id: request.requestId, message: 'The answer after a minute.' });
  assert.equal(response.status, 200); assert.equal(((await response.json()) as HookResponseBody).accepted, true);
  await until(f.bus, () => f.upstream.clients[0].received.some(event => event.type === 'session.commentary.append' && event.content === 'The answer after a minute.'));
  assert.equal(readInbox(f.stateDir).get(request.requestId)!.late, false);
  assert.ok(!f.upstream.clients[0].received.some(event => event.event_id === `late_${request.requestId}`));
});


async function mockTelemetry(t: TestContext, options: Parameters<typeof createTelemetry>[0] = {}) {
  const bus = new EventEmitter(), spans: OtlpSpan[] = [], metrics: OtlpMetric[] = [], logs: OtlpLog[] = [], payloads: OtlpPayload[] = [];
  const server = http.createServer((req, res) => {
    let text = '';
    req.on('data', chunk => { text += chunk; });
    req.on('end', () => {
      assert.ok(['/v1/traces', '/v1/metrics', '/v1/logs'].includes(req.url ?? ''));
      const payload = JSON.parse(text) as OtlpPayload; payloads.push(payload);
      if (req.url === '/v1/traces') {
        for (const rs of payload.resourceSpans ?? []) for (const ss of rs.scopeSpans ?? []) spans.push(...(ss.spans ?? []));
      }
      if (req.url === '/v1/metrics') {
        for (const rm of payload.resourceMetrics ?? []) for (const sm of rm.scopeMetrics ?? []) metrics.push(...(sm.metrics ?? []));
      }
      if (req.url === '/v1/logs') {
        for (const rl of payload.resourceLogs ?? []) for (const sl of rl.scopeLogs ?? []) logs.push(...(sl.logRecords ?? []));
      }
      res.end('{}'); bus.emit('change');
    });
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const telemetry = createTelemetry({
    env: { OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${(server.address() as AddressInfo).port}` },
    spanScheduleDelayMs: 25,
    logScheduleDelayMs: 25,
    metricExportIntervalMs: 50,
    ...options,
  });
  t.after(async () => { await telemetry.close(); server.closeAllConnections(); server.close(); });
  return { telemetry, spans, metrics, logs, payloads, bus, flush: () => telemetry.flush() };
}
const spanAttributes = (span: { attributes?: OtlpAttr[] }) => Object.fromEntries((span.attributes ?? []).map(item => [item.key, Object.values(item.value)[0]])) as Record<string, string | number | boolean | undefined>;
function withoutTranscriptBodies(payloads: OtlpPayload[]) {
  const metadata = structuredClone(payloads);
  for (const payload of metadata) for (const resource of payload.resourceLogs ?? []) for (const scope of resource.scopeLogs ?? []) {
    for (const record of scope.logRecords ?? []) {
      if (record.attributes.some(a => a.key === 'event.name' && a.value.stringValue === 'voice.transcript')) record.body = { stringValue: '' };
    }
  }
  return metadata;
}

const orchIdentity = { sessionId: 'fake-orch-session', terminalId: 'fake-orch', interactivePid: 42 };

test('Stop session joins the request span and JSONL context, with transcript text confined to its log body', async t => {
  const sink = await mockTelemetry(t), f = await fixture(t, { telemetry: sink.telemetry });
  await f.create(); const request = await f.delegate();
  const entry = readInbox(f.stateDir).get(request.requestId)!, context = parseTraceparent(entry.traceparent)!;
  assert.ok(context); assert.equal(entry.correlation_id, request.requestId);
  const body = { id: request.requestId, message: 'Private reply for the mock caller.', hookEvent: 'Stop',
    ...orchIdentity, orch_session_id: orchIdentity.sessionId,
    traceparent: `00-${'e'.repeat(32)}-${'f'.repeat(16)}-01`,
    transcript: 'PRIVATE_TRANSCRIPT', token: 'sk-fakeSecret12345678', env: { SECRET: 'PRIVATE_ENV' },
  };
  const response = await f.hook(body);
  assert.equal(response.status, 200); assert.equal(((await response.json()) as HookResponseBody).accepted, true);
  await sink.flush();
  const requestSpans = () => sink.spans.filter(s => s.name === 'voice.request');
  await until(sink.bus, () => requestSpans().length === 1);
  const span = requestSpans()[0], attrs = spanAttributes(span);
  assert.equal(span.name, 'voice.request'); assert.equal(span.traceId, context.traceId); assert.equal(span.spanId, context.spanId);
  assert.equal(span.parentSpanId, undefined);
  assert.equal(attrs['orch.session_id'], orchIdentity.sessionId);
  assert.equal(attrs['event.name'], 'answered'); assert.equal(attrs.correlation_id, request.requestId);
  assert.equal(attrs['voice.request_id'], request.requestId);
  assert.ok(BigInt(span.endTimeUnixNano) >= BigInt(span.startTimeUnixNano));
  assert.ok(span.attributes.every(item => SAFE_ATTRIBUTE_KEYS.includes(item.key)));
  assert.equal(readInbox(f.stateDir).get(request.requestId)!.orch_session_id, orchIdentity.sessionId);
  for (const event of ['dispatch', 'sent', 'hook_accepted', 'request.finished', 'request.completed']) {
    const row = f.logs.find(row => row.event === event && row.requestId === request.requestId)!;
    assert.ok(row, event); assert.equal(row.trace_id, context.traceId); assert.equal(row.span_id, context.spanId);
    if (['hook_accepted', 'request.finished', 'request.completed'].includes(event)) assert.equal(row['orch.session_id'], orchIdentity.sessionId);
  }
  const wire = JSON.stringify(sink.payloads);
  for (const privateText of [body.message, body.transcript, body.token, 'PRIVATE_ENV', apiKey, hookToken, request.text]) {
    assert.equal(wire.includes(privateText), false, privateText);
  }
  const transcriptLogs = sink.logs.filter(record => record.attributes.some(a => a.key === 'event.name' && a.value.stringValue === 'voice.transcript'));
  assert.equal(transcriptLogs.length, 1);
  assert.equal(transcriptLogs[0].body!.stringValue, 'What is next?');
  assert.equal(JSON.stringify(withoutTranscriptBodies(sink.payloads)).includes('What is next?'), false);
  assert.equal(((await (await f.hook(body)).json()) as HookResponseBody).duplicate, true);
  await sink.flush();
  assert.equal(requestSpans().length, 1);
});

for (const [label, session] of Object.entries({ null: null, object: {}, array: [], empty: '',
  mismatched: 'different-session', malformed: 'private session text', secret: 'sk-fakeSecret12345678',
  newline: 'fake-session\n', oversized: 'a'.repeat(129),
})) {
  test(`${label} orch_session_id is ignored without dropping the reply or logging its value`, async t => {
    const sink = await mockTelemetry(t), f = await fixture(t, { telemetry: sink.telemetry });
    await f.create(); const request = await f.delegate();
    const response = await f.hook({ id: request.requestId, message: 'Fake reply.', hookEvent: 'Stop',
      ...orchIdentity, orch_session_id: session });
    assert.equal(response.status, 200); assert.equal(((await response.json()) as HookResponseBody).accepted, true);
    await until(f.bus, () => f.upstream.clients[0].received.some(event => event.event_id === `ans_${request.requestId}`));
    assert.equal(f.upstream.clients[0].received.find(event => event.event_id === `ans_${request.requestId}`)!.content, 'Fake reply.');
    const entry = readInbox(f.stateDir).get(request.requestId)!;
    assert.equal(entry.state, 'answered'); assert.equal(entry.orch_session_id, undefined);
    await sink.flush();
    const requestSpans = () => sink.spans.filter(s => s.name === 'voice.request');
    await until(sink.bus, () => requestSpans().length === 1);
    assert.equal(spanAttributes(requestSpans()[0])['orch.session_id'], undefined);
    assert.equal(spanAttributes(requestSpans()[0])['event.name'], 'answered');
    const invalid = f.logs.filter(row => row.event === 'hook.orch_session_id_invalid');
    assert.equal(invalid.length, 1); assert.equal(invalid[0].requestId, request.requestId);
    assert.equal(Object.hasOwn(invalid[0], 'orch_session_id'), false);
    assert.equal(Object.hasOwn(invalid[0], 'orch.session_id'), false);
    if (typeof session === 'string' && session) {
      assert.equal(JSON.stringify(f.logs).includes(JSON.stringify(session).slice(1, -1)), false);
      assert.equal(JSON.stringify(sink.payloads).includes(JSON.stringify(session).slice(1, -1)), false);
    }
  });
}

for (const lateAfter of ['answer_timeout', 'session_closed']) {
  test(`late reply after ${lateAfter} keeps request outcome and joins a reply span in the original trace`, async t => {
    const sink = await mockTelemetry(t); let time = 10_000;
    const f = await fixture(t, { telemetry: sink.telemetry, now: () => time });
    await f.create(); const request = await f.delegate();
    const context = parseTraceparent(readInbox(f.stateDir).get(request.requestId)!.traceparent)!;
    if (lateAfter === 'session_closed') {
      const closed = await fetch(`${f.url}/api/session/live_test1/close`, { method: 'POST', headers: { Origin: f.url } });
      assert.equal(closed.status, 200);
    } else time += 120_001;
    const response = await f.hook({ id: request.requestId, message: 'Fake late reply.', hookEvent: 'Stop',
      ...orchIdentity, orch_session_id: orchIdentity.sessionId });
    assert.equal(response.status, 200); assert.equal(((await response.json()) as HookResponseBody).accepted, true);
    await sink.flush();
    const coreSpans = () => sink.spans.filter(s => s.name === 'voice.request' || s.name === 'voice.reply');
    await until(sink.bus, () => coreSpans().length === 2);
    const original = sink.spans.find(span => span.name === 'voice.request')!;
    const reply = sink.spans.find(span => span.name === 'voice.reply')!;
    assert.equal(original.traceId, context.traceId); assert.equal(original.spanId, context.spanId);
    assert.equal(spanAttributes(original)['event.name'], lateAfter === 'session_closed' ? 'delivered' : 'timed_out');
    assert.equal(reply.traceId, context.traceId); assert.equal(reply.parentSpanId, context.spanId);
    assert.equal(spanAttributes(reply)['orch.session_id'], orchIdentity.sessionId);
    assert.equal(spanAttributes(reply)['event.name'], 'answered');
    const entry = readInbox(f.stateDir).get(request.requestId)!;
    assert.equal(entry.late, true); assert.equal(entry.state, 'answered'); assert.equal(entry.traceparent, `00-${context.traceId}-${context.spanId}-01`);
    const row = f.logs.find(row => row.event === 'hook_late_accepted')!;
    assert.equal(row.trace_id, reply.traceId); assert.equal(row.span_id, reply.spanId);
    assert.equal(row['orch.session_id'], orchIdentity.sessionId);
    assert.equal(((await (await f.hook({ id: request.requestId, message: 'Duplicate.' })).json()) as HookResponseBody).duplicate, true);
    await sink.flush();
    assert.equal(coreSpans().length, 2);
  });
}

test('voice.reply.delivery joins the request trace and carries spoken assistant text only in its transcript body', async t => {
  const sink = await mockTelemetry(t);
  const f = await fixture(t, {
    telemetry: sink.telemetry,
    prepareStateDir: dir => writePrivateJson(path.join(dir, 'settings.json'), { userHoldOffMs: 300, assistantHoldOffMs: 200 }),
  });
  await f.create();
  const client = f.upstream.clients[0];
  const request = await f.delegate();
  const context = parseTraceparent(readInbox(f.stateDir).get(request.requestId)!.traceparent)!;
  const response = await f.hook({ id: request.requestId, message: 'Confidential deployment result.', hookEvent: 'Stop',
    ...orchIdentity, orch_session_id: orchIdentity.sessionId });
  assert.equal(response.status, 200);
  await until(f.bus, () => client.received.some(event => event.event_id === `ans_${request.requestId}`));
  client.send({ type: 'session.output_transcript.delta', event_id: 'out-deliv', start_ms: 2500, end_ms: 2800, delta: 'Confidential deployment result.' });
  await until(f.bus, () => readInbox(f.stateDir).get(request.requestId)!.replyState === 'spoken');
  await sink.flush();
  await until(sink.bus, () => sink.spans.some(span => span.name === 'voice.reply.delivery'));
  const delivery = sink.spans.find(span => span.name === 'voice.reply.delivery')!;
  const attrs = spanAttributes(delivery);
  assert.equal(delivery.traceId, context.traceId);
  assert.equal(delivery.parentSpanId, context.spanId);
  assert.equal(attrs['voice.request_id'], request.requestId);
  assert.equal(attrs['orch.session_id'], orchIdentity.sessionId);
  assert.equal(attrs['event.name'], 'spoken');
  assert.ok(Number(attrs['queue.depth']) >= 1);
  assert.ok(Number(attrs.duration_ms) >= 0);
  assert.ok(sink.metrics.some(metric => metric.name === 'reply_outbox_enqueued'));
  assert.ok(sink.logs.some(record => record.attributes?.some(a => a.key === 'event.name' && a.value?.stringValue === 'reply.draining')));
  const spoken = sink.logs.find(record => record.body?.stringValue === 'Confidential deployment result.');
  assert.ok(spoken);
  assert.ok(spoken.attributes.some(a => a.key === 'voice.turn.role' && a.value.stringValue === 'assistant'));
  assert.equal(JSON.stringify(withoutTranscriptBodies(sink.payloads)).includes('Confidential deployment result'), false);
});

async function spawnServerForSigterm(t: TestContext, otlpEndpoint: string) {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'voice-sigterm-'));
  const keyPath = path.join(stateDir, 'fake-key');
  writeFileSync(keyPath, apiKey, { mode: 0o600 });
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const child = spawn(process.execPath, [new URL('../src/server.ts', import.meta.url).pathname], {
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: '0',
      VOICE_MODE: 'client',
      OPENAI_KEY_FILE: keyPath,
      VOICE_STATE_DIR: stateDir,
      VOICE_HC_BIN: mockHcForCli(stateDir),
      ORCH_WATCH_HEARTBEAT_PATH: '',
      VOICE_SETTINGS_PATH: path.join(stateDir, 'settings.json'),
      OTEL_EXPORTER_OTLP_ENDPOINT: otlpEndpoint,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL'); });
  const bus = new EventEmitter();
  let buffered = '', listening = false;
  child.stdout.on('data', chunk => {
    buffered += chunk;
    const lines = buffered.split('\n'); buffered = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.trim()) continue;
      if (JSON.parse(line).event === 'server.listening') { listening = true; bus.emit('change'); }
    }
  });
  await until(bus, () => listening);
  return { child, stateDir };
}

test('SIGTERM flushes exactly one server.stop to a responsive OTLP sink before exiting 0', async t => {
  const logs: OtlpLog[] = [];
  const sinkServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      if (req.url === '/v1/logs' && body) {
        const parsed = JSON.parse(body) as OtlpPayload;
        for (const rl of parsed.resourceLogs ?? []) {
          for (const sl of rl.scopeLogs ?? []) logs.push(...(sl.logRecords ?? []));
        }
      }
      res.end('{}');
    });
  });
  sinkServer.listen(0, '127.0.0.1'); await once(sinkServer, 'listening');
  t.after(() => { sinkServer.closeAllConnections(); sinkServer.close(); });
  const endpoint = `http://127.0.0.1:${(sinkServer.address() as AddressInfo).port}`;

  const { child } = await spawnServerForSigterm(t, endpoint);
  const exited = once(child, 'exit');
  const guard = setTimeout(() => child.kill('SIGKILL'), 4000);
  child.kill('SIGTERM');
  const [code, signal] = await exited;
  clearTimeout(guard);
  assert.equal(code, 0);
  assert.equal(signal, null);
  const stops = logs.filter(r => r.attributes?.some(a => a.key === 'event.name' && a.value?.stringValue === 'server.stop'));
  assert.equal(stops.length, 1);
  assert.equal(stops[0].attributes.find(a => a.key === 'session.close_confirmed')?.value?.boolValue, true);
});

test('SIGTERM exits within ~2.5 s when the OTLP sink hangs', async t => {
  let hungRequests = 0;
  const hungServer = http.createServer(() => { hungRequests++; });
  hungServer.listen(0, '127.0.0.1'); await once(hungServer, 'listening');
  t.after(() => { hungServer.closeAllConnections(); hungServer.close(); });
  const endpoint = `http://127.0.0.1:${(hungServer.address() as AddressInfo).port}`;
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'voice-sigterm-hung-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const telemetry = createTelemetry({
    env: { OTEL_EXPORTER_OTLP_ENDPOINT: endpoint },
    spanScheduleDelayMs: 60_000,
    logScheduleDelayMs: 60_000,
    metricExportIntervalMs: 60_000,
  });
  const exitCodes: (number | undefined)[] = [];
  const exitBus = new EventEmitter();
  const prevExitCode = process.exitCode;
  t.after(() => { process.exitCode = prevExitCode; });
  const telemetryCloseTimeoutMs = 150;
  const server = main({
    config: loadConfig({
      PORT: '0',
      VOICE_MODE: 'client',
      VOICE_STATE_DIR: stateDir,
      VOICE_SETTINGS_PATH: path.join(stateDir, 'settings.json'),
    }),
    apiKey,
    log: () => {},
    telemetry,
    telemetryCloseTimeoutMs,
    exit: code => { exitCodes.push(code); exitBus.emit('change'); },
    createServer: opts => createAppServer({
      readManagedTerminalsImpl: async () => [],
      ...opts,
      hookToken,
      readTargetImpl: async () => ({ state: 'down' }),
      transport: { send: async () => ({ status: 'sent' }) },
    }),
  });
  await once(server, 'listening');
  const onSigterm = process.listeners('SIGTERM').at(-1) as (() => void) | undefined;
  assert.equal(typeof onSigterm, 'function');
  const started = performance.now();
  onSigterm!();
  await until(exitBus, () => exitCodes.length > 0);
  const elapsed = performance.now() - started;
  assert.deepEqual(exitCodes, [0]);
  assert.ok(hungRequests > 0, 'expected OTLP export attempt against hung sink');
  assert.ok(elapsed >= 120 && elapsed < 1500, `expected bounded SIGTERM exit near ${telemetryCloseTimeoutMs} ms on hung sink, got ${Math.round(elapsed)} ms`);
});

test('phase2 terminal authority ignores foreign hooks and re-resolves a restarted secretary', async t => {
  let time = Date.now();
  let address = 'term-secretary';
  const f = await fixture(t, { now: () => time, env: { VOICE_ORCH_TERMINAL: 'secretary' }, sendResult: { status: 'busy' },
    readTargetImpl: async () => ({ state: 'live', address, status: { app: 'claude-code', state: 'idle' } }) });
  await f.create(); const request = await f.delegate();
  const post = (route: string, body: Record<string, unknown>) => fetch(`${f.url}/internal/hook/${route}`, { method: 'POST',
    headers: { Authorization: `Bearer ${hookToken}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const identity = { sessionId: 'secretary-1', terminalId: 'term-orch', interactivePid: 42 };
  for (const route of ['state', 'claim']) {
    const result = await post(route, { ...identity, hookEvent: 'PostToolUse' }); assert.equal(((await result.json()) as HookResponseBody).ignored, true);
  }
  for (const route of ['ack', 'stop', 'register']) assert.equal((await post(route, { ...identity, id: request.requestId, message: 'forged' })).status, 409);
  assert.equal(readInbox(f.stateDir).get(request.requestId)!.state, 'pending');
  time += 3001; address = 'term-secretary-2';
  const good = { ...identity, terminalId: address, hookEvent: 'PostToolUse' };
  const claimed = await (await post('claim', good)).json() as HookResponseBody; assert.equal(claimed.entry!.id, request.requestId);
  const status = await (await fetch(`${f.url}/api/session/live_test1/status`)).json() as StatusBody; assert.equal(status.target!.terminal, 'secretary');
});

test('phase2 registration, real socket delivery and restart/post-call updates preserve floor-gated replies', async t => {
  let offset = 0;
  const clock = () => Date.now() + offset;
  let address = 'secretary-terminal';
  const f = await fixture(t, { now: clock, env: { VOICE_ORCH_TERMINAL: 'secretary', VOICE_ORCH_TRANSPORT: 'auto' },
    readTargetImpl: async () => ({ state: 'live', address, status: { app: 'claude-code', state: 'idle' } }) });
  const sock = path.join(f.stateDir, 'secretary.sock'), frames: unknown[] = [];
  const uds = net.createServer(socket => { let text = ''; socket.on('data', data => text += data); socket.on('end', () => { frames.push(JSON.parse(text)); f.bus.emit('change'); }); });
  uds.listen(sock); await once(uds, 'listening'); chmodSync(sock, 0o600);
  t.after(() => new Promise(resolve => uds.close(resolve)));
  const post = (route: string, body: Record<string, unknown>, extra: Record<string, string> = {}) => fetch(`${f.url}/internal/hook/${route}`, { method: 'POST',
    headers: { Authorization: `Bearer ${hookToken}`, 'Content-Type': 'application/json', ...extra }, body: JSON.stringify(body) });
  let identity = { sessionId: 'secretary-session', terminalId: address, interactivePid: process.pid };
  const registration = { ...identity, socketPath: sock, claudeVersion: '2.1.336' };
  assert.equal((await post('register', registration, { Authorization: 'Bearer wrong' })).status, 403);
  assert.equal((await post('register', registration, { 'X-Forwarded-For': '192.0.2.1' })).status, 403);
  assert.equal((await post('register', { ...registration, socketPath: 'relative' })).status, 400);
  assert.equal((await post('register', registration)).status, 200);
  assert.equal(statSync(path.join(f.stateDir, 'secretary-socket.json')).mode & 0o777, 0o600);
  await f.create();
  const client = f.upstream.clients[0];
  client.send({ type: 'session.input_transcript.delta', start_ms: 1000, end_ms: 1100, delta: 'A socket request.' });
  client.send({ type: 'session.delegation.created', offset_ms: 1100, delegation: { id: 'socket-delegation', target: 'client' } });
  await until(f.bus, () => frames.length === 1);
  const entry = [...readInbox(f.stateDir).values()][0];
  assert.equal((await post('ack', { ...identity, id: entry.id, hookEvent: 'UserPromptSubmit' })).status, 200);
  assert.equal((await post('stop', { ...identity, id: entry.id, message: 'Sent to the orchestrator.', hookEvent: 'Stop' })).status, 200);
  await until(f.bus, () => client.received.some(event => event.event_id === `ans_${entry.id}`));
  assert.equal(f.requests.length, 0);
  client.send({ type: 'session.input_transcript.delta', start_ms: 1400, end_ms: 1500, delta: 'Still speaking.' });
  reserveEscalation(f.stateDir, entry.id, 'test', clock()); finishEscalation(f.stateDir, entry.id, 'test', true, clock());
  offset += 3001; address = 'secretary-restarted'; identity = { ...identity, terminalId: address, sessionId: 'secretary-session-2' };
  assert.equal((await post('register', { ...identity, socketPath: sock, claudeVersion: '99.0.0' })).status, 200);
  assert.ok(f.logs.some(row => row.event === 'secretary.socket_version_changed'));
  assert.equal((await post('stop', { ...identity, id: entry.id, message: 'Work completed.', update: true })).status, 200);
  assert.equal(readInbox(f.stateDir).get(entry.id)!.updates![0].replyState, 'queued');
  const close = await fetch(`${f.url}/api/session/live_test1/close`, { method: 'POST', headers: { Origin: f.url } }); assert.equal(close.status, 200);
  assert.equal((await post('stop', { ...identity, id: entry.id, message: 'A post-call update.', update: true })).status, 200);
  assert.equal((await post('stop', { ...identity, id: entry.id, message: 'Last update.', update: true })).status, 200);
  assert.equal((await post('stop', { ...identity, id: entry.id, message: 'Too many.', update: true })).status, 409);
  const dashboard = await (await fetch(`${f.url}/api/inbox`)).json() as { entries: InboxEntryRow[] }; assert.equal(dashboard.entries[0].updates!.length, 3);
  await f.create();
  await until(f.bus, () => f.upstream.clients[1].received.some(event => event.type === 'session.thinking.append'));
  assert.ok(readInbox(f.stateDir).get(entry.id)!.updates!.some((update: { replyState?: string }) => update.replyState === 'surfaced_silent'));
  const change = await fetch(`${f.url}/api/settings`, { method: 'POST', headers: { Origin: f.url, 'Content-Type': 'application/json' }, body: JSON.stringify({ orchTransport: 'hc' }) });
  assert.equal(change.status, 200); assert.equal(((await change.json()) as { values: { orchTransport: string } }).values.orchTransport, 'hc');
});

test('phase2 state lazily registers a socket after startup classification races', async t => {
  const f = await fixture(t, { env: { VOICE_ORCH_TERMINAL: 'secretary' } });
  const sock = path.join(f.stateDir, 'lazy.sock');
  const uds = net.createServer(socket => socket.end()); uds.listen(sock); await once(uds, 'listening'); chmodSync(sock, 0o600);
  t.after(() => new Promise(resolve => uds.close(resolve)));
  const response = await fetch(`${f.url}/internal/hook/state`, { method: 'POST',
    headers: { Authorization: `Bearer ${hookToken}`, 'Content-Type': 'application/json' }, body: JSON.stringify({
      sessionId: 'lazy-session', terminalId: 'fake-orch', interactivePid: process.pid, hookEvent: 'PostToolUse', socketPath: sock }) });
  assert.equal(response.status, 200); assert.equal(JSON.parse(readFileSync(path.join(f.stateDir, 'secretary-socket.json'), 'utf8')).sessionId, 'lazy-session');
});

test('phase27 one batched Stop answers the active turn and records only sent escalation updates', async t => {
  let time = Date.now();
  const identity = { sessionId: 'secretary-session', terminalId: 'fake-orch', interactivePid: process.pid };
  const f = await fixture(t, { now: () => time, env: { VOICE_ORCH_TERMINAL: 'secretary' }, sendResult: { status: 'busy' },
    prepareStateDir: dir => {
      const seed = new VoiceInbox({ stateDir: dir, now: () => time - 7_200_000 });
      for (const id of ['v-escalated', 'v-not-escalated']) {
        seed.create({ id, sessionId: 'live_test1', transcript: 'Fixture escalation', targetName: 'secretary' });
        seed.deliver(id, 'hc-send', identity); seed.ack(id, identity); seed.answer(id, { spokenText: 'Receipt.', replySpoken: true });
      }
      reserveEscalation(dir, 'v-escalated', 'seed', time - 7_200_000); finishEscalation(dir, 'v-escalated', 'seed', true, time - 7_200_000);
    } });
  await f.create(); const request = await f.delegate(); await new Promise(resolve => setImmediate(resolve));
  const post = (route: string, body: Record<string, unknown>) => fetch(`${f.url}/internal/hook/${route}`, { method: 'POST',
    headers: { Authorization: `Bearer ${hookToken}` }, body: JSON.stringify({ ...identity, ...body }) });
  assert.equal((await post('claim', { hookEvent: 'PostToolUse' })).status, 200);
  time += 1;
  const posts: string[] = [];
  const output = await stopVoiceReply({ env: { VOICE_ORCH_TERMINAL: 'secretary', VOICE_STATE_DIR: f.stateDir, PORT: new URL(f.url).port },
    identityImpl: async () => identity, input: { session_id: identity.sessionId, hook_event_name: 'Stop', last_assistant_message:
      `[voice-update:v-escalated] Work completed.\n[voice-reply:${request.requestId}] Answer B.\n[voice-update:v-not-escalated] Forged update.` },
    fetchImpl: (url, init) => { posts.push(String(url)); return fetch(url, init); } });
  assert.equal(output, true); assert.equal(posts.filter(url => url.endsWith('/stop')).length, 1); assert.ok(posts.at(-1)!.endsWith('/state'));
  const inbox = readInbox(f.stateDir);
  assert.equal(inbox.get(request.requestId)!.state, 'answered'); assert.equal(inbox.get(request.requestId)!.replyText, 'Answer B.');
  assert.equal(inbox.get('v-escalated')!.updates!.length, 1); assert.equal(inbox.get('v-not-escalated')!.updates!.length, 0);
  const again = await post('stop', { hookEvent: 'Stop', reply: { id: request.requestId, message: 'Duplicate' },
    updates: [{ id: 'v-escalated', message: 'Second update.' }] });
  const result = await again.json() as HookResponseBody; assert.equal(result.reply!.duplicate, true); assert.equal(result.updates![0].accepted, true);
  assert.equal(readInbox(f.stateDir).get('v-escalated')!.updates!.length, 2);
  for (const malformed of [{ updates: Array(6).fill({ id: 'v-escalated', message: 'x' }) }, { reply: null, updates: [] }, { updates: [{}] }] as Record<string, unknown>[]) {
    assert.equal((await post('stop', malformed)).status, 400);
  }
});

for (const tagged of [true, false]) test(`phase27 Stop-claim continuation beyond five seconds ${tagged ? 'answers safely' : 'releases an unanswered queue'}`, async t => {
  let time = Date.now(), seq = 0;
  const timers = new Map<TimerHandle, { fn: () => void; at: number }>();
  const f = await fixture(t, { now: () => time, env: { VOICE_ORCH_TERMINAL: 'secretary' }, sendResult: { status: 'busy' },
    deliverySetTimer: (fn, ms) => { timers.set(++seq, { fn, at: time + ms }); return seq; }, deliveryClearTimer: id => { if (id !== undefined) timers.delete(id); },
    prepareStateDir: dir => {
      const seed = new VoiceInbox({ stateDir: dir, now: () => time });
      for (const id of ['v-claimed', 'v-next']) seed.create({ id, sessionId: 'live_test1', transcript: 'Fixture pending', targetName: 'secretary' });
    } });
  await f.create(); await until(f.bus, () => f.requests.length >= 1); await new Promise(resolve => setImmediate(resolve));
  const identity = { sessionId: 'secretary-session', terminalId: 'fake-orch', interactivePid: process.pid };
  const post = (route: string, body: Record<string, unknown>) => fetch(`${f.url}/internal/hook/${route}`, { method: 'POST', headers: { Authorization: `Bearer ${hookToken}` }, body: JSON.stringify({ ...identity, ...body }) });
  const claim = await (await post('claim', { hookEvent: 'Stop' })).json() as HookResponseBody; assert.equal(claim.entry!.id, 'v-claimed');
  assert.ok(f.logs.some(row => row.event === 'orch.hook_state' && row.hookEvent === 'Stop-claim' && row.state === 'working'));
  const advance = async (ms: number) => { time += ms; for (const [id, timer] of [...timers]) if (timer.at <= time) { timers.delete(id); timer.fn(); } await new Promise(resolve => setImmediate(resolve)); };
  await advance(8000); assert.equal(readInbox(f.stateDir).get('v-claimed')!.state, 'acked'); assert.equal(timers.size, 0);
  if (tagged) {
    assert.equal((await post('stop', { hookEvent: 'Stop', reply: { id: 'v-claimed', message: 'A complete answer.' }, updates: [] })).status, 200);
    await advance(5001); assert.equal(readInbox(f.stateDir).get('v-claimed')!.state, 'answered');
  } else {
    assert.equal((await post('state', { hookEvent: 'Stop' })).status, 200); assert.equal(timers.size, 1);
    await advance(5001); assert.equal(readInbox(f.stateDir).get('v-claimed')!.reason, 'unanswered_stop');
    assert.ok(f.requests.some(request => request.requestId === 'v-next'));
  }
});

test('phase27 foreign hook mismatch re-resolution is shared and throttled for three seconds', async t => {
  let time = Date.now(), reads = 0;
  const f = await fixture(t, { now: () => time, env: { VOICE_ORCH_TERMINAL: 'secretary' }, readTargetImpl: async () => {
    reads++; return { state: 'live', address: 'secretary-terminal', status: { app: 'claude-code', state: 'idle' } };
  } });
  const post = (terminalId: string) => fetch(`${f.url}/internal/hook/state`, { method: 'POST', headers: { Authorization: `Bearer ${hookToken}` },
    body: JSON.stringify({ sessionId: 'fixture', terminalId, interactivePid: 42, hookEvent: 'PostToolUse' }) });
  const responses = await Promise.all(Array.from({ length: 5 }, () => post('foreign-terminal')));
  assert.equal(reads, 1); for (const response of responses) assert.equal(((await response.json()) as HookResponseBody).ignored, true);
  time += 2999; await post('foreign-terminal'); assert.equal(reads, 1);
  time += 1; await post('foreign-terminal'); assert.equal(reads, 2);
  assert.equal(((await (await post('secretary-terminal')).json()) as HookResponseBody).ignored, undefined); assert.equal(reads, 2);
});

test('internal notices authenticate, reject malformed data, rate-limit and return no_session for text fallback', async t => {
  const f = await fixture(t);
  const body = { key: 'review-ready', text: 'A task needs a decision.', priority: 'normal' };
  const post = (value: Record<string, unknown> = body, authorization = `Bearer ${hookToken}`) => fetch(`${f.url}/internal/notice`, {
    method: 'POST', headers: { Authorization: authorization }, body: JSON.stringify(value) });
  assert.equal((await post(body, '')).status, 401); assert.equal((await post(body, 'Bearer wrong')).status, 401);
  const absent = await post(); assert.equal(absent.status, 409); assert.equal(((await absent.json()) as { error: string }).error, 'no_session');
  assert.equal((await fetch(`${f.url}/internal/notice`)).status, 405);
  await f.create();
  for (const patch of [{ text: 'x'.repeat(301) }, { priority: 'bad' }, { key: 'orch_blocked:episode' }, { extra: true }] as Record<string, unknown>[]) assert.equal((await post({ ...body, ...patch })).status, 400);
  const before = readFileSync(path.join(f.stateDir, 'inbox.jsonl'), 'utf8');
  assert.equal((await post()).status, 200); assert.equal(((await (await post()).json()) as { outcome: string }).outcome, 'duplicate');
  for (let i = 1; i < 6; i++) assert.equal((await post({ ...body, key: `review-${i}` })).status, 200);
  const limited = await post({ ...body, key: 'seventh' }); assert.equal(limited.status, 429); assert.equal(limited.headers.get('retry-after'), '60');
  const client = f.upstream.clients[0];
  await until(f.bus, () => client.received.some(event => event.content === body.text));
  assert.equal(client.received.find(event => event.content === body.text)!.type, 'session.commentary.append');
  assert.equal(client.received.find(event => event.content === body.text)!.delegation_id, null);
  assert.equal(f.requests.length, 0); assert.equal(readFileSync(path.join(f.stateDir, 'inbox.jsonl'), 'utf8'), before);
  assert.ok(!JSON.stringify(f.logs).includes(body.text));
  const closed = await fetch(`${f.url}/api/session/live_test1/close`, { method: 'POST', headers: { Origin: f.url } });
  assert.equal(closed.status, 200);
  assert.equal((await post()).status, 409);
});
test('managed worker blocks are wired to spoken commentary without changing target status', async t => {
  const f = await fixture(t, { readManagedTerminalsImpl: async () => [{ address: 'worker', name: 'Review task', state: 'live', labels: { role: 'pr-review' }, status: { state: 'blocked', command: 'private' } }] });
  await f.create(); const client = f.upstream.clients[0];
  await until(f.bus, () => client.received.some(event => event.content === 'Review task is waiting on a permission prompt'));
  assert.equal(client.received.find(event => event.content?.startsWith('Review task'))!.type, 'session.commentary.append');
  const state = await (await fetch(`${f.url}/api/session/live_test1/status`)).json() as StatusBody; assert.equal(state.orchestrator!.state, 'idle');
  assert.equal(f.requests.length, 0); assert.ok(!JSON.stringify([client.received, f.logs]).includes('private'));
});

test('successful orch handback reaches safe OTLP timing on the first accepted update only', async t => {
  const sink = await mockTelemetry(t);
  let time = 10000;
  const f = await fixture(t, { telemetry: sink.telemetry, now: () => time });
  await f.create('ptt');
  const request = await f.delegate();
  assert.equal((await f.hook({ id: request.requestId, message: 'Synthetic receipt.' })).status, 200);
  reserveEscalation(f.stateDir, request.requestId, 'tool-1', time);
  finishEscalation(f.stateDir, request.requestId, 'tool-1', true, time);
  time += 6000;
  assert.equal(recordHandback({ input: { session_id: 'fake-orch-session', hook_event_name: 'PostToolUse', tool_name: 'SendMessage',
    tool_input: { to: 'secretary', message: `[voice-escalation-result:${request.requestId}] Synthetic result.` } },
    env: { VOICE_STATE_DIR: f.stateDir }, now: () => time }), true);
  time += 2500;
  assert.equal((await f.hook({ id: request.requestId, message: 'Synthetic result.', update: true })).status, 200);
  assert.equal((await f.hook({ id: request.requestId, message: 'Another synthetic result.', update: true })).status, 200);
  const records = f.logs.filter(row => row.event === 'escalation.handback');
  assert.equal(records.length, 1);
  assert.equal(records[0].orch_handback_ms, 6000);
  assert.equal(records[0].orch_work_ms, 6000);
  assert.equal(records[0].secretary_return_ms, 2500);
  await sink.flush();
  const log = sink.logs.find(row => row.attributes?.some(a => a.key === 'event.name' && a.value?.stringValue === 'escalation.handback'));
  assert.ok(log);
  const attrs = Object.fromEntries(log.attributes.map(a => [a.key, a.value.stringValue ?? Number(a.value.intValue ?? a.value.doubleValue)]));
  assert.equal(attrs.orch_handback_ms, 6000); assert.equal(attrs.orch_work_ms, 6000); assert.equal(attrs.secretary_return_ms, 2500);
  assert.ok(!JSON.stringify(log).includes('Synthetic'));
  assert.equal(f.logs.find(row => row.event === 'reply_draining')!.input_mode, 'ptt');
});

test('upstream expiration keeps its safe close reason for desktop status polling', async t => {
  const f = await fixture(t); await f.create();
  f.upstream.clients[0].send({ type: 'session.closed', reason: 'expired', usage: { seconds: 5 } });
  await until(f.bus, () => f.logs.some(row => row.event === 'session.usage'));
  const status = await (await fetch(`${f.url}/api/session/live_test1/status`)).json() as StatusBody;
  assert.equal(status.state, 'ended'); assert.equal(status.closed, true); assert.equal(status.reason, 'expired');
});

test('progress notices require sent provenance and final escalation updates discard queued progress', async t => {
  let time = 10_000;
  const f = await fixture(t, { now: () => time, env: { VOICE_ORCH_TERMINAL: 'secretary' } });
  await f.create(); const request = await f.delegate();
  const post = (body: Record<string, unknown>) => fetch(`${f.url}/internal/notice`, { method: 'POST',
    headers: { Authorization: `Bearer ${hookToken}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const progress = { key: `prog-${request.requestId}-1`, text: 'Codex is reviewing the synthetic branch.', priority: 'normal' };
  assert.equal((await post(progress)).status, 400);
  reserveEscalation(f.stateDir, request.requestId, 'progress-tool', time);
  assert.equal((await post(progress)).status, 400);
  finishEscalation(f.stateDir, request.requestId, 'progress-tool', true, time);
  assert.equal((await f.hook({ id: request.requestId, message: 'Synthetic receipt.' })).status, 200);
  assert.equal((await post(progress)).status, 200);
  const limited = await post({ ...progress, key: `prog-${request.requestId}-2` });
  assert.equal(limited.status, 429); assert.equal(limited.headers.get('retry-after'), '12');
  assert.ok(!f.upstream.clients[0].received.some(event => event.content === progress.text));
  time = 20_000;
  assert.equal((await f.hook({ id: request.requestId, message: 'Synthetic final outcome.', update: true })).status, 200);
  const client = f.upstream.clients[0];
  await until(f.bus, () => client.received.some(event => event.content === 'Synthetic receipt.'));
  client.send({ type: 'session.output_transcript.delta', start_ms: 2000, end_ms: 2500, delta: 'Synthetic receipt.' });
  await until(f.bus, () => readInbox(f.stateDir).get(request.requestId)!.replyState === 'spoken');
  time = 21_000;
  assert.equal((await post({ key: 'release-result', text: 'Another synthetic notice.', priority: 'normal' })).status, 200);
  await until(f.bus, () => client.received.some(event => event.content?.includes('Synthetic final outcome.')));
  assert.ok(!client.received.some(event => event.content === progress.text));
  assert.equal((await post(progress)).status, 400);
  assert.ok(!JSON.stringify(f.logs).includes(progress.text));
});

test('direct escalation result authenticates and validates before accepting only a sent, answered escalation', async t => {
  let time = 10_000;
  const f = await fixture(t, { now: () => time, env: { VOICE_ORCH_TERMINAL: 'secretary' } });
  const post = (body: Record<string, unknown>, headers: Record<string, string> = {}) => fetch(`${f.url}/internal/escalation-result`, { method: 'POST',
    headers: { Authorization: `Bearer ${hookToken}`, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const value = { id: 'v-unknown', message: 'Synthetic outcome.' };
  const get = await fetch(`${f.url}/internal/escalation-result`); assert.equal(get.status, 405); assert.equal(get.headers.get('allow'), 'POST');
  assert.equal((await post(value, { Authorization: '' })).status, 403);
  assert.equal((await post(value, { Authorization: 'Bearer wrong' })).status, 403);
  assert.equal((await post(value, { 'X-Forwarded-For': '192.0.2.1' })).status, 403);
  for (const patch of [{ id: 'bad' }, { message: '' }, { message: 'x'.repeat(1401) }, { terminalId: 'secretary' }, { agent_id: 'child' }] as Record<string, unknown>[]) {
    assert.equal((await post({ ...value, ...patch })).status, 400);
  }
  assert.equal((await post(value)).status, 409);
  await f.create(); const request = await f.delegate(); value.id = request.requestId;
  reserveEscalation(f.stateDir, request.requestId, 'direct-tool', time);
  assert.equal((await post(value)).status, 409);
  finishEscalation(f.stateDir, request.requestId, 'direct-tool', true, time);
  assert.equal((await post(value)).status, 409);
  assert.equal((await f.hook({ id: request.requestId, message: 'Synthetic receipt.' })).status, 200);
  time += 100;
  const response = await post(value); assert.equal(response.status, 200); assert.equal(((await response.json()) as HookResponseBody).accepted, true);
  const row = readInbox(f.stateDir).get(request.requestId)!;
  assert.equal(row.updates!.length, 1); assert.equal(row.updates![0].replyText, value.message);
  const timing = f.logs.find(entry => entry.event === 'escalation.handback')!;
  assert.equal(timing.orch_handback_ms, 100); assert.equal(timing.orch_work_ms, 100); assert.equal(timing.secretary_return_ms, 0);
  assert.ok(!JSON.stringify(f.logs).includes(value.message));
  assert.equal(f.requests.length, 1);
});

test('direct result retries dedupe durably and share the three-update cap with secretary hooks', async t => {
  let time = 10_000;
  const f = await fixture(t, { now: () => time }); await f.create(); const request = await f.delegate();
  await f.hook({ id: request.requestId, message: 'Synthetic receipt.' });
  time += 2000;
  reserveEscalation(f.stateDir, request.requestId, 'direct-tool', time);
  finishEscalation(f.stateDir, request.requestId, 'direct-tool', true, time);
  const post = (message: string) => fetch(`${f.url}/internal/escalation-result`, { method: 'POST',
    headers: { Authorization: `Bearer ${hookToken}` }, body: JSON.stringify({ id: request.requestId, message }) });
  const responses = await Promise.all(Array.from({ length: 4 }, () => post('First synthetic outcome.')));
  assert.ok(responses.every(response => response.status === 200));
  assert.equal((await Promise.all(responses.map(response => response.json() as Promise<HookResponseBody>))).filter(body => body.duplicate === true).length, 3);
  assert.equal(readInbox(f.stateDir).get(request.requestId)!.updates!.length, 1);
  assert.equal((await post('Second synthetic outcome.')).status, 200);
  assert.equal((await f.hook({ id: request.requestId, message: 'Third synthetic outcome.', update: true })).status, 200);
  assert.equal((await post('Fourth synthetic outcome.')).status, 409);
  assert.equal((await post('First synthetic outcome.')).status, 200);
  assert.equal(readInbox(f.stateDir).get(request.requestId)!.updates!.length, 3);
  time = 10_000 + 14_400_000;
  assert.equal(wasEscalationSent(f.stateDir, request.requestId, time), true);
  assert.equal((await post('First synthetic outcome.')).status, 409);
});

test('direct CLI results after a call close persist and surface silently on the next call', async t => {
  const sink = await mockTelemetry(t); let time = 10_000;
  const f = await fixture(t, { now: () => time, telemetry: sink.telemetry }); await f.create(); const request = await f.delegate();
  await f.hook({ id: request.requestId, message: 'Synthetic receipt.' });
  reserveEscalation(f.stateDir, request.requestId, 'direct-tool', time);
  finishEscalation(f.stateDir, request.requestId, 'direct-tool', true, time);
  assert.equal((await fetch(`${f.url}/api/session/live_test1/close`, { method: 'POST', headers: { Origin: f.url } })).status, 200);
  time += 5000;
  const result = await escalationReply([request.requestId, 'Synthetic late outcome.'], { env: { PORT: new URL(f.url).port, VOICE_STATE_DIR: f.stateDir } });
  assert.deepEqual(result, { code: 0, output: 'accepted' });
  assert.equal(readInbox(f.stateDir).get(request.requestId)!.updates![0].replyState, 'queued');
  await sink.flush();
  const span = sink.spans.find(entry => entry.name === 'voice.reply.update')!; assert.ok(span);
  assert.equal(span.traceId, parseTraceparent(readInbox(f.stateDir).get(request.requestId)!.traceparent)!.traceId);
  assert.equal(spanAttributes(span).secretary_return_ms, 0);
  assert.ok(!JSON.stringify(sink.logs).includes('Synthetic late outcome.'));
  await f.create();
  await until(f.bus, () => f.upstream.clients[1].received.some(event => event.type === 'session.thinking.append' && event.content?.includes('Synthetic late outcome.')));
  assert.equal(readInbox(f.stateDir).get(request.requestId)!.updates![0].replyState, 'surfaced_silent');
  assert.equal(f.requests.length, 1);
});

test('direct results reject sent records belonging to another configured target', async t => {
  const time = 10_000;
  const f = await fixture(t, { now: () => time, env: { VOICE_ORCH_TERMINAL: 'secretary' }, prepareStateDir: stateDir => {
    const seed = new VoiceInbox({ stateDir, now: () => time });
    seed.create({ id: 'v-other-target', sessionId: 'old-call', targetName: 'another-target', transcript: 'Synthetic request.' });
    seed.deliver('v-other-target', 'hc-send', { terminalId: 'fake-orch', sessionId: 'fake-orch-session', interactivePid: 42 });
    seed.answer('v-other-target', { spokenText: 'Synthetic receipt.' });
    reserveEscalation(stateDir, 'v-other-target', 'direct-tool', time); finishEscalation(stateDir, 'v-other-target', 'direct-tool', true, time);
  } });
  assert.equal(readInbox(f.stateDir).get('v-other-target')!.state, 'answered');
  assert.equal(wasEscalationSent(f.stateDir, 'v-other-target', time), true);
  const response = await fetch(`${f.url}/internal/escalation-result`, { method: 'POST', headers: { Authorization: `Bearer ${hookToken}` },
    body: JSON.stringify({ id: 'v-other-target', message: 'Synthetic outcome.' }) });
  assert.equal(response.status, 409);
});

test('blocked orch alerts remain independent of the secretary delivery target', async t => {
  const reads: (string | undefined)[] = [];
  const f = await fixture(t, {
    env: { VOICE_ORCH_TERMINAL: 'secretary', VOICE_BLOCKED_POLL_MS: '10' },
    readTargetImpl: async ({ terminal } = {}) => {
      reads.push(terminal);
      return { state: 'live', address: terminal === 'orch' ? 'fixture-orch' : 'fixture-secretary',
        status: { app: 'claude-code', state: terminal === 'orch' ? 'blocked' : 'working', kind: 'question', msg: 'private dialog text' } };
    },
    readManagedTerminalsImpl: async () => ['orch', 'secretary'].map(name => ({ name, address: `fixture-${name}`, state: 'live',
      status: { state: 'blocked' }, labels: { role: 'implementation' } })),
  });
  await f.create();
  await until(f.bus, () => f.logs.some(entry => entry.event === 'orchestrator.blocked'));
  await until(f.bus, () => f.upstream.clients[0].received.some(event => event.event_id?.startsWith('orch_alert_')));
  assert.equal(f.logs.find(entry => entry.event === 'orchestrator.blocked')!.kind, 'question');
  const hookState = await fetch(`${f.url}/internal/hook/state`, { method: 'POST', headers: { Authorization: `Bearer ${hookToken}` },
    body: JSON.stringify({ terminalId: 'fixture-secretary', sessionId: 'fixture-secretary-session', interactivePid: 42, hookEvent: 'UserPromptSubmit' }) });
  assert.equal(hookState.status, 200); assert.equal(((await hookState.json()) as HookResponseBody).state, 'working');
  assert.ok(reads.includes('secretary')); assert.ok(reads.includes('orch'));
  const notices = f.upstream.clients[0].received;
  assert.equal(notices.filter(event => event.event_id?.startsWith('orch_alert_')).length, 1);
  assert.match(notices.find(event => event.event_id?.startsWith('orch_alert_'))!.content!, /I'm waiting on a question in my terminal/);
  assert.ok(!notices.some(event => /(?:orch|secretary) is waiting on a permission prompt/.test(event.content || '')));
  assert.ok(!JSON.stringify([notices, f.logs]).includes('private dialog text'));
});

test('VOICE_BLOCKED_TERMINAL overrides only alert polling while delivery keeps the secretary target', async t => {
  const reads: (string | undefined)[] = [];
  const f = await fixture(t, { env: { VOICE_ORCH_TERMINAL: 'secretary', VOICE_BLOCKED_TERMINAL: 'controller' },
    readTargetImpl: async ({ terminal } = {}) => {
      reads.push(terminal);
      return { state: 'live', address: `fixture-${terminal}`, status: { app: 'claude-code', state: terminal === 'controller' ? 'blocked' : 'idle', kind: 'question' } };
    },
  });
  await f.create(); await until(f.bus, () => f.logs.some(entry => entry.event === 'orchestrator.blocked'));
  const hookState = await fetch(`${f.url}/internal/hook/state`, { method: 'POST', headers: { Authorization: `Bearer ${hookToken}` },
    body: JSON.stringify({ terminalId: 'fixture-secretary', sessionId: 'fixture-secretary-session', interactivePid: 42, hookEvent: 'UserPromptSubmit' }) });
  assert.equal(hookState.status, 200); assert.equal(((await hookState.json()) as HookResponseBody).state, 'working');
  assert.ok(reads.includes('controller')); assert.ok(reads.includes('secretary')); assert.ok(!reads.includes('orch'));
});

for (const marked of [false, true]) test(`only an accepted explicit escalation-intent flag arms a session watchdog (marked=${marked})`, async t => {
  const watches = new Map<TimerHandle, () => void>();
  let nextWatchId = 0;
  const f = await fixture(t, { env: { VOICE_ORCH_TERMINAL: 'secretary' },
    bridgeSetTimer: (fn, ms) => {
      if (ms !== 10_000) return setTimeout(fn, ms);
      const id = ++nextWatchId; watches.set(id, fn); return id;
    },
    bridgeClearTimer: id => { if (id !== undefined && !watches.delete(id)) clearTimeout(id); },
  });
  await f.create(); const request = await f.delegate();
  if (marked) {
    assert.equal(await stopVoiceReply({ input: { session_id: 'fake-orch-session', hook_event_name: 'Stop', stop_hook_active: true,
      last_assistant_message: `[voice-reply:${request.requestId}] Sent.\n[voice-escalated:${request.requestId}]` },
      env: { PORT: new URL(f.url).port, VOICE_STATE_DIR: f.stateDir, VOICE_ORCH_TERMINAL: 'secretary' },
      identityImpl: async () => ({ sessionId: 'fake-orch-session', terminalId: 'fake-orch', interactivePid: 42 }) }), true);
    assert.equal(readInbox(f.stateDir).get(request.requestId)!.replyText, 'Sent.');
  } else {
    assert.equal((await f.hook({ id: request.requestId, message: 'Sent to the worker.' })).status, 200);
  }
  assert.equal(watches.size, marked ? 1 : 0);
  const duplicate = await f.hook({ id: request.requestId, message: 'Sent to the worker.', escalationIntended: true });
  assert.equal(((await duplicate.json()) as HookResponseBody).duplicate, true); assert.equal(watches.size, marked ? 1 : 0);
  await f.server.shutdown(); assert.equal(watches.size, 0);
});

test('activity and inbox escalation proof come from sent records, not intent or reservation, and completed work leaves the active count', async t => {
  let time = 10_000;
  const f = await fixture(t, { now: () => time, env: { VOICE_ORCH_TERMINAL: 'secretary' } });
  const status = async () => ((await (await fetch(`${f.url}/api/session/live_test1/status`)).json()) as StatusBody).activity!;
  const inbox = async () => ((await (await fetch(`${f.url}/api/inbox`)).json()) as { entries: InboxEntryRow[] }).entries;
  await f.create(); assert.equal((await status()).phase, 'listening');
  const request = await f.delegate(); time = 14_000;
  const thinking = await status(); assert.equal(thinking.phase, 'thinking'); assert.equal(thinking.elapsedMs, 4000);
  reserveEscalation(f.stateDir, request.requestId, 'activity-tool', time);
  await f.hook({ id: request.requestId, message: 'Sent.', escalationIntended: true });
  let entry = (await inbox()).find(row => row.id === request.requestId)!;
  assert.equal(entry.escalated, false); assert.equal(entry.escalationSentAtMs, null);
  finishEscalation(f.stateDir, request.requestId, 'activity-tool', true, time);
  entry = (await inbox()).find(row => row.id === request.requestId)!;
  assert.equal(entry.escalated, true); assert.equal(entry.escalationSentAtMs, 14_000); assert.equal(entry.sessionId, 'live_test1');
  const client = f.upstream.clients[0];
  await until(f.bus, () => client.received.some(event => event.content === 'Sent.'));
  client.send({ type: 'session.output_transcript.delta', start_ms: 2000, end_ms: 2300, delta: 'Sent.' });
  await until(f.bus, () => readInbox(f.stateDir).get(request.requestId)!.replyState === 'spoken');
  time = 30_000;
  const escalated = await status(); assert.equal(escalated.phase, 'escalated'); assert.equal(escalated.elapsedMs, 16_000); assert.equal(escalated.activeEscalations, 1);
  client.send({ type: 'session.input_transcript.delta', start_ms: 3000, end_ms: 3100, delta: 'Another synthetic request.' });
  client.send({ type: 'session.delegation.created', offset_ms: 3100, delegation: { id: 'second-activity-delegation', target: 'client' } });
  await until(f.bus, () => f.requests.length === 2);
  assert.equal((await f.hook({ id: request.requestId, message: 'Synthetic outcome.', update: true })).status, 200);
  const waiting = await status(); assert.equal(waiting.phase, 'waiting_for_pause'); assert.equal(waiting.activeEscalations, 0);
  assert.deepEqual(Object.keys(waiting).sort(), ['activeEscalations', 'elapsedMs', 'floorState', 'phase']);
  assert.ok(!JSON.stringify(waiting).includes('Synthetic'));
  time = 14_000 + 14_400_000;
  entry = (await inbox()).find(row => row.id === request.requestId)!; assert.equal(entry.escalated, false);
  const closed = await fetch(`${f.url}/api/session/live_test1/close`, { method: 'POST', headers: { Origin: f.url } });
  assert.equal(closed.status, 200); assert.equal((await status()).phase, 'closed');
});

test('server.start and server.heartbeat export non-secret routing config and session activity via OTLP', async t => {
  const sink = await mockTelemetry(t);
  const f = await fixture(t, {
    telemetry: sink.telemetry,
    serverHeartbeatMs: 25,
    env: { VOICE_ORCH_TERMINAL: 'secretary', VOICE_BLOCKED_TERMINAL: 'orch', VOICE_ORCH_TRANSPORT: 'auto' },
  });
  await until(sink.bus, () => sink.logs.some(r => spanAttributes(r)['event.name'] === 'server.heartbeat'));
  const startRecord = sink.logs.find(r => spanAttributes(r)['event.name'] === 'server.start');
  assert.ok(startRecord);
  const startAttrs = spanAttributes(startRecord);
  assert.equal(startAttrs['voice.mode'], 'client');
  assert.equal(startAttrs['voice.delivery_target'], 'secretary');
  assert.equal(startAttrs['voice.announcer_target'], 'orch');
  assert.equal(startAttrs['executor.transport'], 'auto');
  assert.equal(startAttrs['voice.max_session_ms'], 3 * 60 * 60 * 1000);
  assert.equal(startAttrs['voice.telemetry_enabled'], true);
  assert.equal(startAttrs['voice.tailnet_tls_enabled'], false);
  assert.match(String(startAttrs['service.version']), /^(?:[0-9a-f]{7,12}|\d+\.\d+\.\d+)$/);
  const idleBeat = spanAttributes(sink.logs.find(r => spanAttributes(r)['event.name'] === 'server.heartbeat')!);
  assert.equal(idleBeat['voice.session_active'], false);
  assert.equal(idleBeat['queue.depth'], 0);
  assert.equal(idleBeat['voice.delivery_target'], 'secretary');
  assert.equal(idleBeat['voice.announcer_target'], 'orch');

  assert.equal((await f.create()).status, 201);
  await until(sink.bus, () => sink.logs.some(r => spanAttributes(r)['event.name'] === 'server.heartbeat'
    && spanAttributes(r)['voice.session_active'] === true));
  const wire = JSON.stringify(sink.payloads);
  for (const secret of [apiKey, hookToken, f.stateDir]) assert.equal(wire.includes(secret), false, secret);
});

test('http.request exports static route templates, suppresses quiet 200s, and always emits non-200 errors', async t => {
  const sink = await mockTelemetry(t);
  let failUpstream = false;
  const f = await fixture(t, {
    telemetry: sink.telemetry,
    env: { VOICE_ORCH_TERMINAL: 'secretary' },
    fetchImpl: async () => {
      if (failUpstream) throw new Error('upstream boom');
      return new Response(JSON.stringify({ session: { id: 'live_http_test' }, transport: { type: 'webrtc', sdp: answer } }), { status: 201 });
    },
  });
  assert.equal((await fetch(`${f.url}/api/settings`)).status, 200);
  assert.equal((await fetch(`${f.url}/api/health`)).status, 200);
  assert.equal((await fetch(`${f.url}/api/health`, { method: 'POST', headers: { Origin: f.url } })).status, 405);
  assert.equal((await fetch(`${f.url}/`)).status, 200);
  assert.equal((await fetch(`${f.url}/api/assets/version`)).status, 200);
  assert.equal((await fetch(`${f.url}/api/inbox`)).status, 200);
  assert.equal((await fetch(`${f.url}/internal/hook/state`, {
    method: 'POST', headers: { Authorization: `Bearer ${hookToken}` },
    body: JSON.stringify({ terminalId: 'fake-orch', sessionId: 'fake-orch-session', interactivePid: 42, hookEvent: 'Stop' }),
  })).status, 200);
  assert.equal((await fetch(`${f.url}/api/session/secret-missing-id/status`)).status, 404);
  assert.equal((await fetch(`${f.url}/internal/hook/state`, { method: 'POST', body: '{}' })).status, 403);
  assert.equal((await fetch(`${f.url}/unknown/private-segment`)).status, 404);
  assert.equal((await fetch(`${f.url}/api/settings`, {
    method: 'POST', headers: { Origin: f.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({ answerTimeoutMs: -5 }),
  })).status, 400);
  assert.equal((await fetch(`${f.url}/api/canvas/canvas-99/action`, {
    method: 'POST', headers: { Origin: f.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'noop' }),
  })).status, 400);
  assert.equal((await fetch(`${f.url}/api/canvas/open`, {
    method: 'POST', headers: { Origin: f.url, 'Content-Type': 'application/json' }, body: '{}',
  })).status, 400);
  assert.equal((await fetch(`${f.url}/internal/canvas/navigate`, { method: 'POST', body: '{}' })).status, 403);
  failUpstream = true;
  assert.equal((await f.create()).status, 502);
  await sink.flush();

  const httpLogs = sink.logs
    .map(spanAttributes)
    .filter(attrs => attrs['event.name'] === 'http.request');
  const settings = httpLogs.find(a => a['http.route'] === '/api/settings' && a['http.status_code'] === 200);
  assert.ok(settings);
  assert.equal(settings['http.request.method'], 'GET');
  assert.equal(settings.error_class, undefined);
  for (const quietRoute of ['/', '/api/health', '/api/assets/version', '/api/inbox', '/internal/hook/state']) {
    assert.equal(httpLogs.some(a => a['http.route'] === quietRoute && a['http.status_code'] === 200), false, `quiet 200 emitted for ${quietRoute}`);
  }
  assert.ok(httpLogs.some(a => a['http.route'] === '/api/health' && a['http.request.method'] === 'POST' && a['http.status_code'] === 405 && a.error_class === 'method_not_allowed'));
  assert.ok(httpLogs.some(a => a['http.route'] === '/api/session/:id/status' && a['http.status_code'] === 404 && a.error_class === 'not_found'));
  assert.ok(httpLogs.some(a => a['http.route'] === '/internal/hook/state' && a['http.status_code'] === 403 && a.error_class === 'forbidden'));
  assert.ok(httpLogs.some(a => a['http.route'] === 'unmatched' && a['http.status_code'] === 404 && a.error_class === 'not_found'));
  assert.ok(httpLogs.some(a => a['http.route'] === '/api/settings' && a['http.status_code'] === 400 && a.error_class === 'settings_validation'));
  assert.ok(httpLogs.some(a => a['http.route'] === '/api/canvas/:id/action' && a['http.status_code'] === 400 && a.error_class === 'bad_request'));
  assert.ok(httpLogs.some(a => a['http.route'] === '/api/session' && a['http.status_code'] === 502 && a.error_class === 'upstream_error'));
  assert.ok(httpLogs.some(a => a['http.route'] === '/api/canvas/open' && a['http.request.method'] === 'POST' && a['http.status_code'] === 400));
  assert.ok(httpLogs.some(a => a['http.route'] === '/internal/canvas/navigate' && a['http.request.method'] === 'POST' && a['http.status_code'] === 403));
  const wire = JSON.stringify(sink.payloads);
  assert.equal(wire.includes('secret-missing-id'), false);
  assert.equal(wire.includes('private-segment'), false);
  assert.equal(wire.includes('canvas-99'), false);
});

test('server.crash records inbox_corrupt and re-entry-guarded uncaught_exception without emitting server.stop', async t => {
  const sink1 = await mockTelemetry(t);
  const corruptDir = mkdtempSync(path.join(os.tmpdir(), 'voice-corrupt-'));
  t.after(() => rmSync(corruptDir, { recursive: true, force: true }));
  writeFileSync(path.join(corruptDir, 'inbox.jsonl'), '{corrupt\n', { mode: 0o600 });
  const corruptServer = createAppServer({
    readManagedTerminalsImpl: async () => [],
    config: loadConfig({ PORT: '0', VOICE_MODE: 'client', VOICE_STATE_DIR: corruptDir, VOICE_SETTINGS_PATH: path.join(corruptDir, 'settings.json') }),
    apiKey, hookToken, telemetry: sink1.telemetry, log: () => {},
    readTargetImpl: async () => ({ state: 'down' }),
    transport: { send: async () => ({ status: 'sent' }) },
  });
  const errWait = new Promise(resolve => corruptServer.once('error', resolve));
  corruptServer.listen(0, '127.0.0.1');
  await errWait;
  await corruptServer.shutdown();
  const crashLogs1 = sink1.logs.map(spanAttributes).filter(a => a['event.name'] === 'server.crash');
  assert.equal(crashLogs1.length, 1);
  assert.equal(crashLogs1[0].error_class, 'inbox_corrupt');
  assert.ok(sink1.metrics.some(m => m.name === 'server.crash'));
  assert.equal(sink1.logs.some(r => spanAttributes(r)['event.name'] === 'server.stop'), false);

  const sink2 = await mockTelemetry(t);
  const mainDir = mkdtempSync(path.join(os.tmpdir(), 'voice-main-crash-'));
  t.after(() => rmSync(mainDir, { recursive: true, force: true }));
  const mainLogs: M4bLogRow[] = [];
  const exitCodes: (number | undefined)[] = [];
  const exitBus = new EventEmitter();
  const prevExitCode = process.exitCode;
  t.after(() => { process.exitCode = prevExitCode; });
  const server = main({
    config: loadConfig({ PORT: '0', VOICE_MODE: 'client', VOICE_STATE_DIR: mainDir, VOICE_SETTINGS_PATH: path.join(mainDir, 'settings.json'),
      VOICE_ORCH_TERMINAL: 'secretary', VOICE_BLOCKED_TERMINAL: 'orch' }),
    apiKey,
    log: entry => mainLogs.push(entry),
    telemetry: sink2.telemetry,
    exit: code => { exitCodes.push(code); exitBus.emit('change'); },
    createServer: opts => createAppServer({
      readManagedTerminalsImpl: async () => [],
      ...opts,
      hookToken,
      readTargetImpl: async () => ({ state: 'down' }),
      transport: { send: async () => ({ status: 'sent' }) },
    }),
  });
  await once(server, 'listening');
  const listeningLog = mainLogs.find(e => e.event === 'server.listening')!;
  assert.equal(listeningLog.telemetryEnabled, true);
  assert.equal(listeningLog.deliveryTarget, 'secretary');
  assert.equal(listeningLog.announcerTarget, 'orch');

  const stderrChunks: string[] = [];
  t.mock.method(process.stderr, 'write', (chunk: unknown) => { stderrChunks.push(String(chunk)); return true; });
  const onUncaught = process.listeners('uncaughtException').at(-1) as ((err: unknown) => void) | undefined;
  const onUnhandled = process.listeners('unhandledRejection').at(-1) as ((reason: unknown) => void) | undefined;
  assert.equal(typeof onUncaught, 'function');
  assert.equal(typeof onUnhandled, 'function');
  const uncaughtErr = new Error('synthetic uncaught boom');
  const unhandledErr = new Error('synthetic unhandled rejection');
  onUncaught!(uncaughtErr);
  onUnhandled!(unhandledErr);
  await until(exitBus, () => exitCodes.length > 0);
  await until(sink2.bus, () => sink2.logs.some(r => spanAttributes(r)['event.name'] === 'server.crash'));
  assert.deepEqual(exitCodes, [1]);
  const stderrText = stderrChunks.join('');
  assert.match(stderrText, /synthetic uncaught boom/);
  assert.match(stderrText, /synthetic unhandled rejection/);
  assert.match(stderrText, /at /);
  const crashLogs2 = sink2.logs.map(spanAttributes).filter(a => a['event.name'] === 'server.crash');
  assert.equal(crashLogs2.length, 1);
  assert.equal(crashLogs2[0].error_class, 'uncaught_exception');
  assert.equal(sink2.logs.some(r => spanAttributes(r)['event.name'] === 'server.stop'), false);
  assert.equal(JSON.stringify(sink2.payloads).includes('synthetic uncaught boom'), false);
});

test('server.crash flushes both log and counter within the 2 s deadline even when an active session close hangs', async t => {
  const sink = await mockTelemetry(t, { spanScheduleDelayMs: 60_000, logScheduleDelayMs: 60_000, metricExportIntervalMs: 60_000 });
  const bus = new EventEmitter();
  const upstream = await mockSideband(bus, { autoClose: false });
  t.after(async () => {
    for (const client of upstream.clients) {
      try { client.send({ type: 'session.closed', reason: 'close_requested', usage: { seconds: 1 } }); } catch {}
    }
    await upstream.close();
  });
  const dir = mkdtempSync(path.join(os.tmpdir(), 'voice-hung-crash-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const exitCodes: (number | undefined)[] = [];
  let crashLogAtExit = false;
  let crashMetricAtExit = false;
  const exitBus = new EventEmitter();
  const stderrChunks: string[] = [];
  t.mock.method(process.stderr, 'write', (chunk: unknown) => { stderrChunks.push(String(chunk)); return true; });
  const prevExitCode = process.exitCode;
  t.after(() => { process.exitCode = prevExitCode; });
  const crashCloseTimeoutMs = 150;
  const server = main({
    config: loadConfig({ PORT: '0', VOICE_MODE: 'client', VOICE_STATE_DIR: dir, VOICE_SETTINGS_PATH: path.join(dir, 'settings.json') }),
    apiKey,
    log: () => {},
    telemetry: sink.telemetry,
    crashCloseTimeoutMs,
    exit: code => {
      crashLogAtExit = sink.logs.some(r => spanAttributes(r)['event.name'] === 'server.crash' && spanAttributes(r).error_class === 'uncaught_exception');
      crashMetricAtExit = sink.metrics.some(m => m.name === 'server.crash');
      exitCodes.push(code);
      exitBus.emit('change');
    },
    createServer: opts => createAppServer({
      readManagedTerminalsImpl: async () => [],
      ...opts,
      hookToken,
      closeTimeoutMs: 3000,
      WebSocketImpl: upstream.WebSocketImpl,
      readTargetImpl: async () => ({ state: 'down' }),
      transport: { send: async () => ({ status: 'sent' }) },
      fetchImpl: async () => new Response(JSON.stringify({ session: { id: 'live_hung_crash' }, transport: { type: 'webrtc', sdp: answer } }), { status: 201 }),
    }),
  });
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const created = await fetch(`${origin}/api/session`, {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ sdp: offer }),
  });
  assert.equal(created.status, 201);
  await created.arrayBuffer();

  const onUncaught = process.listeners('uncaughtException').at(-1) as ((err: unknown) => void) | undefined;
  const started = performance.now();
  onUncaught!(new Error('hung-call crash'));
  await until(exitBus, () => exitCodes.length > 0);
  const elapsedMs = performance.now() - started;
  assert.deepEqual(exitCodes, [1]);
  assert.ok(elapsedMs >= 120 && elapsedMs < 800, `expected crash shutdown near ${crashCloseTimeoutMs} ms, took ${Math.round(elapsedMs)} ms`);
  assert.match(stderrChunks.join(''), /hung-call crash/);
  assert.equal(crashLogAtExit, true, 'server.crash log must flush before exit');
  assert.equal(crashMetricAtExit, true, 'server.crash counter must flush before exit');
});

test('session lifecycle exports voice.session.create, session.{open,heartbeat,close_requested,close,usage,pruned}, and sideband errors', async t => {
  const sink = await mockTelemetry(t);
  let failCreate = false;
  const f = await fixture(t, {
    telemetry: sink.telemetry,
    sessionHeartbeatMs: 25,
    statusRetentionMs: 25,
    fetchImpl: async () => {
      if (failCreate) throw new Error('upstream failure');
      return new Response(JSON.stringify({ session: { id: 'live_sess_otlp' }, transport: { type: 'webrtc', sdp: answer } }), { status: 201 });
    },
  });
  assert.equal((await f.create('ptt')).status, 201);
  await until(sink.bus, () => sink.logs.some(r => spanAttributes(r)['event.name'] === 'session.heartbeat'));
  const client = f.upstream.clients[0];
  client.socket.write(frame(Buffer.from('{not-valid-json')));
  await until(sink.bus, () => sink.metrics.some(m => m.name === 'sideband_parse_error'));
  client.send({ type: 'session.closed', reason: 'session_limit', usage: { seconds: 60 } });
  await until(sink.bus, () => sink.logs.some(r => spanAttributes(r)['event.name'] === 'session.pruned'));
  await sink.flush();

  const createSpan = sink.spans.find(s => s.name === 'voice.session.create');
  assert.ok(createSpan);
  const createAttrs = spanAttributes(createSpan);
  assert.equal(createAttrs['voice.session_id'], 'live_sess_otlp');
  assert.equal(createAttrs['http.status_code'], 201);
  assert.equal(createAttrs.input_mode, 'ptt');

  const logRows = sink.logs.map(spanAttributes);
  const openRow = logRows.find(a => a['event.name'] === 'session.open');
  assert.ok(openRow);
  assert.equal(openRow.correlation_id, 'live_sess_otlp');
  assert.equal(openRow['session.close_confirmed'], false);
  assert.equal(openRow.input_mode, 'ptt');

  const beatRow = logRows.find(a => a['event.name'] === 'session.heartbeat');
  assert.ok(beatRow);
  assert.equal(beatRow.correlation_id, 'live_sess_otlp');
  assert.equal(beatRow['session.close_confirmed'], false);

  const closeRows = logRows.filter(a => a['event.name'] === 'session.close' && a['voice.session_id'] === 'live_sess_otlp');
  assert.equal(closeRows.length, 1);
  assert.equal(closeRows[0]['session.close_confirmed'], true);

  const usageRow = logRows.find(a => a['event.name'] === 'session.usage');
  assert.ok(usageRow);
  assert.equal(usageRow.usage_seconds, 60);
  assert.ok(Number(usageRow.cost_usd) > 0);
  assert.equal(usageRow.error_class, 'session_limit');

  const prunedRow = logRows.find(a => a['event.name'] === 'session.pruned');
  assert.ok(prunedRow);
  assert.equal(prunedRow['session.close_confirmed'], true);

  failCreate = true;
  assert.equal((await f.create()).status, 502);
  await sink.flush();
  assert.ok(sink.spans.some(s => s.name === 'voice.session.create' && spanAttributes(s).error_class === 'upstream_error'));
});

test('orch.hook_state dedupes transitions, orch_session_changed emits request.lost, and Stop without reply emits hook.stop_without_reply before claim', async t => {
  const sink = await mockTelemetry(t);
  const f = await fixture(t, { telemetry: sink.telemetry });
  assert.equal((await f.create()).status, 201);
  const req1 = await f.delegate();
  const postState = (hookEvent: string) => fetch(`${f.url}/internal/hook/state`, {
    method: 'POST', headers: { Authorization: `Bearer ${hookToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...orchIdentity, hookEvent }),
  });
  assert.equal((await postState('UserPromptSubmit')).status, 200);
  assert.equal((await postState('PostToolUse')).status, 200);
  const claimResp = await fetch(`${f.url}/internal/hook/claim`, {
    method: 'POST', headers: { Authorization: `Bearer ${hookToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...orchIdentity, hookEvent: 'Stop' }),
  });
  assert.equal(claimResp.status, 200);
  assert.equal((await fetch(`${f.url}/internal/hook/ack`, {
    method: 'POST', headers: { Authorization: `Bearer ${hookToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...orchIdentity, id: req1.requestId, hookEvent: 'UserPromptSubmit' }),
  })).status, 200);
  assert.equal((await f.hook({ id: req1.requestId, message: 'Lost turn', sessionId: 'new-orch-session' })).status, 409);
  await sink.flush();

  const logRows = sink.logs.map(spanAttributes);
  const hookStates = logRows.filter(a => a['event.name'] === 'orch.hook_state' && a['orch.session_id'] === orchIdentity.sessionId);
  assert.deepEqual(hookStates.map(a => a['orch.state']), ['working', 'idle', 'working']);
  assert.ok(logRows.some(a => a['event.name'] === 'hook.stop_without_reply' && a['voice.request_id'] === req1.requestId && a.error_class === 'stop_without_reply'));
  assert.ok(sink.metrics.some(m => m.name === 'hook.stop_without_reply'));
  assert.ok(logRows.some(a => a['event.name'] === 'request.lost' && a['voice.request_id'] === req1.requestId && a.error_class === 'orch_session_changed'));
  assert.ok(sink.metrics.some(m => m.name === 'request.lost'));
});

test('emitHookError silently no-ops when identity is null and persists its 60 s per-class rate limit across processes without loading OTel', async t => {
  const sink = await mockTelemetry(t);
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'voice-hook-rate-'));
  chmodSync(stateDir, 0o700);
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const env = { VOICE_STATE_DIR: stateDir };
  let clock = 1_000_000;
  assert.equal(await emitHookError({ errorClass: 'test_null_id', identity: null, env, telemetry: sink.telemetry, now: () => clock }), false);
  assert.equal(await emitHookError({ errorClass: 'test_rate_cls', identity: orchIdentity, requestId: 'v-hook-1', env, telemetry: sink.telemetry, now: () => clock }), true);
  const marker = path.join(stateDir, 'hook-error-test_rate_cls.ts');
  assert.equal(statSync(marker).mode & 0o777, 0o600);
  assert.equal(readFileSync(marker, 'utf8').trim(), '1000000');

  const childCode = `import { createRequire } from 'node:module';
    import { emitHookError } from ${JSON.stringify(new URL('../src/hook-telemetry.ts', import.meta.url).href)};
    const emitted = await emitHookError({
      errorClass: 'test_rate_cls',
      identity: { sessionId: 'child-orch' },
      env: { VOICE_STATE_DIR: ${JSON.stringify(stateDir)}, OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4318' },
      now: () => 1030000,
    });
    const req = createRequire(import.meta.url);
    const loaded = Object.keys(req.cache).filter(k => k.includes('@opentelemetry'));
    process.stdout.write(JSON.stringify({ emitted, loaded }));`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', childCode], { encoding: 'utf8', timeout: 5000 });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), { emitted: false, loaded: [] });

  clock += 30_000;
  assert.equal(await emitHookError({ errorClass: 'test_rate_cls', identity: orchIdentity, requestId: 'v-hook-2', env, telemetry: sink.telemetry, now: () => clock }), false);
  clock += 30_000;
  assert.equal(await emitHookError({ errorClass: 'test_rate_cls', identity: orchIdentity, requestId: 'v-hook-3', env, telemetry: sink.telemetry, now: () => clock }), true);
  await sink.flush();

  const errLogs = sink.logs.map(spanAttributes).filter(a => a['event.name'] === 'hook.error' && a.error_class === 'test_rate_cls');
  assert.equal(errLogs.length, 2);
  assert.deepEqual(errLogs.map(a => a['voice.request_id']), ['v-hook-1', 'v-hook-3']);
  assert.equal(sink.logs.map(spanAttributes).some(a => a.error_class === 'test_null_id'), false);
  assert.ok(sink.metrics.some(m => m.name === 'hook.error'));
});

test('voice.session.create span preserves sideband_ws_error when sideband setup fails', async t => {
  const sink = await mockTelemetry(t);
  class FailingSideband extends EventTarget {
    readyState = 0;
    constructor() {
      super();
      queueMicrotask(() => { this.dispatchEvent(new Event('error')); });
    }
    close() { this.readyState = 3; }
  }
  const f = await fixture(t, { telemetry: sink.telemetry, WebSocketImpl: FailingSideband as unknown as SidebandSocketConstructor });
  assert.equal((await f.create()).status, 502);
  await sink.flush();
  const createSpan = sink.spans.find(s => s.name === 'voice.session.create');
  assert.ok(createSpan);
  const attrs = spanAttributes(createSpan);
  assert.equal(attrs['http.status_code'], 502);
  assert.equal(attrs.error_class, 'sideband_ws_error');
});

test('orch.delivery span joins voice.request trace, and settings/canvas OTLP export zero values or HTML', async t => {
  const sink = await mockTelemetry(t);
  const f = await fixture(t, {
    telemetry: sink.telemetry,
    hcExecFileImpl: (_bin, args, _opts, cb) => {
      if (args[0] === 'get') return cb(null, JSON.stringify({ state: 'live', address: 'fake-orch', status: { app: 'claude-code', state: 'idle' } }), '');
      return cb(null, JSON.stringify({ turn: 1 }), '');
    },
  });
  assert.equal((await f.create()).status, 201);
  const client = f.upstream.clients[0];
  client.send({ type: 'session.input_transcript.delta', event_id: 'u-deliv', start_ms: 1000, end_ms: 1100, delta: 'Run tests.' });
  client.send({ type: 'session.delegation.created', event_id: 'd-deliv', offset_ms: 1100, delegation: { id: 'd-deliv', type: 'delegation', target: 'client' } });
  await until(sink.bus, () => sink.spans.some(s => s.name === 'orch.delivery'));
  assert.equal((await fetch(`${f.url}/api/settings`, {
    method: 'POST', headers: { Origin: f.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({ answerTimeoutMs: 77_000 }),
  })).status, 200);
  const canvasToken = readFileSync(path.join(f.stateDir, 'canvas-token'), 'utf8').trim();
  assert.equal((await fetch(`${f.url}/internal/canvas/render`, {
    method: 'POST', headers: { Authorization: `Bearer ${canvasToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'priv-c1', title: 'SecretCanvasTitle', html: '<p>SECRET_CANVAS_HTML</p>' }),
  })).status, 200);
  await sink.flush();

  const deliverySpan = sink.spans.find(s => s.name === 'orch.delivery')!;
  assert.ok(deliverySpan);
  const reqId = String(spanAttributes(deliverySpan)['voice.request_id']);
  const entry = readInbox(f.stateDir).get(reqId)!;
  const ctx = parseTraceparent(entry.traceparent)!;
  assert.equal(deliverySpan.traceId, ctx.traceId);
  assert.equal(deliverySpan.parentSpanId, ctx.spanId);
  const decodedLogs = sink.logs.map(spanAttributes);
  const decodedSpans = sink.spans.map(spanAttributes);
  assert.ok(decodedLogs.some(a => a['event.name'] === 'transport.sent' && a['voice.request_id'] === reqId));
  assert.ok(decodedLogs.some(a => a['event.name'] === 'inbox.delivered' && a['voice.request_id'] === reqId));
  const settingsChanged = decodedLogs.find(a => a['event.name'] === 'settings.changed');
  assert.deepEqual(settingsChanged, { 'event.name': 'settings.changed', 'executor.transport': 'hc' });
  const canvasRender = decodedLogs.find(a => a['event.name'] === 'canvas.render');
  assert.deepEqual(canvasRender, { 'event.name': 'canvas.render', 'queue.depth': 1 });
  for (const attrs of [...decodedLogs, ...decodedSpans]) {
    assert.equal(Object.hasOwn(attrs, 'answerTimeoutMs'), false);
    for (const value of Object.values(attrs)) {
      assert.notEqual(value, 77_000);
      assert.notEqual(value, '77000');
    }
  }
  const wire = JSON.stringify(withoutTranscriptBodies(sink.payloads));
  for (const forbidden of ['SECRET_CANVAS_HTML', 'SecretCanvasTitle', 'priv-c1', 'answerTimeoutMs']) {
    assert.equal(wire.includes(forbidden), false, `leaked ${forbidden}`);
  }
});

test('escalation e2e emits hook join, bounded voice.escalation.orch and voice.escalation spans, escalation.completed, and paired receipt/update reply.spoken', async t => {
  let clock = 1_700_000_000_000;
  const sink = await mockTelemetry(t);
  const f = await fixture(t, {
    telemetry: sink.telemetry,
    now: () => clock,
    env: { VOICE_ORCH_TERMINAL: 'secretary', VOICE_BLOCKED_TERMINAL: 'orch' },
  });
  assert.equal((await f.create()).status, 201);
  const req = await f.delegate();
  const entry = readInbox(f.stateDir).get(req.requestId)!;
  const rootCtx = parseTraceparent(entry.traceparent)!;
  assert.equal((await fetch(`${f.url}/internal/hook/ack`, {
    method: 'POST', headers: { Authorization: `Bearer ${hookToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...orchIdentity, id: req.requestId, hookEvent: 'UserPromptSubmit' }),
  })).status, 200);

  clock += 1500;
  const gateInput = {
    session_id: orchIdentity.sessionId,
    hook_event_name: 'PreToolUse',
    tool_name: 'SendMessage',
    tool_use_id: 'tu-e2e-esc',
    tool_input: { to: 'orch', message: `[voice-escalation:${req.requestId}] Run integration suite.` },
  };
  const gateOut = await gateSecretarySendMessage({
    input: gateInput,
    env: { VOICE_STATE_DIR: f.stateDir },
    now: () => clock,
    telemetry: sink.telemetry,
  });
  assert.equal(gateOut.hookSpecificOutput.permissionDecision, 'allow');
  assert.equal(await recordSecretarySendMessage({
    input: { ...gateInput, hook_event_name: 'PostToolUse' },
    env: { VOICE_STATE_DIR: f.stateDir },
    now: () => clock,
    telemetry: sink.telemetry,
  }), true);
  const escalatedAtMs = clock;

  clock += 500;
  assert.equal((await f.hook({ id: req.requestId, message: 'Sent to orch.', escalationIntended: true })).status, 200);
  const client = f.upstream.clients[0];
  await until(f.bus, () => client.received.some(ev => ev.event_id === `ans_${req.requestId}`));
  client.send({ type: 'session.output_transcript.delta', event_id: 'out-rcpt-e2e', start_ms: 2100, end_ms: 2300, delta: 'Sent to orch.' });
  await until(f.bus, () => readInbox(f.stateDir).get(req.requestId)!.replyState === 'spoken');

  clock += 10_000;
  const handbackAtMs = clock;
  assert.equal(recordHandback({
    input: {
      session_id: orchIdentity.sessionId,
      hook_event_name: 'PostToolUse',
      tool_name: 'SendMessage',
      tool_input: { to: 'secretary', message: `[voice-escalation-result:${req.requestId}] All tests passed.` },
    },
    env: { VOICE_STATE_DIR: f.stateDir },
    now: () => clock,
  }), true);
  clock += 2000;
  assert.equal((await f.hook({ id: req.requestId, message: 'All integration tests passed.', update: true })).status, 200);
  await until(f.bus, () => client.received.some(ev => typeof ev.event_id === 'string' && ev.event_id.startsWith('ans_update_')));
  clock += 1000;
  client.send({ type: 'session.output_transcript.delta', event_id: 'out-upd-e2e', start_ms: 15_000, end_ms: 15_500, delta: 'All integration tests passed.' });
  await until(f.bus, () => readInbox(f.stateDir).get(req.requestId)!.updates?.[0]?.replyState === 'spoken');
  await sink.flush();

  const orchSpan = sink.spans.find(s => s.name === 'voice.escalation.orch')!;
  assert.ok(orchSpan);
  assert.equal(orchSpan.traceId, rootCtx.traceId);
  assert.equal(orchSpan.parentSpanId, rootCtx.spanId);
  assert.equal(BigInt(orchSpan.startTimeUnixNano), BigInt(escalatedAtMs) * 1_000_000n);
  assert.equal(BigInt(orchSpan.endTimeUnixNano), BigInt(handbackAtMs) * 1_000_000n);
  assert.equal(spanAttributes(orchSpan).orch_work_ms, 10_500);

  const escSpan = sink.spans.find(s => s.name === 'voice.escalation')!;
  const updSpan = sink.spans.find(s => s.name === 'voice.reply.update')!;
  assert.ok(escSpan && updSpan);
  assert.equal(escSpan.traceId, rootCtx.traceId);
  assert.equal(BigInt(escSpan.startTimeUnixNano), BigInt(entry.createdAtMs) * 1_000_000n);
  assert.equal(updSpan.parentSpanId, escSpan.spanId);

  const decoded = sink.logs.map(spanAttributes);
  const policyLog = decoded.find(a => a['event.name'] === 'secretary.message_policy')!;
  assert.equal(policyLog['voice.request_id'], req.requestId);
  assert.equal(policyLog.escalation_dispatch_ms, 1500);
  const recordedLog = decoded.find(a => a['event.name'] === 'secretary.message_recorded')!;
  assert.equal(recordedLog['voice.request_id'], req.requestId);
  assert.equal(recordedLog.escalation_dispatch_ms, 1500);

  const completed = decoded.find(a => a['event.name'] === 'escalation.completed')!;
  assert.ok(completed);
  assert.equal(completed['voice.request_id'], req.requestId);
  assert.equal(completed.escalation_dispatch_ms, 1500);
  assert.equal(completed.orch_work_ms, 10_500);
  assert.equal(completed.secretary_return_ms, 2000);
  assert.equal(completed.escalation_e2e_ms, 15_000);
  assert.equal(completed.error_class, undefined);

  const spokenReplies = decoded.filter(a => a['event.name'] === 'reply.spoken' && a['voice.request_id'] === req.requestId);
  assert.deepEqual(spokenReplies.map(a => a['voice.reply_kind']), ['receipt', 'update']);

  const replyMetrics = sink.metrics.filter(m => ['reply_outbox_enqueued', 'reply_outbox_requeued', 'reply_outbox_dropped'].includes(m.name));
  assert.ok(replyMetrics.length > 0);
  for (const metric of replyMetrics) {
    for (const dp of metric.sum?.dataPoints ?? []) {
      const keys = (dp.attributes ?? []).map(a => a.key);
      for (const highCard of ['output_bytes', 'input_bytes', 'reply.attempt', 'queue.depth', 'voice.request_id', 'correlation_id', 'voice.session_id']) {
        assert.equal(keys.includes(highCard), false, `${metric.name} leaked high-cardinality label ${highCard}`);
      }
      assert.ok(keys.includes('voice.reply_kind'), `${metric.name} should keep bounded voice.reply_kind`);
    }
  }
});

test('real createTelemetry OTLP export keeps reply_outbox_{enqueued,requeued,dropped} metrics strictly low-cardinality', async t => {
  const sink = await mockTelemetry(t);
  let clock = 1000;
  let timerSeq = 0;
  const bridge = new VoiceBridge({
    sessionId: 'sess-card',
    sendSideband: () => {},
    sendToOrchestrator: async () => ({ status: 'sent' }),
    now: () => clock,
    setTimer: () => ++timerSeq,
    clearTimer: () => {},
    telemetry: sink.telemetry,
  });
  bridge.onSidebandEvent({ type: 'session.started' });
  bridge.onAudioActivity({ role: 'user', active: true });
  bridge.enqueueReply({ id: 'v-c1', spokenText: 'Short answer.', replyKind: 'answer' });
  bridge.enqueueReply({ id: 'v-c2', spokenText: 'A much longer update with completely different byte length.', replyKind: 'update' });
  bridge.dropOutboxReplyById('v-c1', 'withdrawn');
  bridge.onAudioActivity({ role: 'user', active: false });
  clock += 2000;
  bridge.drainNext(clock);
  bridge.onAudioActivity({ role: 'user', active: true });
  bridge.dropOutboxReplyById('v-c2', 'withdrawn');
  bridge.onSidebandEvent({ type: 'session.closed' });
  await sink.flush();

  const byName = new Map(sink.metrics.map(m => [m.name, m]));
  for (const name of ['reply_outbox_enqueued', 'reply_outbox_requeued', 'reply_outbox_dropped']) {
    const metric = byName.get(name);
    assert.ok(metric, `expected OTLP metric ${name}`);
    const points = metric.sum?.dataPoints ?? [];
    assert.ok(points.length > 0);
    for (const dp of points) {
      const keys = (dp.attributes ?? []).map(a => a.key);
      for (const bad of ['output_bytes', 'input_bytes', 'reply.attempt', 'queue.depth', 'voice.request_id', 'correlation_id', 'voice.session_id']) {
        assert.equal(keys.includes(bad), false, `${name} must not export high-cardinality label ${bad}`);
      }
      assert.ok(keys.includes('voice.reply_kind'), `${name} should retain bounded voice.reply_kind`);
    }
  }
});

test('POST /api/client-event enforces auth, closed 33-enum validation, 60/min rate limit, and low-cardinality OTLP export', async t => {
  let clock = 1_700_000_000_000;
  const sink = await mockTelemetry(t);
  const f = await fixture(t, { telemetry: sink.telemetry, now: () => clock });
  const postEvent = (body: Record<string, unknown>, headers: Record<string, string> = {}) => fetch(`${f.url}/api/client-event`, {
    method: 'POST',
    headers: { Origin: f.url, 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });

  assert.equal((await fetch(`${f.url}/api/client-event`, { headers: { Origin: f.url } })).status, 405);
  assert.equal((await postEvent({ errorClass: 'audio_service_gone', source: 'desktop_main' }, { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await postEvent({ errorClass: 'not_allowed', source: 'desktop_main' })).status, 400);
  assert.equal((await postEvent({ errorClass: 'audio_service_gone', source: 'desktop_main', extra: 'no' })).status, 400);

  const ok = await postEvent({ errorClass: 'audio_device_not_readable', source: 'desktop_renderer', sessionId: 'live_airpods_1' });
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { ok: true });

  for (let i = 0; i < 59; i++) {
    const res = await postEvent({ errorClass: 'audio_track_muted', source: 'browser' });
    assert.equal(res.status, 200);
  }
  const limited = await postEvent({ errorClass: 'audio_track_muted', source: 'browser' });
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get('retry-after')) >= 1);
  clock += 60_001;
  assert.equal((await postEvent({ errorClass: 'audio_service_gone', source: 'desktop_main' })).status, 200);

  await sink.flush();
  const logs = sink.logs.map(spanAttributes);
  const rendererLog = logs.find(a => a['event.name'] === 'client.error' && a.error_class === 'audio_device_not_readable');
  assert.ok(rendererLog);
  assert.equal(rendererLog['client.source'], 'desktop_renderer');
  assert.equal(rendererLog['voice.session_id'], 'live_airpods_1');
  assert.equal(rendererLog.correlation_id, 'live_airpods_1');
  assert.ok(f.logs.some(entry => entry.event === 'client.error' && entry.errorClass === 'audio_device_not_readable' && entry.source === 'desktop_renderer'));

  const byName = new Map(sink.metrics.map(m => [m.name, m]));
  const clientErrMetric = byName.get('client.error');
  assert.ok(clientErrMetric, 'expected client.error counter');
  for (const dp of clientErrMetric.sum?.dataPoints ?? []) {
    const keys = (dp.attributes ?? []).map(a => a.key);
    assert.ok(keys.includes('error_class'));
    assert.ok(keys.includes('client.source'));
    assert.equal(keys.includes('voice.session_id'), false, 'client.error counter must not leak voice.session_id');
    assert.equal(keys.includes('correlation_id'), false, 'client.error counter must not leak correlation_id');
  }
  const droppedMetric = byName.get('client.event_dropped');
  assert.ok(droppedMetric, 'expected client.event_dropped counter on 429');
  assert.ok((droppedMetric.sum?.dataPoints ?? []).some(dp =>
    (dp.attributes ?? []).some(a => a.key === 'error_class' && a.value?.stringValue === 'rate_limited')));
});

test('client server owns alert polling, routes notices directly, reads the live switch and closes on shutdown', async t => {
  let pollerOptions!: AlertPollerOptions, starts = 0, closes = 0;
  const f = await fixture(t, { alertPollerFactory: options => {
    pollerOptions = options;
    return { start: () => { starts++; }, close: async () => { closes++; } };
  } });
  assert.equal(starts, 1); assert.equal(pollerOptions.stateDir, f.stateDir);
  assert.equal(pollerOptions.enabled!(), true);
  const notice = { key: 'alert-fixture', text: 'A synthetic alert fired.', priority: 'normal' as const };
  assert.equal(pollerOptions.routeNotice(notice).status, 409);
  await f.create();
  assert.equal(pollerOptions.routeNotice(notice).status, 200);
  await until(f.bus, () => f.upstream.clients[0].received.some(event => event.content === notice.text));
  assert.equal(f.fetchCalls.length, 1);
  const response = await fetch(`${f.url}/api/settings`, { method: 'POST', headers: { Origin: f.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({ alertNoticesEnabled: false }) });
  assert.equal(response.status, 200); assert.equal(pollerOptions.enabled!(), false);
  await f.server.shutdown(); assert.equal(closes, 1);
});

test('responses-mode server does not create an alert poller', async t => {
  const f = await fixture(t, { env: { VOICE_MODE: 'responses' }, alertPollerFactory: () => assert.fail('responses mode started alert polling') });
  assert.equal((await fetch(`${f.url}/api/health`)).status, 200);
});

test('alert orch delivery uses the configured terminal and hc safety failures remain retryable', async t => {
  let pollerOptions!: AlertPollerOptions, state = 'working', sendFails = false;
  const commands: { bin: string; args: readonly string[] }[] = [];
  const f = await fixture(t, { env: { VOICE_ORCH_TERMINAL: 'secretary', VOICE_BLOCKED_TERMINAL: 'controller', VOICE_HC_BIN: 'fake-hc' },
    hcExecFileImpl: (bin, args, _options, callback) => {
      commands.push({ bin, args });
      if (args[0] === 'get') callback(null, JSON.stringify({ state: 'live', status: { app: 'claude-code', state } }), '');
      else if (sendFails) callback(new Error('hc failure'), '', '');
      else callback(null, JSON.stringify({ turn: 1 }), '');
    },
    alertPollerFactory: options => { pollerOptions = options; return { start() {}, async close() {} }; },
  });
  const notice = { key: 'alert-test', text: 'Console alert voice_telemetry_export_gap fired. Check local OpenObserve Alert History.' } as Parameters<NonNullable<AlertPollerOptions['routeOrch']>>[0];
  const options = { signal: new AbortController().signal };
  for (const blocked of ['working', 'blocked']) {
    state = blocked; assert.equal((await pollerOptions.routeOrch!(notice, options)).status, 503);
  }
  assert.equal(commands.filter(command => command.args[0] === 'send').length, 0);
  state = 'idle'; sendFails = true;
  assert.equal((await pollerOptions.routeOrch!(notice, options)).status, 503);
  sendFails = false; assert.equal((await pollerOptions.routeOrch!(notice, options)).status, 200);
  assert.ok(commands.every(command => command.bin === 'fake-hc' && command.args[1] === 'controller'));
  assert.deepEqual(commands.at(-1)!.args, ['send', 'controller', '--if', 'idle', '--json', `[voice-alert] ${notice.text}`]);
  assert.equal(f.fetchCalls.length, 0);
});
