import type { AddressInfo } from 'node:net';
import type { TestContext } from 'node:test';
import type { ServerLogEntry } from '../src/server.ts';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import vm from 'node:vm';
import { loadConfig } from '../src/config.ts';
import { createAppServer } from '../src/server.ts';

interface MockElement {
  textContent: string;
  children: MockElement[];
  listeners: Record<string, () => void>;
  value: string;
  paused: boolean;
  parentNode: MockElement | null;
  className?: string;
  disabled?: boolean;
  hidden?: boolean;
  checked?: boolean;
  srcObject?: unknown;
  append(...children: MockElement[]): void;
  insertBefore(node: MockElement, ref: MockElement | null): void;
  remove(): void;
  replaceChildren(...children: MockElement[]): void;
  addEventListener(type: string, listener: () => void): void;
  readonly childElementCount: number;
  play(): Promise<void>;
  pause(): void;
}

interface DesktopBridgeStub {
  onCommand(callback: (name: string, payload?: unknown) => Promise<{ closed: boolean }> | void): void;
  onAppearance?(callback: (appearance: { translucency: number }) => void): void;
  reportState(value: { phase?: string; muted?: boolean; pttActive?: boolean; userAction?: string }): void;
  reportClientEvent?(errorClass: string, sessionId: string): void;
  getCapabilities(): Promise<{ pushToTalk?: boolean; warning?: string }>;
  getAppearance?(): Promise<{ translucency: number }>;
  getMicrophone?(): Promise<{ deviceId: string }>;
}

const apiKey = 'obviously-fake-test-key-not-a-credential';
const offer = 'v=0\r\ns=fake-offer\r\n';
const answer = 'v=0\r\ns=fake-answer\r\n';

async function fixture(t: TestContext, fetchImpl?: typeof fetch, env: NodeJS.ProcessEnv = {}) {
  const logs: (ServerLogEntry & { upstreamStatus?: number; upstreamCode?: string; type?: string; requestId?: string })[] = [];
  const calls: Parameters<typeof fetch>[] = [];
  const settingsDir = mkdtempSync(path.join(os.tmpdir(), 'voice-m4a-settings-'));
  t.after(() => rmSync(settingsDir, { recursive: true, force: true }));
  const config = loadConfig({ VOICE_SETTINGS_PATH: path.join(settingsDir, 'settings.json'), ...env, PORT: '0' });
  const server = createAppServer({ readManagedTerminalsImpl: async () => [], config, apiKey, log: entry => logs.push(entry),
    fetchImpl: async (...args) => {
      calls.push(args);
      return fetchImpl ? fetchImpl(...args) : new Response(JSON.stringify({ session: { id: 'live_fake' },
        transport: { type: 'webrtc', sdp: answer }, private_field: apiKey }), { status: 201 });
    } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (body: string, options: { headers?: Record<string, string> } = {}) => fetch(`${url}/api/session`, { method: 'POST', body,
    headers: { Origin: url, 'Content-Type': 'application/json', ...options.headers } });
  return { url, post, logs, calls };
}

test('GET / serves uncached HTML with a WebRTC-compatible CSP', async t => {
  const { url } = await fixture(t);
  const response = await fetch(url);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type')!, /text\/html; charset=utf-8/);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.ok(response.headers.get('content-security-policy')!.includes("connect-src 'self'"));
  assert.ok(response.headers.get('content-security-policy')!.includes("media-src 'self' blob:"));
  assert.match(await response.text(), /<!doctype html>/i);
});

test('health and session routes return only public fields; logs omit all sensitive input', async t => {
  const { url, post, logs, calls } = await fixture(t);
  const health = await fetch(`${url}/api/health`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true, mode: 'responses', voice: 'meridian', liveUsdPerMinute: 0.05, maxSessionMs: 10_800_000, typedBox: false });
  const session = await post(JSON.stringify({ sdp: offer }));
  assert.equal(session.status, 201);
  assert.equal(session.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await session.json(), { session: { id: 'live_fake' }, transport: { type: 'webrtc', sdp: answer } });
  assert.equal(calls.length, 1);
  assert.equal(logs.length, 2);
  for (const log of logs) assert.deepEqual(Object.keys(log).sort(), ['event', 'ms', 'sessionId', 'status', 'ts']);
  const serialized = JSON.stringify(logs);
  for (const forbidden of [apiKey, offer, answer, 'Authorization', 'sdp']) assert.ok(!serialized.includes(forbidden));
});

test('malformed JSON, invalid body shapes and missing SDP return 400 without upstream calls', async t => {
  const { post, calls } = await fixture(t);
  for (const body of ['{', '{}', 'null', '[]', '"string"', '{"sdp":"not-sdp"}']) {
    assert.equal((await post(body)).status, 400);
  }
  assert.equal(calls.length, 0);
});

test('body limit handles both declared and chunked requests', async t => {
  const { url, post, calls } = await fixture(t);
  assert.equal((await post('a'.repeat(64 * 1024 + 1))).status, 413);
  const status = await new Promise((resolve, reject) => {
    const req = http.request(`${url}/api/session`, { method: 'POST', headers: { Origin: url } }, res => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.write('a'.repeat(32 * 1024));
    req.end('b'.repeat(32 * 1024 + 1));
  });
  assert.equal(status, 413);
  assert.equal(calls.length, 0);
});

test('authorization happens before routing or upstream calls', async t => {
  const { url, post, calls } = await fixture(t);
  assert.equal((await post(JSON.stringify({ sdp: offer }), { headers: { Origin: 'https://evil.example' } })).status, 403);
  const forgedHostStatus = await new Promise((resolve, reject) => {
    http.get(`${url}/api/health`, { headers: { Host: 'evil.example' } }, res => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    }).on('error', reject);
  });
  assert.equal(forgedHostStatus, 403);
  assert.equal((await fetch(`${url}/missing`, { headers: { 'Tailscale-User-Login': 'user@example.com' } })).status, 403);
  assert.equal(calls.length, 0);
});

test('unknown routes return 404 and known routes reject wrong methods with Allow', async t => {
  const { url } = await fixture(t);
  assert.equal((await fetch(`${url}/missing`)).status, 404);
  const response = await fetch(`${url}/api/session`);
  assert.equal(response.status, 405);
  assert.equal(response.headers.get('allow'), 'POST');
  assert.equal((await fetch(`${url}/api/health`, { method: 'POST', headers: { Origin: url } })).status, 405);
});

test('upstream failures return sanitized errors and logs', async t => {
  const { post, logs } = await fixture(t, async () => { throw new Error(apiKey); });
  const response = await post(JSON.stringify({ sdp: offer }));
  assert.equal(response.status, 502);
  const body = await response.text();
  assert.ok(!body.includes(apiKey));
  assert.ok(!JSON.stringify(logs).includes(apiKey));
});

test('CLI rejects an insecure fake key before starting a listener', t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'console-voice-cli-fixture-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const keyPath = path.join(dir, 'fake-key');
  writeFileSync(keyPath, apiKey, { mode: 0o644 });
  const result = spawnSync(process.execPath, ['src/server.ts'], { cwd: new URL('..', import.meta.url),
    env: { ...process.env, OPENAI_KEY_FILE: keyPath, HOST: '127.0.0.1', PORT: '0' }, encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /mode 0644/);
  assert.ok(!`${result.stderr}${result.stdout}`.includes(apiKey));
  assert.ok(!result.stdout.includes('server.listening'));
});

const clientHtml = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const clientScript = clientHtml.match(/<script>([\s\S]*?)<\/script>/)![1];

function browserFixture(desktop?: DesktopBridgeStub) {
  class Element implements MockElement {
    textContent = ''; children: MockElement[] = []; listeners: Record<string, () => void> = {}; value = ''; paused = true;
    parentNode: MockElement | null = null;
    set innerHTML(_value: string) { throw new Error('HTML interpolation is forbidden'); }
    append(...children: MockElement[]) {
      for (const child of children) {
        child.remove(); child.parentNode = this; this.children.push(child);
      }
    }
    insertBefore(node: MockElement, ref: MockElement | null) {
      node.remove(); node.parentNode = this;
      const index = ref ? this.children.indexOf(ref) : -1;
      if (index < 0) this.children.push(node);
      else this.children.splice(index, 0, node);
    }
    remove() {
      const index = this.parentNode?.children.indexOf(this) ?? -1;
      if (index >= 0) this.parentNode!.children.splice(index, 1);
      this.parentNode = null;
    }
    replaceChildren(...children: MockElement[]) {
      for (const child of [...this.children]) child.remove();
      this.append(...children);
    }
    addEventListener(type: string, listener: () => void) { this.listeners[type] = listener; }
    get childElementCount() { return this.children.length; }
    play() { this.paused = false; return Promise.resolve(); }
    pause() { this.paused = true; }
  }
  const elements = new Map<string, MockElement>();
  const get = (id: string) => { if (!elements.has(id)) elements.set(id, new Element()); return elements.get(id)!; };
  const timers = new Map<number, { fn: () => void; ms: number }>(); let nextTimer = 0;
  const warnings: unknown[][] = [];
  const listeners: Record<string, () => void> = {};
  const classes = new Set<string>();
  const styles = new Map<string, string>();
  const documentElement = {
    dataset: {},
    classList: { add: (name: string) => classes.add(name), contains: (name: string) => classes.has(name) },
    style: { setProperty: (name: string, value: string) => styles.set(name, value), getPropertyValue: (name: string) => styles.get(name) || '' },
  };
  let timerGlobal: unknown;
  const checkTimerReceiver = (receiver: unknown) => {
    if (receiver !== undefined && receiver !== timerGlobal) throw new TypeError('Illegal invocation');
  };
  const context = vm.createContext({
    document: { documentElement, getElementById: get, createElement: () => new Element() },
    window: { consoleVoiceDesktop: desktop, addEventListener: (type: string, listener: () => void) => { listeners[type] = listener; } },
    console: { warn: (...args: unknown[]) => warnings.push(args) },
    navigator: {}, fetch: () => new Promise(() => {}), AbortSignal, AbortController,
    performance: { now: () => 0 },
    setTimeout(this: unknown, fn: () => void, ms: number) { checkTimerReceiver(this); timers.set(++nextTimer, { fn, ms }); return nextTimer; },
    clearTimeout(this: unknown, id: number) { checkTimerReceiver(this); timers.delete(id); }, setInterval: () => 0, clearInterval: () => {},
  });
  timerGlobal = vm.runInContext('globalThis', context);
  vm.runInContext(clientScript, context);
  return { context, get, timers, warnings, listeners, classes, styles, run: (script: string) => vm.runInContext(script, context) };
}

function fakeActiveCall(browser: ReturnType<typeof browserFixture>) {
  browser.run(`
    var operations = [];
    healthReady = true;
    var active = { nodes: [], closedWaiters: new Set(), startedWaiters: new Set(), started: true, sessionId: 'live_active_fake',
      captions: { input: new Map(), output: new Map() },
      mic: { getTracks: () => [{ stop: () => operations.push('mic.stop') }] },
      pc: { close: () => operations.push('pc.close') },
      dc: { readyState: 'open', close: () => operations.push('dc.close'),
        send: value => operations.push(JSON.parse(value).type) } };
    call = active; setPhase('connected', 'Connected');
  `);
}

test('graceful disconnect registers its waiter before sending and keeps mic until session.closed', async () => {
  const browser = browserFixture(); fakeActiveCall(browser);
  const closing = browser.run('disconnect()');
  assert.equal(browser.run('phase'), 'closing');
  assert.deepEqual(JSON.parse(browser.run('JSON.stringify(operations)')), ['session.close']);
  assert.equal(browser.timers.size, 1);
  browser.run('onEvent(active, { type: "session.closed", usage: { seconds: 25 }, reason: "close_requested" })');
  await closing;
  assert.deepEqual(JSON.parse(browser.run('JSON.stringify(operations)')), ['session.close', 'mic.stop', 'dc.close', 'pc.close']);
  assert.equal(browser.run('call'), null);
  assert.equal(browser.get('usage').textContent, '25');
  assert.match(browser.get('status').textContent, /session.closed confirmed/);
  assert.equal(browser.timers.size, 0);
});

test('immediate close acknowledgement and close timeout both release local resources', async () => {
  const browser = browserFixture(); fakeActiveCall(browser);
  browser.run('active.dc.send = () => onEvent(active, { type: "session.closed", usage: { seconds: 1 }, reason: "close_requested" })');
  await browser.run('disconnect()');
  assert.equal(browser.run('call'), null);
  assert.equal(browser.timers.size, 0);
  fakeActiveCall(browser);
  const closing = browser.run('disconnect()');
  const [timer] = browser.timers.values();
  assert.equal(timer.ms, 10000);
  timer.fn(); await closing;
  assert.match(browser.get('notice').textContent, /billing termination is unconfirmed/);
  assert.ok(browser.run('operations.includes("mic.stop")'));
  assert.equal(browser.run('call'), null);
});

test('pagehide sends session.close and stops the mic without closing the data channel or peer', () => {
  const browser = browserFixture(); fakeActiveCall(browser);
  browser.listeners.pagehide();
  assert.deepEqual(JSON.parse(browser.run('JSON.stringify(operations)')), ['session.close', 'mic.stop']);
  assert.equal(browser.run('active.cancelled'), true);
});

test('consecutive transcript deltas append verbatim into one bubble per speaker turn', () => {
  const browser = browserFixture(); fakeActiveCall(browser);
  browser.run(`
    onEvent(active, { type: 'session.input_transcript.delta', start_ms: 100, end_ms: 150, delta: 'Hello ' });
    onEvent(active, { type: 'session.input_transcript.delta', start_ms: 200, end_ms: 250, delta: '<there>' });
    onEvent(active, { type: 'session.output_transcript.delta', start_ms: 300, delta: 'Hi' });
    onEvent(active, { type: 'session.output_transcript.delta', start_ms: 400, delta: ' Alex.' });
  `);
  assert.equal(browser.run('active.captions.input.get(100).textContent'), 'Hello <there>');
  assert.equal(browser.run('active.captions.output.get(300).textContent'), 'Hi Alex.');
  const rows = browser.get('conversation').children;
  assert.equal(rows.length, 2); assert.equal(rows[0].className, 'message input speaking');
  assert.equal(rows[1].className, 'message output speaking');
  assert.match(rows[0].children[1].textContent, /^You · /);
  assert.equal(rows[1].children[1].textContent, 'Assistant · speaking…');
});

function installWebRtcMocks(browser: ReturnType<typeof browserFixture>) {
  browser.run(`
    var flow = [];
    var autoStartSession = true;
    var posted;
    var stopped = [];
    var micTrack = { enabled: true, stop: () => stopped.push('mic') };
    var remoteTrack = { stop: () => stopped.push('remote') };
    var unlockTrack = { stop: () => stopped.push('unlock') };
    var micStream = { getTracks: () => [micTrack], getAudioTracks: () => [micTrack] };
    function audioNode() { return { gain: { value: 1 }, connect(node) { return node; }, disconnect() {},
      start() {}, stop() {}, getFloatTimeDomainData(samples) { samples.fill(0); } }; }
    window.AudioContext = class {
      constructor() { flow.push('context.created'); this.destination = audioNode(); }
      resume() { flow.push('context.resumed'); return Promise.resolve(); }
      close() { flow.push('context.closed'); return Promise.resolve(); }
      createGain() { return audioNode(); }
      createOscillator() { return audioNode(); }
      createAnalyser() { return audioNode(); }
      createMediaStreamSource() { return audioNode(); }
      createMediaStreamDestination() { return { ...audioNode(), stream: { getTracks: () => [unlockTrack] } }; }
    };
    navigator.mediaDevices = { getUserMedia: async options => { flow.push('mic.permission'); return micStream; } };
    var MediaStream = class { constructor(tracks) { this.tracks = tracks; } getTracks() { return this.tracks; } };
    var RTCPeerConnection = class {
      iceGatheringState = 'complete';
      addTrack() { flow.push('track.added'); }
      createDataChannel(name) {
        flow.push('channel:' + name);
        this.channel = { readyState: 'connecting', close() { flow.push('channel.closed'); },
          send(value) { flow.push(JSON.parse(value).type); } };
        return this.channel;
      }
      async createOffer() { flow.push('offer.created'); return { type: 'offer', sdp: 'v=0-fake-offer' }; }
      async setLocalDescription(offer) { this.localDescription = offer; flow.push('offer.set'); }
      async setRemoteDescription(answer) {
        flow.push('answer.set:' + answer.sdp);
        this.ontrack({ track: remoteTrack });
        this.channel.readyState = 'open'; this.channel.onopen();
        if (autoStartSession) this.channel.onmessage({ data: JSON.stringify({ type: 'session.started' }) });
      }
      close() { flow.push('peer.closed'); }
    };
    fetch = async (url, options) => {
      flow.push('broker:' + url); posted = options;
      return { ok: true, json: async () => ({ session: { id: 'live_browser_fake' }, transport: { sdp: 'v=0-fake-answer' } }) };
    };
    healthReady = true;
  `);
}

test('mocked WebRTC flow unlocks audio in the tap, sends SDP, opens events and supports mute', async () => {
  const browser = browserFixture(); installWebRtcMocks(browser);
  const connecting = browser.run('connect()');
  assert.deepEqual(JSON.parse(browser.run('JSON.stringify(flow)')), ['context.created', 'context.resumed', 'mic.permission']);
  await connecting;
  assert.equal(browser.run('phase'), 'connected');
  const flow = JSON.parse(browser.run('JSON.stringify(flow)'));
  assert.ok(flow.indexOf('channel:oai-events') < flow.indexOf('offer.created'));
  assert.ok(flow.indexOf('offer.set') < flow.indexOf('broker:/api/session'));
  assert.ok(flow.includes('answer.set:v=0-fake-answer'));
  assert.ok(!flow.includes('session.start'));
  assert.deepEqual(JSON.parse(browser.run('posted.body')), { sdp: 'v=0-fake-offer', inputMode: 'hands_free' });
  assert.equal(browser.run('posted.headers.Authorization'), undefined);
  assert.equal(browser.get('session').textContent, 'live_browser_fake');
  browser.get('mute').listeners.click();
  assert.equal(browser.run('micTrack.enabled'), false);
  assert.ok(browser.run('flow.includes("session.input_audio.mute")'));
  browser.get('mute').listeners.click();
  assert.equal(browser.run('micTrack.enabled'), true);
  assert.ok(browser.run('flow.includes("session.input_audio.unmute")'));
  browser.run('call.dc.send = () => onEvent(call, { type: "session.closed", reason: "close_requested", usage: { seconds: 25 } })');
  await browser.run('disconnect()');
  assert.ok(browser.run('stopped.includes("mic")'));
  assert.ok(browser.run('stopped.includes("remote")'));
  assert.ok(browser.run('flow.includes("context.closed")'));
  assert.equal(browser.get('remoteAudio').srcObject, null);
});

test('failed adoption stops the acquired microphone and resets Connect even if unwatch throws during cleanup', async () => {
  const browser = browserFixture(); installWebRtcMocks(browser);
  browser.run(`microphoneCapture.unwatch = () => { throw new Error('fixture watcher failure'); };`);
  await browser.run('connect()');
  assert.equal(browser.run('phase'), 'idle');
  assert.equal(browser.run('call'), null);
  assert.equal(browser.get('connect').disabled, false);
  assert.equal(browser.get('status').textContent, 'Connection failed');
  assert.equal(browser.run('flow.includes("broker:/api/session")'), false);
  assert.equal(browser.run('stopped.includes("mic")'), true);
  assert.equal(browser.run('stopped.includes("unlock")'), true);
  assert.equal(browser.run('flow.includes("context.closed")'), true);
  assert.equal(browser.warnings.length, 1);
  assert.equal(browser.warnings[0][0], 'Microphone watcher cleanup failed');
  assert.equal((browser.warnings[0][1] as Error).message, 'fixture watcher failure');
});

test('a cleanup exception cannot keep a failed Connect pending or escape its promise', async () => {
  const browser = browserFixture(); installWebRtcMocks(browser);
  browser.run(`
    navigator.mediaDevices.getUserMedia = async () => { throw new Error('fixture denied'); };
    var normalCleanup = cleanup;
    cleanup = current => { normalCleanup(current); throw new Error('fixture cleanup failure'); };
  `);
  await browser.run('connect()');
  assert.equal(browser.run('phase'), 'idle');
  assert.equal(browser.run('call'), null);
  assert.equal(browser.get('connect').disabled, false);
  assert.equal(browser.get('status').textContent, 'Connection failed');
  assert.equal(browser.warnings.length, 1);
  assert.equal(browser.warnings[0][0], 'Connection cleanup failed');
  assert.equal((browser.warnings[0][1] as Error).message, 'fixture cleanup failure');
});

test('closing the page while microphone permission is pending stops any late microphone stream', async () => {
  const browser = browserFixture(); installWebRtcMocks(browser);
  browser.run('var allowMic; navigator.mediaDevices.getUserMedia = () => new Promise(resolve => { allowMic = resolve; })');
  const connecting = browser.run('connect()');
  browser.listeners.pagehide();
  browser.run('allowMic(micStream)');
  await connecting;
  assert.ok(browser.run('stopped.includes("mic")'));
  assert.ok(!browser.run('flow.includes("broker:/api/session")'));
  assert.equal(browser.run('call.cancelled'), true);
});

test('upstream 401 diagnosis reaches logs and response without the echoed fake key', async t => {
  const { post, logs } = await fixture(t, async () => new Response(JSON.stringify({ error: {
    code: 'invalid_api_key', type: 'authentication_error', message: apiKey,
  } }), { status: 401, headers: { 'x-request-id': 'req_fake_401' } }));
  const response = await post(JSON.stringify({ sdp: offer }));
  assert.equal(response.status, 502);
  const body = await response.json() as { upstreamStatus: number; upstreamCode: string };
  assert.equal(body.upstreamStatus, 401);
  assert.equal(body.upstreamCode, 'invalid_api_key');
  assert.equal(logs[0].upstreamStatus, 401);
  assert.equal(logs[0].upstreamCode, 'invalid_api_key');
  assert.equal(logs[0].type, 'authentication_error');
  assert.equal(logs[0].requestId, 'req_fake_401');
  assert.ok(!JSON.stringify({ body, logs }).includes(apiKey));
});

test('data-channel errors display code and type without copying error.message', () => {
  const browser = browserFixture(); fakeActiveCall(browser);
  browser.run(`onEvent(active, { type: 'error', error: { code: 'responses_validation_failed', type: 'invalid_request_error', message: 'do-not-copy-this-message' } })`);
  const log = browser.get('notice').textContent;
  assert.match(log, /code=responses_validation_failed, type=invalid_request_error/);
  assert.ok(!log.includes('do-not-copy-this-message'));
});

test('broker rejection displays upstream status and code without copying error text', async () => {
  const browser = browserFixture(); installWebRtcMocks(browser);
  browser.run(`fetch = async () => ({ ok: false, status: 502, json: async () => ({ upstreamStatus: 401, upstreamCode: 'invalid_api_key', error: 'do-not-copy-this-message' }) })`);
  await browser.run('connect()');
  assert.match(browser.get('notice').textContent, /upstream HTTP 401; code=invalid_api_key/);
  assert.ok(!browser.get('notice').textContent.includes('do-not-copy-this-message'));
});

async function browserUntil(condition: () => boolean) {
  for (let i = 0; i < 30 && !condition(); i++) await Promise.resolve();
  assert.ok(condition(), 'Browser did not reach the expected asynchronous state');
}

test('an open channel stays connecting until session.started; Mute sends no commands early', async () => {
  const browser = browserFixture(); installWebRtcMocks(browser);
  browser.run('autoStartSession = false');
  const connecting = browser.run('connect()');
  await browserUntil(() => browser.run('call.startedWaiters.size === 1'));
  assert.equal(browser.run('call.dc.readyState'), 'open');
  assert.equal(browser.run('phase'), 'connecting');
  assert.equal(browser.get('mute').disabled, true);
  assert.equal(browser.get('disconnect').disabled, false);
  browser.get('mute').listeners.click();
  assert.equal(browser.run('sendEvent(call, "session.input_audio.mute")'), false);
  assert.equal(browser.run('flow.some(value => value.startsWith("session."))'), false);
  browser.run('call.dc.onmessage({ data: JSON.stringify({ type: "session.started" }) })');
  await connecting;
  assert.equal(browser.run('phase'), 'connected');
  assert.equal(browser.get('mute').disabled, false);
  assert.equal(browser.get('disconnect').disabled, false);
  browser.run('cleanup(call)');
  assert.equal(browser.timers.size, 0);
});

test('Disconnect before session.started waits before sending session.close', async () => {
  const browser = browserFixture(); installWebRtcMocks(browser);
  browser.run('autoStartSession = false');
  const connecting = browser.run('connect()');
  await browserUntil(() => browser.run('call.startedWaiters.size === 1'));
  const closing = browser.run('disconnect()');
  assert.equal(browser.run('phase'), 'closing');
  assert.equal(browser.run('flow.includes("session.close")'), false);
  browser.run('onEvent(call, { type: "session.started" })');
  await browserUntil(() => browser.run('flow.includes("session.close")'));
  assert.equal(browser.run('phase'), 'closing');
  browser.run('onEvent(call, { type: "session.closed", reason: "close_requested", usage: { seconds: 1 } })');
  await Promise.all([closing, connecting]);
  assert.equal(browser.run('call'), null);
  assert.equal(browser.timers.size, 0);
  assert.match(browser.get('status').textContent, /session.closed confirmed/);
});

test('session.closed before session.started ends cancellation without sending commands', async () => {
  const browser = browserFixture(); installWebRtcMocks(browser);
  browser.run('autoStartSession = false');
  const connecting = browser.run('connect()');
  await browserUntil(() => browser.run('call.startedWaiters.size === 1'));
  const closing = browser.run('disconnect()');
  browser.run('onEvent(call, { type: "session.closed", reason: "connection_lost", usage: { seconds: 0 } })');
  await Promise.all([closing, connecting]);
  assert.equal(browser.run('flow.some(value => value.startsWith("session."))'), false);
  assert.equal(browser.run('call'), null);
  assert.equal(browser.timers.size, 0);
});

test('session.started waits are bounded in both connect and disconnect', async () => {
  const browser = browserFixture(); installWebRtcMocks(browser);
  browser.run('autoStartSession = false');
  const connecting = browser.run('connect()');
  await browserUntil(() => browser.run('call.startedWaiters.size === 1'));
  const [startTimer] = browser.timers.values();
  assert.equal(startTimer.ms, 10000);
  startTimer.fn();
  await browserUntil(() => browser.run('phase === "closing"'));
  const [cancelTimer] = browser.timers.values();
  assert.equal(cancelTimer.ms, 10000);
  cancelTimer.fn();
  await connecting;
  assert.equal(browser.run('call'), null);
  assert.equal(browser.run('flow.includes("session.close")'), false);
  assert.ok(browser.run('stopped.includes("mic")'));
  assert.match(browser.get('notice').textContent, /billing termination is unconfirmed/);
  assert.equal(browser.timers.size, 0);
});

test('Disconnect cancels a microphone prompt immediately and stops the late stream', async () => {
  const browser = browserFixture(); installWebRtcMocks(browser);
  browser.run('var allowMic; navigator.mediaDevices.getUserMedia = () => new Promise(resolve => { allowMic = resolve; })');
  const connecting = browser.run('connect()');
  assert.equal(browser.get('disconnect').disabled, false);
  await browser.run('disconnect()');
  assert.equal(browser.run('call'), null);
  assert.match(browser.get('status').textContent, /Connection cancelled/);
  browser.run('allowMic(micStream)');
  await connecting;
  assert.ok(browser.run('stopped.includes("mic")'));
  assert.equal(browser.run('flow.includes("broker:/api/session")'), false);
  assert.equal(browser.run('flow.includes("session.close")'), false);
});

test('Disconnect aborts a pending session POST and reports unconfirmed upstream closure', async () => {
  const browser = browserFixture(); installWebRtcMocks(browser);
  browser.run(`fetch = (url, options) => { posted = options; return new Promise((resolve, reject) => {
    options.signal.addEventListener('abort', () => reject(new Error('cancelled')));
  }); }`);
  const connecting = browser.run('connect()');
  await browserUntil(() => browser.run('posted !== undefined'));
  await browser.run('disconnect()');
  await connecting;
  assert.equal(browser.run('posted.signal.aborted'), true);
  assert.equal(browser.run('call'), null);
  assert.ok(browser.run('stopped.includes("mic")'));
  assert.match(browser.get('notice').textContent, /upstream closure is unconfirmed/);
});

test('pagehide before session.started stops the microphone without sending an early command', () => {
  const browser = browserFixture(); fakeActiveCall(browser);
  browser.run('active.started = false; setPhase("connecting", "Connecting")');
  browser.listeners.pagehide();
  assert.deepEqual(JSON.parse(browser.run('JSON.stringify(operations)')), ['mic.stop']);
});

test('responses-mode rejects sideband close and preserves method and Origin checks', async t => {
  const { url } = await fixture(t);
  const endpoint = `${url}/api/session/live_fake/close`;
  assert.equal((await fetch(endpoint)).status, 405);
  assert.equal((await fetch(endpoint, { method: 'POST', headers: { Origin: url } })).status, 409);
  assert.equal((await fetch(endpoint, { method: 'POST', headers: { Origin: 'https://evil.example' } })).status, 403);
});

test('client-mode health enables Connect and displays the Orchestrator badge', async () => {
  const browser = browserFixture();
  browser.run(`fetch = async () => ({ ok: true, json: async () => ({ mode: 'client' }) })`);
  await browser.run('loadHealth()');
  assert.equal(browser.run('serverMode'), 'client'); assert.equal(browser.get('connect').disabled, false);
  assert.equal(browser.get('mode').textContent, 'M4b: Orchestrator');
});

test('client-mode pagehide uses sendBeacon for the encoded session close fallback', () => {
  const browser = browserFixture(); fakeActiveCall(browser);
  browser.run(`serverMode = 'client'; active.sessionId = 'live_fake/id'; var beacons = [];
    navigator.sendBeacon = url => { beacons.push(url); return true; };`);
  browser.listeners.pagehide();
  assert.deepEqual(JSON.parse(browser.run('JSON.stringify(beacons)')), ['/api/session/live_fake%2Fid/close']);
  assert.deepEqual(JSON.parse(browser.run('JSON.stringify(operations)')), ['session.close', 'mic.stop']);
});

test('client-mode disconnect falls back to HTTP close when the data channel cannot send', async () => {
  const browser = browserFixture(); fakeActiveCall(browser);
  browser.run(`serverMode = 'client'; active.dc.readyState = 'closed'; var backups = [];
    fetch = async (url, options) => { backups.push({ url, options }); return { ok: true }; };`);
  const closing = browser.run('disconnect()');
  assert.equal(browser.run('backups[0].url'), '/api/session/live_active_fake/close');
  assert.equal(browser.run('backups[0].options.keepalive'), true);
  const [timer] = browser.timers.values(); timer.fn(); await closing;
  assert.equal(browser.run('call'), null);
});

test('commentary and thinking acknowledgements update the delegation indicator', () => {
  const browser = browserFixture(); fakeActiveCall(browser);
  browser.run(`onEvent(active, { type: 'session.delegation.created' });`);
  assert.match(browser.get('delegation').textContent, /Checking/);
  browser.run(`onEvent(active, { type: 'session.commentary.appended' });`);
  assert.equal(browser.get('delegation').textContent, 'Reply ready');
  browser.run(`onEvent(active, { type: 'session.thinking.appended' });`);
  assert.equal(browser.get('delegation').textContent, 'Request updated');
});

for (const confirmed of [false, true]) test(`server-ended status cleans up the browser and enables reconnect (confirmed=${confirmed})`, async () => {
  const browser = browserFixture(); fakeActiveCall(browser);
  browser.run(`serverMode = 'client'; active.statusTimer = 123; var cleared = [];
    clearInterval = id => cleared.push(id);
    fetch = async () => ({ ok: true, json: async () => ({ state: 'ended', closed: ${confirmed}, usageSeconds: 12 }) });`);
  await browser.run('pollServerStatus(active)');
  assert.equal(browser.run('call'), null); assert.equal(browser.run('phase'), 'idle');
  assert.equal(browser.get('connect').disabled, false);
  assert.ok(browser.run('operations.includes("mic.stop") && operations.includes("pc.close")'));
  assert.ok(browser.run('cleared.includes(123)')); assert.equal(browser.get('usage').textContent, '12');
  assert.match(browser.get('status').textContent, confirmed ? /server closure confirmed/ : /closure unconfirmed/);
});

test('server status does not get overwritten by a concurrent disconnect waiter', async () => {
  const browser = browserFixture(); fakeActiveCall(browser);
  browser.run(`serverMode = 'client'; active.dc.readyState = 'closed';
    fetch = async () => ({ ok: true, json: async () => ({ state: 'ended', closed: true }) });`);
  const closing = browser.run('disconnect()');
  await browser.run('pollServerStatus(active)'); await closing;
  assert.match(browser.get('status').textContent, /server closure confirmed/);
  assert.equal(browser.get('connect').disabled, false);
});

test('server sideband loss displays closing state before final cleanup', async () => {
  const browser = browserFixture(); fakeActiveCall(browser);
  browser.run(`serverMode = 'client'; fetch = async () => ({ ok: true,
    json: async () => ({ state: 'closing', closed: false, reason: 'sideband_lost' }) });`);
  await browser.run('pollServerStatus(active)');
  assert.equal(browser.run('phase'), 'closing');
  assert.match(browser.get('status').textContent, /Disconnected/);
  assert.match(browser.get('notice').textContent, /server connection was lost/);
  assert.ok(browser.run('operations.includes("session.close")'));
  browser.run('cleanup(active)');
});


test('overlapping id-less captions stay whole in start-time order with untrusted text', () => {
  const browser = browserFixture(); fakeActiveCall(browser);
  browser.run(`
    onEvent(active, { type: 'session.input_transcript.delta', start_ms: 900, delta: 'Question one?' });
    onEvent(active, { type: 'session.output_transcript.delta', start_ms: 200, delta: 'Checking.' });
    onEvent(active, { type: 'session.input_transcript.delta', start_ms: 1200, delta: 'Question two?' });
    onEvent(active, { type: 'session.output_transcript.delta', start_ms: 200, delta: ' <img src=x onerror=alert(1)>' });
  `);
  const rows = browser.get('conversation').children;
  assert.deepEqual(rows.map(row => row.className), ['message output speaking', 'message input speaking']);
  assert.deepEqual(rows.map(row => row.children[0].textContent), ['Checking. <img src=x onerror=alert(1)>', 'Question one?Question two?']);
  assert.equal(rows[0].children[0].children.length, 0);
  assert.match(rows[0].children[1].textContent, /^Assistant · /); assert.match(rows[1].children[1].textContent, /^You · /);
  assert.equal(browser.get('conversationEmpty').hidden, true);
});

test('dashboard usage and cost use the server rate and usage seconds without a client price default', async () => {
  const browser = browserFixture(); fakeActiveCall(browser);
  browser.run(`updateUsage(90)`); assert.equal(browser.get('estimatedCost').textContent, '—');
  browser.run(`fetch = async () => ({ ok: true, json: async () => ({ mode: 'client', liveUsdPerMinute: 0.12, maxSessionMs: 1800000 }) })`);
  await browser.run('loadHealth()');
  assert.equal(browser.get('sessionTime').textContent, '01:30'); assert.equal(browser.get('sessionLimit').textContent, '30:00');
  assert.equal(browser.get('estimatedCost').textContent, '$0.18'); assert.equal(browser.get('rateLabel').textContent, 'at $0.12/active min');
  browser.run(`onEvent(active, { type: 'session.usage.updated', usage: { seconds: 125 } })`);
  assert.equal(browser.get('sessionTime').textContent, '02:05'); assert.equal(browser.get('estimatedCost').textContent, '$0.25');
});


test('an unfinished turn stays in place and completes with the time of its first delta', () => {
  const browser = browserFixture(); fakeActiveCall(browser);
  browser.run(`onEvent(active, { type: 'session.input_transcript.delta', start_ms: 10, delta: 'First ' }); var firstTurnTime = active.captionTurn.time;`);
  const first = browser.get('conversation').children[0];
  browser.run(`onEvent(active, { type: 'session.input_transcript.delta', start_ms: 500, delta: 'second.' });`);
  assert.equal(browser.get('conversation').children.length, 1); assert.equal(browser.get('conversation').children[0], first);
  assert.equal(first.children[0].textContent, 'First second.'); assert.equal(first.children[1].textContent, 'You · speaking…');
  browser.run(`onEvent(active, { type: 'session.input_transcript.done' });`);
  assert.equal(first.className, 'message input'); assert.equal(first.children[1].textContent, 'You · ' + browser.run('firstTurnTime'));
  browser.run(`onEvent(active, { type: 'session.input_transcript.delta', start_ms: 600, delta: 'A new turn.' });`);
  assert.equal(browser.get('conversation').children.length, 2);
});

for (const responseId of [null, 'reply-1']) test(`late commentary labels one growing assistant bubble (response=${responseId})`, () => {
  const browser = browserFixture(); fakeActiveCall(browser);
  browser.run(`serverMode = 'client';
    onEvent(active, { type: 'session.output_transcript.delta', response_id: ${JSON.stringify(responseId)}, start_ms: 0, delta: 'Heads' });
    var firstReplyRow = active.captionTurn.row;
    onEvent(active, { type: 'session.commentary.appended', response_id: ${JSON.stringify(responseId)} });
    onEvent(active, { type: 'session.output_transcript.delta', response_id: ${JSON.stringify(responseId)}, start_ms: 100, delta: ' up: your orchestrator is waiting.' });
    var replyTime = active.captionTurn.time;
  `);
  const rows = browser.get('conversation').children;
  assert.equal(rows.length, 1); assert.equal(rows[0], browser.run('firstReplyRow'));
  assert.equal(rows[0].children[0].textContent, 'Heads up: your orchestrator is waiting.');
  assert.equal(rows[0].children[1].textContent, 'Orch · speaking…');
  browser.run(`onEvent(active, { type: 'response.done', response: { id: ${JSON.stringify(responseId)} } });`);
  assert.equal(rows[0].className, 'message output');
  assert.equal(rows[0].children[1].textContent, 'Orch · ' + browser.run('replyTime'));
  browser.run(`onEvent(active, { type: 'session.output_transcript.delta', response_id: 'next-reply', start_ms: 300, delta: 'Next.' });`);
  assert.equal(rows[1].children[1].textContent, 'Orch · speaking…');
});

for (const idField of ['response_id', 'item_id']) test(`${idField} groups long pauses and late deltas while keeping different replies separate`, () => {
  const browser = browserFixture(); fakeActiveCall(browser);
  browser.run(`
    onEvent(active, { type: 'session.output_transcript.delta', ${idField}: 'first', start_ms: 100, end_ms: 200, delta: 'One ' });
    onEvent(active, { type: 'session.output_transcript.delta', ${idField}: 'first', start_ms: 6000, delta: 'reply.' });
    onEvent(active, { type: 'session.output_transcript.delta', ${idField}: 'second', start_ms: 6100, delta: 'Another reply.' });
    onEvent(active, { type: 'session.output_transcript.done', ${idField}: 'first' });
    onEvent(active, { type: 'session.output_transcript.delta', ${idField}: 'first', start_ms: 6050, delta: ' Late text.' });
  `);
  const rows = browser.get('conversation').children;
  assert.deepEqual(rows.map(row => row.children[0].textContent), ['One reply. Late text.', 'Another reply.']);
  assert.equal(rows[0].className, 'message output');
  assert.equal(rows[1].className, 'message output speaking');
});

for (const responseId of [null, 'answer']) test(`user speech mid-answer leaves both bubbles whole (response=${responseId})`, () => {
  const browser = browserFixture(); fakeActiveCall(browser);
  browser.run(`
    onEvent(active, { type: 'session.output_transcript.delta', response_id: ${JSON.stringify(responseId)}, start_ms: 100, end_ms: 200, delta: 'The answer ' });
    var assistantRow = active.captionTurn.row;
    onEvent(active, { type: 'session.input_transcript.delta', item_id: 'question', start_ms: 150, end_ms: 250, delta: 'Wait, ' });
    onEvent(active, { type: 'session.output_transcript.delta', response_id: ${JSON.stringify(responseId)}, start_ms: 300, delta: 'continues.' });
    onEvent(active, { type: 'session.input_transcript.delta', item_id: 'question', start_ms: 350, delta: 'why?' });
  `);
  const rows = browser.get('conversation').children;
  assert.equal(rows[0], browser.run('assistantRow'));
  assert.deepEqual(rows.map(row => row.children[0].textContent), ['The answer continues.', 'Wait, why?']);
  assert.deepEqual(rows.map(row => row.className), ['message output speaking', 'message input speaking']);
  browser.run(`onEvent(active, { type: 'session.input_transcript.done', item_id: 'question' });`);
  assert.equal(rows[0].className, 'message output speaking'); assert.equal(rows[1].className, 'message input');
  browser.run('cleanup(active)');
  assert.deepEqual(rows.map(row => row.className), ['message output', 'message input']);
});

test('late earlier timestamps reorder whole bubbles without replacing their nodes', () => {
  const browser = browserFixture(); fakeActiveCall(browser);
  browser.run(`
    onEvent(active, { type: 'session.output_transcript.delta', response_id: 'answer', start_ms: 1000, delta: 'Answer.' });
    var assistantRow = active.captionTurn.row;
    onEvent(active, { type: 'session.input_transcript.delta', item_id: 'question', start_ms: 1200, delta: 'Question' });
    var userRow = active.captionTurn.row;
    onEvent(active, { type: 'session.input_transcript.delta', item_id: 'question', start_ms: 800, delta: '?' });
  `);
  const rows = browser.get('conversation').children;
  assert.equal(rows.length, 2); assert.equal(rows[0], browser.run('userRow')); assert.equal(rows[1], browser.run('assistantRow'));
  assert.deepEqual(rows.map(row => row.children[0].textContent), ['Question?', 'Answer.']);
});

test('response identity takes priority across items and item aliases still find the bubble', () => {
  const browser = browserFixture(); fakeActiveCall(browser);
  browser.run(`
    onEvent(active, { type: 'session.output_transcript.delta', response_id: 'answer', item_id: 'part-1', delta: 'One ' });
    onEvent(active, { type: 'session.output_transcript.delta', response_id: 'answer', item_id: 'part-2', delta: 'complete ' });
    onEvent(active, { type: 'session.output_transcript.delta', item_id: 'part-2', delta: 'answer.' });
    onEvent(active, { type: 'response.done', response: { id: 'unrelated-backend-response' } });
  `);
  const rows = browser.get('conversation').children;
  assert.equal(rows.length, 1); assert.equal(rows[0].children[0].textContent, 'One complete answer.');
  assert.equal(rows[0].className, 'message output speaking');
});

test('commentary before speech labels its matching response without creating a boundary', () => {
  const browser = browserFixture(); fakeActiveCall(browser);
  browser.run(`serverMode = 'client';
    onEvent(active, { type: 'session.commentary.appended', response_id: 'reply' });
    onEvent(active, { type: 'session.output_transcript.delta', response_id: 'other', delta: 'Checking.' });
    var pendingAfterOther = active.nextCaptionViaOrchestrator;
    onEvent(active, { type: 'session.output_transcript.delta', response_id: 'reply', delta: 'Ready.' });
  `);
  const rows = browser.get('conversation').children;
  assert.equal(browser.run('pendingAfterOther.responseId'), 'reply');
  assert.equal(browser.run('active.nextCaptionViaOrchestrator'), null);
  assert.equal(rows[0].children[1].textContent, 'Orch · ' + browser.run('active.captionTurns[0].time'));
  assert.equal(rows[1].children[1].textContent, 'Orch · speaking…');
});

test('pure caption policy uses identities, speaker timelines, pauses and completion', () => {
  const browser = browserFixture();
  browser.run(`
    var inputTurn = { role: 'input', responseId: null, itemIds: [], endMs: 100, finished: false };
    var outputTurn = { role: 'output', responseId: 'reply', itemIds: ['item'], endMs: 200, finished: false };
    var turns = [inputTurn, outputTurn];
  `);
  assert.equal(
    browser.run("findCaptionTurn(turns, 'input', { event_id: 'unique-delta', start_ms: 5099 }) === inputTurn"),
    true,
    'gap of 4999 ms stays in the active input turn',
  );
  assert.equal(
    browser.run("findCaptionTurn(turns, 'input', { start_ms: 5100 })"),
    null,
    'gap of 5000 ms starts a new input turn',
  );
  assert.equal(
    browser.run("findCaptionTurn(turns, 'output', { response_id: 'reply', start_ms: 9000 }) === outputTurn"),
    true,
    'matching response_id continues the output turn across long pauses',
  );
  assert.equal(
    browser.run("findCaptionTurn(turns, 'output', { item_id: 'item' }) === outputTurn"),
    true,
    'matching item_id continues the output turn',
  );
  assert.equal(
    browser.run("findCaptionTurn(turns, 'output', { response_id: 'different', item_id: 'item' })"),
    null,
    'mismatched response_id takes precedence over matching item_id',
  );
  assert.equal(
    browser.run("findCaptionTurn(turns, 'input', { response_id: 'reply' })"),
    null,
    'input role does not match output turn response_id',
  );
  assert.equal(
    browser.run("findCaptionTurn(turns, 'output', { event_id: 'another-unique-delta' }) === outputTurn"),
    true,
    'id-less output delta without timestamps continues active output turn',
  );
  browser.run('inputTurn.finished = true');
  assert.equal(
    browser.run("findCaptionTurn(turns, 'input', { start_ms: 101 })"),
    null,
    'finished turn is never reopened by a subsequent id-less delta',
  );
});

test('a clear transcript pause starts a new turn without fragmenting continuous deltas', () => {
  const browser = browserFixture(); fakeActiveCall(browser);
  browser.run(`
    onEvent(active, { type: 'session.input_transcript.delta', start_ms: 0, end_ms: 100, delta: 'One ' });
    onEvent(active, { type: 'session.input_transcript.delta', start_ms: 300, end_ms: 400, delta: 'thought.' });
    onEvent(active, { type: 'session.input_transcript.delta', start_ms: 6000, end_ms: 6100, delta: 'Another thought.' });
  `);
  const rows = browser.get('conversation').children;
  assert.deepEqual(rows.map(row => row.children[0].textContent), ['One thought.', 'Another thought.']);
  assert.equal(rows[0].className, 'message input'); assert.equal(rows[1].className, 'message input speaking');
});


test('blocked banner uses only fixed kind text and clears when the session ends', async () => {
  const browser = browserFixture(); fakeActiveCall(browser);
  browser.run(`serverMode = 'client'; active.sessionId = 'live_test'; fetch = async () => ({ ok: true,
    json: async () => ({ state: 'active', orchestrator: { state: 'blocked', kind: 'question', contents: '<secret>' } }) });`);
  await browser.run('pollServerStatus(active)');
  assert.equal(browser.get('blockedBanner').hidden, false); assert.match(browser.get('blockedBanner').textContent, /a question/);
  assert.ok(!browser.get('blockedBanner').textContent.includes('<secret>'));
  browser.run(`renderBlockedBanner({ state: 'working' })`); assert.equal(browser.get('blockedBanner').hidden, true);
  browser.run(`renderBlockedBanner({ state: 'blocked' }); cleanup(active);`); assert.equal(browser.get('blockedBanner').hidden, true);
});

test('desktop starts muted and PTT commands immediately gate tracks and provider events', async () => {
  assert.equal(browserFixture().classes.has('desktop-shell'), false);
  let command!: (name: string, payload?: unknown) => Promise<{ closed: boolean }> | void;
  let onAppearance!: (appearance: { translucency: number }) => void;
  const states: { phase?: string; muted?: boolean; pttActive?: boolean; userAction?: string }[] = [];
  const browser = browserFixture({
    onCommand(callback) { command = callback; },
    onAppearance(callback) { onAppearance = callback; },
    reportState(value) { states.push(JSON.parse(JSON.stringify(value))); },
    getCapabilities: async () => ({ pushToTalk: true, warning: '' }),
    getAppearance: async () => ({ translucency: 0.7 }),
  });
  await Promise.resolve();
  assert.equal(browser.classes.has('desktop-shell'), true);
  assert.ok(Number(browser.styles.get('--panel-alpha')) > 0 && Number(browser.styles.get('--panel-alpha')) < 0.08);
  onAppearance({ translucency: 0 });
  assert.ok(Number(browser.styles.get('--backdrop-alpha')) > 0.8);
  onAppearance({ translucency: 1 });
  assert.equal(browser.styles.get('--backdrop-alpha'), '0');
  installWebRtcMocks(browser);
  await browser.run('connect()');
  assert.equal(states.at(-1)!.phase, 'connected');
  assert.equal(states.at(-1)!.muted, true);
  assert.equal(browser.run('call.mic.getAudioTracks()[0].enabled'), false);
  assert.ok(browser.run('flow.includes("session.input_audio.mute")'));
  command('set-mic', { muted: false, pttActive: true, latched: false });
  assert.equal(browser.run('call.mic.getAudioTracks()[0].enabled'), true);
  assert.equal(states.at(-1)!.pttActive, true);
  assert.ok(browser.run('flow.includes("session.input_audio.unmute")'));
  command('set-mic', { muted: true, pttActive: false, latched: false });
  assert.equal(browser.run('call.mic.getAudioTracks()[0].enabled'), false);
  command('set-mic', { muted: false, pttActive: false, latched: true });
  assert.match(browser.get('mute').textContent, /latched/);
  browser.get('mute').listeners.click();
  assert.equal(states.at(-1)!.userAction, 'toggle-mute');
  command('capabilities', { pushToTalk: false, warning: 'Fake monitoring denial' });
  assert.equal(browser.get('desktopNotice').textContent, 'Fake monitoring denial');
  browser.run('call.dc.send = () => onEvent(call, { type: "session.closed", reason: "close_requested" })');
  assert.equal((await command('disconnect'))!.closed, true);
  assert.equal(states.at(-1)!.phase, 'idle');
  assert.equal(states.at(-1)!.muted, true);
  command('set-mic', { muted: false, pttActive: true, latched: false });
  assert.equal(browser.run('call'), null);
});

test('desktop quit joins an in-progress disconnect and only confirms acknowledged closure', async () => {
  let command!: (name: string, payload?: unknown) => Promise<{ closed: boolean }> | void;
  const browser = browserFixture({ onCommand(callback) { command = callback; }, reportState() {}, getCapabilities: async () => ({}) });
  fakeActiveCall(browser);
  const first = browser.run('disconnect()');
  const second = command('disconnect');
  assert.deepEqual(JSON.parse(browser.run('JSON.stringify(operations)')), ['session.close']);
  browser.run('onEvent(active, { type: "session.closed", reason: "close_requested" })');
  assert.equal((await first).closed, true);
  assert.equal((await second)!.closed, true);
  assert.equal((await command('disconnect'))!.closed, true);

  fakeActiveCall(browser);
  const unconfirmed = command('disconnect');
  for (const timer of [...browser.timers.values()]) timer.fn();
  assert.equal((await unconfirmed)!.closed, false);
});

test('session input mode accepts only safe enums before creating an upstream session', async t => {
  const f = await fixture(t);
  for (const inputMode of ['other', true, null, {}]) assert.equal((await f.post(JSON.stringify({ sdp: offer, inputMode }))).status, 400);
  assert.equal(f.calls.length, 0);
  assert.equal((await f.post(JSON.stringify({ sdp: offer, inputMode: 'ptt' }))).status, 201);
});


for (const reason of ['session_limit', 'expired', 'server_shutdown']) test(`desktop disconnects on server close without reconnecting (${reason})`, async () => {
  const states: { phase?: string; muted?: boolean; pttActive?: boolean }[] = [];
  let command!: (name: string, payload?: unknown) => Promise<{ closed: boolean }> | void;
  const browser = browserFixture({ onCommand(callback) { command = callback; }, reportState(value) { states.push(value); },
    getCapabilities: async () => ({ pushToTalk: true, warning: '' }) });
  installWebRtcMocks(browser);
  browser.run("serverMode = 'client'");
  await browser.run('connect()');
  command('set-mic', { muted: false, pttActive: true, latched: false });
  browser.run(`var endedCall = call; fetch = async () => ({ ok: true,
    json: async () => ({ state: 'closing', closed: false, reason: '${reason}' }) });`);
  await browser.run('pollServerStatus(endedCall)');
  assert.match(browser.get('status').textContent, /Disconnected/);
  assert.equal(states.at(-1)!.phase, 'closing');
  assert.equal(states.at(-1)!.muted, true); assert.equal(states.at(-1)!.pttActive, false);
  assert.equal(browser.run('micTrack.enabled'), false);
  command('set-mic', { muted: false, pttActive: true, latched: false });
  assert.equal(browser.run('micTrack.enabled'), false);
  browser.run(`fetch = async () => ({ ok: true,
    json: async () => ({ state: 'ended', closed: true, reason: '${reason}' }) });`);
  await browser.run('pollServerStatus(endedCall)');
  assert.equal(states.at(-1)!.phase, 'idle'); assert.equal(states.at(-1)!.muted, true);
  assert.equal(browser.run('call'), null); assert.equal(browser.get('connect').disabled, false);
  browser.run("onEvent(endedCall, { type: 'session.started' })");
  assert.equal(browser.run('call'), null);
  assert.equal(browser.run("flow.filter(x => x === 'broker:/api/session').length"), 1);
});

test('upstream closure immediately reports desktop disconnected without a status poll', async () => {
  const states: { phase?: string; muted?: boolean }[] = [];
  const browser = browserFixture({ onCommand() {}, reportState(value) { states.push(value); },
    getCapabilities: async () => ({ pushToTalk: true, warning: '' }) });
  installWebRtcMocks(browser); await browser.run('connect()');
  browser.run("onEvent(call, { type: 'session.closed', reason: 'expired', usage: { seconds: 5 } })");
  assert.match(browser.get('status').textContent, /Disconnected/);
  assert.equal(states.at(-1)!.phase, 'idle'); assert.equal(states.at(-1)!.muted, true);
  assert.equal(browser.run('call'), null);
  assert.equal(browser.run("flow.filter(x => x === 'broker:/api/session').length"), 1);
});

test('desktop microphone preference reaches getUserMedia and a live selection replaces its sender without reconnecting', async () => {
  let command!: (name: string, payload?: unknown) => Promise<{ closed: boolean }> | void;
  const browser = browserFixture({ onCommand: fn => { command = fn; }, reportState() {},
    getCapabilities: async () => ({ pushToTalk: true, warning: '' }), getMicrophone: async () => ({ deviceId: 'usb' }) });
  installWebRtcMocks(browser);
  browser.run(`
    var micRequests = [], deviceListeners = {}, activeDefault = 'builtin';
    var usbTrack = { enabled:true, readyState:'live', stop(){this.readyState='ended';}, getSettings:()=>({deviceId:'usb',groupId:'group-usb'}) };
    micTrack.readyState = 'live'; micTrack.getSettings=()=>({deviceId:'builtin',groupId:'group-builtin'});
    micTrack.stop=()=>{micTrack.readyState='ended';stopped.push('mic');};
    navigator.mediaDevices = {
      addEventListener:(name,fn)=>{deviceListeners[name]=fn;}, removeEventListener:(name)=>{delete deviceListeners[name];},
      enumerateDevices:async()=>[{kind:'audioinput',deviceId:'default',groupId:'group-'+activeDefault,label:'Default input'},
        {kind:'audioinput',deviceId:'builtin',groupId:'group-builtin',label:'Built-in input'}, {kind:'audioinput',deviceId:'usb',groupId:'group-usb',label:'USB input'}],
      getUserMedia:async options=>{micRequests.push(options);const track=(options.audio.deviceId?.exact || activeDefault)==='usb'?usbTrack:micTrack;
        return {getTracks:()=>[track],getAudioTracks:()=>[track]};}
    };
    RTCPeerConnection.prototype.addTrack=function(track){this.sender={track,replaceTrack:async next=>{this.sender.track=next;flow.push('track.replaced');}};return this.sender;};
  `);
  await browser.run('connect()');
  assert.equal(browser.run('micRequests[0].audio.deviceId.exact'), 'usb');
  assert.equal(browser.run('call.micSender.track'), browser.run('usbTrack'));assert.equal(browser.run('usbTrack.enabled'), false);
  const peer=browser.run('call.pc'), channel=browser.run('call.dc');
  await command('microphone', { deviceId:'builtin' });
  assert.equal(browser.run('call.pc'),peer);assert.equal(browser.run('call.dc'),channel);
  assert.equal(browser.run('call.micSender.track'),browser.run('micTrack'));assert.equal(browser.run('usbTrack.readyState'),'ended');
  assert.equal(browser.run('micTrack.enabled'),false);assert.equal(browser.run('flow.filter(x=>x.startsWith("broker:")).length'),1);
  command('set-mic',{muted:false,pttActive:true,latched:false});assert.equal(browser.run('micTrack.enabled'),true);
});

test('live status activity renders fixed phase text and elapsed seconds without copying unknown fields', async () => {
  const browser = browserFixture(); fakeActiveCall(browser);
  browser.run(`serverMode = 'client'; fetch = async () => ({ ok: true, json: async () => ({ state: 'active',
    activity: { phase: 'thinking', elapsedMs: 4900, floorState: 'idle', activeEscalations: 0, text: 'PRIVATE_STATUS' } }) });`);
  await browser.run('pollServerStatus(active)'); assert.equal(browser.get('delegation').textContent, 'Thinking · 4 s');
  browser.run("renderActivity({ phase: 'escalated', elapsedMs: 42000 })");
  assert.equal(browser.get('delegation').textContent, 'Escalated · 42 s');
  browser.run("renderActivity({ phase: 'waiting_for_pause', elapsedMs: 5000 })");
  assert.equal(browser.get('delegation').textContent, 'Waiting for pause…');
  browser.run("renderActivity({ phase: 'PRIVATE_STATUS', elapsedMs: 5000 })");
  assert.equal(browser.get('delegation').textContent, 'Waiting for pause…');
});

function installEarconMocks(browser: ReturnType<typeof browserFixture>) {
  browser.run(`var cueOps = []; call.context.state = 'running'; call.context.currentTime = 10; call.context.destination = {};
    call.context.createOscillator = () => ({ frequency: { value: 0 }, connect() {}, disconnect() {},
      start(at) { cueOps.push({ type: 'start', frequency: this.frequency.value, at }); },
      stop(at) { cueOps.push({ type: 'stop', at }); } });
    call.context.createGain = () => ({ gain: { value: 0, setValueAtTime() {}, cancelScheduledValues() {},
      linearRampToValueAtTime(value) { cueOps.push({ type: 'gain', value }); } }, connect() {}, disconnect() {} });`);
}
const cueRow = (patch: Record<string, unknown> = {}) => ({ id: 'v-cue', sessionId: 'live_browser_fake', createdAtMs: 1, state: 'answered',
  transcript: 'Synthetic work.', replyText: 'Sent.', replySpoken: true, escalated: true, escalationSentAtMs: 1000, ...patch });

test('escalated badge requires a strict checked boolean and sounds are local, soft, short and deduped', async () => {
  const browser = browserFixture(); installWebRtcMocks(browser); await browser.run('connect()'); installEarconMocks(browser);
  browser.run('setMicMuted(true)'); browser.get('earcons').checked = true;
  const flowBeforeRender = browser.run('flow.length');
  const sessionEventsBeforeRender = browser.run("flow.filter(type => type.startsWith('session.')).length");
  const render = (row: Record<string, unknown>) => browser.run(`renderInbox(${JSON.stringify([row])})`);
  render(cueRow({ escalated: false, escalationIntended: true }));
  assert.ok(!browser.get('voiceInbox').children[0].children[0].children.some(node => node.textContent === 'escalated'));
  assert.equal(browser.run("cueOps.filter(op => op.type === 'start').length"), 0);
  render(cueRow({ escalated: 'true' }));
  assert.ok(!browser.get('voiceInbox').children[0].children[0].children.some(node => node.textContent === 'escalated'));
  render(cueRow());
  assert.ok(browser.get('voiceInbox').children[0].children[0].children.some(node => node.textContent === 'escalated'));
  assert.equal(browser.run("cueOps.filter(op => op.type === 'start')[0].frequency"), 440);
  render(cueRow()); assert.equal(browser.run("cueOps.filter(op => op.type === 'start').length"), 1);
  render(cueRow({ updates: [{ updateId: 'u-long', queuedAtMs: 17_001, replyText: 'Synthetic outcome.', replyState: 'queued' }] }));
  assert.equal(browser.run("cueOps.filter(op => op.type === 'start').at(-1).frequency"), 660);
  assert.equal(browser.run("cueOps.filter(op => op.type === 'start').length"), 2);
  assert.equal(browser.run("Math.max(...cueOps.filter(op => op.type === 'gain').map(op => op.value))"), 0.05);
  assert.equal(browser.run("cueOps.find(op => op.type === 'stop').at - cueOps.find(op => op.type === 'start').at >= 0.04 && cueOps.find(op => op.type === 'stop').at - cueOps.find(op => op.type === 'start').at <= 0.06"), true);
  render(cueRow({ updates: [{ updateId: 'u-long', queuedAtMs: 17_001, replyText: 'Synthetic outcome.', replyState: 'queued' }] }));
  assert.equal(browser.run("cueOps.filter(op => op.type === 'start').length"), 2);
  render(cueRow({ updates: [{ updateId: 'u-boundary', queuedAtMs: 16_000, replyText: 'Synthetic boundary.', replyState: 'queued' }] }));
  assert.equal(browser.run("cueOps.filter(op => op.type === 'start').length"), 2);
  const batch = [cueRow({ id: 'v-batch-pulse' }), cueRow({ id: 'v-batch-result', updates: [
    { updateId: 'u-batch', queuedAtMs: 18_000, replyText: 'Synthetic batch outcome.', replyState: 'queued' }] })];
  browser.run(`renderInbox(${JSON.stringify(batch)})`);
  assert.equal(browser.run("cueOps.filter(op => op.type === 'start').length"), 3);
  assert.equal(browser.run("cueOps.filter(op => op.type === 'start').at(-1).frequency"), 660);
  assert.equal(browser.run('flow.length'), flowBeforeRender);
  assert.equal(browser.run("flow.filter(type => type.startsWith('session.')).length"), sessionEventsBeforeRender);
  browser.run('setMicMuted(false)'); assert.equal(browser.run('call.earconNodes.size'), 0);
});

test('sound opt-in and mic state never replay old events, other-call results or close-time cues', async () => {
  const browser = browserFixture(); installWebRtcMocks(browser); await browser.run('connect()'); installEarconMocks(browser);
  const render = (row: Record<string, unknown>) => browser.run(`renderInbox(${JSON.stringify([row])})`);
  render(cueRow()); assert.equal(browser.run("cueOps.filter(op => op.type === 'start').length"), 0);
  browser.get('earcons').checked = true; browser.run('setMicMuted(true)');
  render(cueRow()); assert.equal(browser.run("cueOps.filter(op => op.type === 'start').length"), 0);
  render(cueRow({ id: 'v-old', sessionId: 'old-call' }));
  assert.equal(browser.run("cueOps.filter(op => op.type === 'start').length"), 0);
  browser.run('setMicMuted(false)'); render(cueRow({ id: 'v-unmuted' }));
  browser.run('setMicMuted(true)'); render(cueRow({ id: 'v-unmuted' }));
  assert.equal(browser.run("cueOps.filter(op => op.type === 'start').length"), 0);
  render(cueRow({ id: 'v-fresh' })); assert.equal(browser.run("cueOps.filter(op => op.type === 'start').length"), 1);
  browser.run("setPhase('closing', 'Closing')"); assert.equal(browser.run('call.earconNodes.size'), 0);
  render(cueRow({ id: 'v-after-close' })); assert.equal(browser.run("cueOps.filter(op => op.type === 'start').length"), 1);
});

test('renderer reports WebRTC, audio, and 5 s outbound-rtp silence errors via desktop IPC or browser fetch', async () => {
  const ipcEvents: { errorClass: string; sessionId: string }[] = [];
  let command!: (name: string, payload?: unknown) => Promise<{ closed: boolean }> | void;
  const desktopBrowser = browserFixture({
    onCommand(cb) { command = cb; },
    reportState() {},
    reportClientEvent(errorClass, sessionId) { ipcEvents.push({ errorClass, sessionId }); },
    getCapabilities: async () => ({ pushToTalk: true, warning: '' }),
  });
  installWebRtcMocks(desktopBrowser);
  desktopBrowser.run(`
    var clientFetches = [];
    const origFetch = fetch;
    fetch = (url, init) => {
      if (url === '/api/client-event') { clientFetches.push(init); return Promise.resolve({ ok: true }); }
      return origFetch(url, init);
    };
  `);
  await desktopBrowser.run('connect()');
  command('set-mic', { muted: false, pttActive: true, latched: false });
  desktopBrowser.run(`
    var fakeNow = 10_000, fakeBytes = 100, fakeLevel = 0, fakeEnergy = 0, includeLevel = true;
    Date.now = () => fakeNow;
    call.pc.getStats = async () => {
      fakeBytes += 160;
      const source = { id: 'SA1', type: 'media-source', kind: 'audio', totalAudioEnergy: fakeEnergy, ...(includeLevel ? { audioLevel: fakeLevel } : {}) };
      return new Map([
        ['out', { type: 'outbound-rtp', kind: 'audio', mediaSourceId: 'SA1', bytesSent: fakeBytes }],
        ['src', source],
      ]);
    };
  `);
  await desktopBrowser.run('pollInputSilence(call)');
  desktopBrowser.run('fakeNow = 14_999');
  await desktopBrowser.run('pollInputSilence(call)');
  assert.equal(ipcEvents.length, 0);
  desktopBrowser.run('fakeNow = 15_000');
  await desktopBrowser.run('pollInputSilence(call)');
  await desktopBrowser.run('pollInputSilence(call)');
  assert.deepEqual(ipcEvents, [{ errorClass: 'audio_input_silent', sessionId: 'live_browser_fake' }]);
  assert.equal(desktopBrowser.run('clientFetches.length'), 0);

  command('set-mic', { muted: true, pttActive: false, latched: false });
  command('set-mic', { muted: false, pttActive: true, latched: false });
  desktopBrowser.run('includeLevel = false; fakeEnergy = 0.5; fakeNow = 20_000');
  await desktopBrowser.run('pollInputSilence(call)');
  desktopBrowser.run('fakeNow = 21_000');
  await desktopBrowser.run('pollInputSilence(call)');
  desktopBrowser.run('fakeNow = 25_999');
  await desktopBrowser.run('pollInputSilence(call)');
  assert.equal(ipcEvents.filter(e => e.errorClass === 'audio_input_silent').length, 1);
  desktopBrowser.run('fakeNow = 26_000');
  await desktopBrowser.run('pollInputSilence(call)');
  assert.equal(ipcEvents.filter(e => e.errorClass === 'audio_input_silent').length, 2);

  desktopBrowser.run('call.dc.onclose()');
  assert.ok(ipcEvents.some(e => e.errorClass === 'data_channel_closed' && e.sessionId === 'live_browser_fake'));

  const browser = browserFixture();
  installWebRtcMocks(browser);
  browser.run(`
    globalThis.clientPosted = [];
    const origFetch2 = fetch;
    fetch = (url, init) => {
      if (url === '/api/client-event') { globalThis.clientPosted.push({ init, body: JSON.parse(init.body) }); return Promise.resolve({ ok: true }); }
      return origFetch2(url, init);
    };
    audio.play = () => Promise.reject(Object.assign(new Error('blocked'), { name: 'NotAllowedError' }));
    const OrigAC = window.AudioContext;
    window.AudioContext = class extends OrigAC { resume() { return Promise.reject(new Error('ctx')); } };
  `);
  await browser.run('connect()');
  browser.run('call.pc.connectionState = "failed"; call.pc.onconnectionstatechange();');
  for (const timer of [...browser.timers.values()]) timer.fn();
  await Promise.resolve();
  await Promise.resolve();
  const posted = JSON.parse(browser.run('JSON.stringify(globalThis.clientPosted)')) as { init: { method: string; keepalive: boolean }; body: { source: string; errorClass: string } }[];
  assert.ok(posted.length >= 4);
  assert.ok(posted.every(p => p.init.method === 'POST' && p.init.keepalive === true && p.body.source === 'browser'));
  const classes = posted.map(p => p.body.errorClass);
  assert.ok(classes.includes('audio_context_failed'));
  assert.ok(classes.includes('autoplay_blocked'));
  assert.ok(classes.includes('webrtc_failed'));
  assert.ok(classes.includes('close_unconfirmed'));
});
