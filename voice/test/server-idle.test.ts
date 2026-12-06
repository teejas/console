import type { AddressInfo } from 'node:net';
import type { TestContext } from 'node:test';
import type { SidebandSocketConstructor } from '../src/openai-live.ts';
import type { ServerLogEntry } from '../src/server.ts';
import type { SafeAttributes } from '../src/telemetry.ts';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '../src/config.ts';
import { createAppServer } from '../src/server.ts';
import { createTelemetry, safeAttributes } from '../src/telemetry.ts';

interface IdleStatusResponse {
  state: string;
  reason: string | null;
  closed: boolean;
  idleCloseMs: number | null;
}

async function fixture(t: TestContext, { idleCloseMs = 30000, inputMode = 'ptt', sessionHeartbeatMs = 60000 }: { idleCloseMs?: number; inputMode?: string; sessionHeartbeatMs?: number } = {}) {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'voice-idle-test-'));
  writeFileSync(path.join(stateDir, 'settings.json'), JSON.stringify({ idleCloseMs }), { mode: 0o600 });
  let now = 1000;
  let socket!: Sideband;
  const idleTimers = new Map<object, { fn: () => void; ms: number }>(), events: { name: string; attributes: SafeAttributes }[] = [], logs: ServerLogEntry[] = [];
  class Sideband extends EventTarget {
    readyState = 0;
    constructor() {
      super(); socket = this;
      queueMicrotask(() => { this.readyState = 1; this.dispatchEvent(new Event('open')); this.emit({ type: 'session.started' }); });
    }
    emit(event: Record<string, unknown>) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(event) })); }
    send(text: string) { if (JSON.parse(text).type === 'session.close') queueMicrotask(() => this.emit({ type: 'session.closed', reason: 'close_requested' })); }
    close() { this.readyState = 3; }
  }
  const telemetry = { ...createTelemetry({ env: {} }), log: (name: string, attrs?: Record<string, unknown> | null) => { events.push({ name, attributes: safeAttributes(attrs ?? {}) }); return true; } };
  const config = loadConfig({ PORT: '0', VOICE_MODE: 'client', VOICE_STATE_DIR: stateDir, VOICE_SETTINGS_PATH: path.join(stateDir, 'settings.json') });
  const server = createAppServer({ config, sessionHeartbeatMs, apiKey: 'fake-idle-test-key', now: () => now, telemetry,
    WebSocketImpl: Sideband as unknown as SidebandSocketConstructor, log: row => logs.push(row), watcherHeartbeatPath: null,
    readTargetImpl: async () => ({ state: 'missing' }), readManagedTerminalsImpl: async () => [],
    transport: { send: async () => ({ status: 'not_sent' }), close() {} },
    idleSetTimer: ((fn: () => void, ms: number) => { const id = { unref() {} }; idleTimers.set(id, { fn, ms }); return id; }) as unknown as typeof setTimeout,
    idleClearTimer: (id => { if (id && typeof id === 'object') idleTimers.delete(id); }) as typeof clearTimeout,
    fetchImpl: async () => new Response(JSON.stringify({ session: { id: 'live_idle' }, transport: { type: 'webrtc', sdp: 'v=0\r\ns=fake-answer\r\n' } }), { status: 201 }) });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { await server.shutdown(); await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }); rmSync(stateDir, { recursive: true, force: true }); });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (route: string, body: unknown) => fetch(origin + route, { method: 'POST', headers: { Origin: origin }, body: JSON.stringify(body) });
  const response = await post('/api/session', { sdp: 'v=0\r\ns=fake-offer\r\n', inputMode });
  assert.equal(response.status, 201); await response.arrayBuffer();
  return { server, events, logs, idleTimers, post, origin, socket: () => socket,
    at: (value: number) => { now = value; },
    status: async () => (await fetch(origin + '/api/session/live_idle/status')).json() as Promise<IdleStatusResponse>,
    async check() {
      assert.equal(idleTimers.size, 1);
      const [id, timer] = [...idleTimers][0]; idleTimers.delete(id); timer.fn();
      await new Promise(setImmediate);
    } };
}

test('server idle timer closes through the normal close path with live settings and fallback usage', async t => {
  const f = await fixture(t, { idleCloseMs: 600000 });
  f.at(32000); await f.check(); assert.equal((await f.status()).state, 'active');
  assert.equal((await f.post('/api/settings', { idleCloseMs: 0 })).status, 200);
  f.at(700000); await f.check(); assert.equal((await f.status()).state, 'active');
  assert.equal((await f.post('/api/settings', { idleCloseMs: 30000 })).status, 200);
  await f.check(); const status = await f.status();
  assert.equal(status.reason, 'idle_timeout'); assert.equal(status.closed, true); assert.equal(status.idleCloseMs, 30000);
  const usage = f.events.find(event => event.name === 'session.usage')!.attributes;
  assert.equal(usage.input_mode, 'ptt'); assert.equal(usage.usage_seconds, 699); assert.equal(usage.close_reason, 'idle_timeout');
  assert.equal(usage.idle_seconds, 689); assert.equal(usage.standby_seconds, 0); assert.equal(usage.latched_seconds, 0);
  assert.equal(usage.error_class, undefined); assert.equal(f.idleTimers.size, 0);
  assert.equal(f.events.find(event => event.name === 'session.close')!.attributes.close_reason, 'idle_timeout');
});

test('server timer reads accepted floor speech but ignores quiet frames and an empty PTT press', async t => {
  const f = await fixture(t);
  const pcm = Buffer.alloc(480); for (let offset = 0; offset < pcm.length; offset += 2) pcm.writeInt16LE(16000, offset);
  f.at(30000); f.socket().emit({ type: 'session.input_audio.append', audio: pcm.toString('base64') });
  f.at(31000); await f.check(); assert.equal((await f.status()).state, 'active');
  f.at(59000); f.socket().emit({ type: 'session.input_audio.append', audio: Buffer.alloc(480).toString('base64') });
  f.socket().emit({ type: 'session.input_audio.muted' });
  f.socket().emit({ type: 'session.input_audio.unmuted' });
  f.socket().emit({ type: 'session.input_audio.muted' });
  f.at(60000); await f.check(); assert.equal((await f.status()).reason, 'idle_timeout');
});

test('server mic reports distinguish held PTT from latched time and record standby transitions', async t => {
  const f = await fixture(t, { idleCloseMs: 0 });
  f.socket().emit({ type: 'session.input_audio.muted' });
  f.at(2000); assert.equal((await f.post('/api/session/live_idle/mic-state', { latched: true })).status, 200);
  f.socket().emit({ type: 'session.input_audio.unmuted' });
  f.at(5000); f.socket().emit({ type: 'session.paused' });
  f.at(7000); f.socket().emit({ type: 'session.paused' });
  f.at(10000); f.socket().emit({ type: 'session.resumed' });
  assert.equal((await f.post('/api/session/live_idle/mic-state', { latched: false })).status, 200);
  f.at(12000); f.socket().emit({ type: 'session.input_audio.muted' });
  const mic = f.events.filter(event => event.name === 'voice.mic_state');
  assert.ok(mic.some(event => event.attributes.muted === false && event.attributes.latched === true));
  assert.equal(mic.at(-1)!.attributes.latched, false); assert.equal(mic.at(-1)!.attributes.muted, true);
  assert.equal((await f.post('/api/session/live_idle/close', {})).status, 200);
  const usage = f.events.find(event => event.name === 'session.usage')!.attributes;
  assert.equal(usage.usage_seconds, 11); assert.equal(usage.latched_seconds, 8); assert.equal(usage.standby_seconds, 5);
  assert.equal(usage.close_reason, 'close_requested');
});

test('mic reporting validates method, mode, fields, active session and existing client auth', async t => {
  const f = await fixture(t);
  assert.equal((await fetch(f.origin + '/api/session/live_idle/mic-state')).status, 405);
  for (const body of [{}, { latched: 'yes' }, { latched: true, muted: false }, null]) assert.equal((await f.post('/api/session/live_idle/mic-state', body)).status, 400);
  assert.equal((await f.post('/api/session/missing/mic-state', { latched: true })).status, 404);
  assert.equal((await fetch(f.origin + '/api/session/live_idle/mic-state', { method: 'POST', headers: { Origin: 'https://untrusted.example' }, body: '{"latched":true}' })).status, 403);
  await f.post('/api/session/live_idle/close', {});
  assert.equal((await f.post('/api/session/live_idle/mic-state', { latched: true })).status, 409);
  const handsFree = await fixture(t, { inputMode: 'hands_free' });
  assert.equal((await handsFree.post('/api/session/live_idle/mic-state', { latched: true })).status, 409);
});

test('shutdown cancels idle timers and upstream cumulative usage is preserved', async t => {
  const f = await fixture(t);
  f.socket().emit({ type: 'session.usage.updated', usage: { seconds: 15 } });
  f.at(20000); await f.server.shutdown();
  assert.equal(f.idleTimers.size, 0);
  assert.equal(f.events.find(event => event.name === 'session.usage')!.attributes.usage_seconds, 15);
});

test('session heartbeat exports running wall time and cost metadata before upstream usage arrives', async t => {
  const f = await fixture(t, { idleCloseMs: 0, sessionHeartbeatMs: 10 });
  f.at(21000);
  for (let i = 0; i < 100 && !f.events.some(event => event.name === 'session.heartbeat'); i++) await new Promise(resolve => setTimeout(resolve, 10));
  const heartbeat = f.events.find(event => event.name === 'session.heartbeat')!.attributes;
  assert.equal(heartbeat.usage_seconds, 20); assert.equal(heartbeat.close_reason, 'none');
  assert.equal(heartbeat.input_mode, 'ptt'); assert.equal(heartbeat.idle_seconds, 10);
  assert.equal(heartbeat.latched_seconds, 0); assert.equal(heartbeat.standby_seconds, 0);
  assert.equal(heartbeat.cost_usd, 0.01666667);
});
