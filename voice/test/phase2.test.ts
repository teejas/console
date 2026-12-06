import type { InboxUpdate } from '../src/inbox.ts';
import type { TestContext } from 'node:test';
import type { InboxDeliveryOptions } from '../src/inbox-delivery.ts';
import type { VoiceSettingsValues } from '../src/settings-schema.ts';
import type { HookRequestInit, HookBlock } from '../hooks/types.d.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { VoiceInbox, readInbox } from '../src/inbox.ts';
import { InboxDelivery, SocketCircuitBreaker } from '../src/inbox-delivery.ts';
import { DEFAULT_SETTINGS, validateSettings } from '../src/settings-schema.ts';
import { loadConfig } from '../src/config.ts';
import { reserveEscalation, finishEscalation } from '../src/secretary-escalations.ts';
import { gateSecretarySendMessage } from '../hooks/gate-secretary-send-message.ts';
import { registerSecretarySocket } from '../hooks/register-secretary-socket.ts';
import { injectVoiceInbox } from '../hooks/inject-voice-inbox.ts';
import { stopVoiceReply } from '../hooks/stop-voice-reply.ts';
const identity = { terminalId: 'term-secretary', sessionId: 'session-secretary', interactivePid: 42 };
const target = { state: 'live', address: identity.terminalId, status: { app: 'claude-code', state: 'idle' } };
const turn = () => new Promise(resolve => setImmediate(resolve));
function fixture(t: TestContext, options: Partial<InboxDeliveryOptions> = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'phase2-queue-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  let now = 1000, sequence = 0, mode: VoiceSettingsValues['orchTransport'] = 'auto', hcCalls = 0;
  const timers = new Map<number, { fn: () => void; at: number }>(), logs: Record<string, unknown>[] = [], notices: string[] = [], metrics: Parameters<NonNullable<InboxDeliveryOptions['telemetry']>['counter']>[] = [];
  const inbox = new VoiceInbox({ stateDir: dir, now: () => now });
  const queue = new InboxDelivery({ inbox, now: () => now, getSettings: () => ({ ...DEFAULT_SETTINGS, orchTransport: mode }),
    setTimer: (fn, ms) => { timers.set(++sequence, { fn, at: now + ms }); return sequence; }, clearTimer: id => timers.delete(id as number),
    readTarget: async () => target, socketTransport: { send: async request => { request.onWriting(identity, 'idle'); return { status: 'written', terminalState: 'idle' }; } },
    transport: { send: async request => { hcCalls++; request.onProgress!({ phase: 'sending' }); return { status: 'sent' }; } },
    onNotice: kind => notices.push(kind), log: entry => logs.push(entry), telemetry: { counter: ((...args: Parameters<NonNullable<InboxDeliveryOptions['telemetry']>['counter']>) => metrics.push(args)) as unknown as NonNullable<InboxDeliveryOptions['telemetry']>['counter'] }, ...options });
  t.after(() => queue.close());
  const advance = async (ms: number) => {
    now += ms;
    for (const [id, timer] of [...timers]) if (timer.at <= now) { timers.delete(id as number); timer.fn(); }
    await turn();
  };
  return { dir, inbox, queue, timers, logs, notices, metrics, advance,
    create: (id = 'v-1') => inbox.create({ id, transcript: 'private utterance', sessionId: 'call', targetName: 'secretary' }),
    get now() { return now; }, set mode(value: VoiceSettingsValues['orchTransport']) { mode = value; }, get hcCalls() { return hcCalls; } };
}
test('socket ack persists delivery before write, excludes hook claims, and resets the breaker', async t => {
  const f = fixture(t); f.create();
  const completion = f.queue.send({ requestId: 'v-1' } as Parameters<InboxDelivery['send']>[0]); await turn();
  assert.equal(f.inbox.entries.get('v-1')!.deliveryMethod, 'session-socket'); assert.equal(f.queue.claim(identity), null);
  assert.equal(f.queue.ack('v-1', identity).valid, true); assert.equal((await completion).status, 'sent');
  await turn(); assert.equal(f.hcCalls, 0); assert.equal(f.queue.breaker.consecutiveUnacked, 0);
});
test('pre-write fallback and open-circuit fallback use hc; hc and strict modes obey their switches', async t => {
  const f = fixture(t, { socketTransport: { send: async () => ({ status: 'pre_write', reason: 'unregistered' }) } });
  f.create(); await f.queue.poll(); assert.equal(f.hcCalls, 1); assert.equal(f.queue.breaker.consecutiveUnacked, 0);
  assert.equal(f.metrics[0][0], 'voice_socket_fallback'); assert.equal(f.inbox.entries.get('v-1')!.deliveryMethod, 'hc-send');
  f.inbox.answer('v-1', {}); f.create('v-2'); f.queue.breaker.recordUnacked(); f.queue.breaker.recordUnacked();
  await f.queue.poll(); assert.equal(f.hcCalls, 2); assert.equal(f.logs.at(-1)!.reason, 'circuit_open');
  f.inbox.answer('v-2', {}); f.mode = 'socket'; f.create('v-3'); await f.queue.poll();
  assert.equal(f.inbox.entries.get('v-3')!.state, 'withdrawn'); assert.equal(f.hcCalls, 2);
  f.mode = 'hc'; f.create('v-4'); await f.queue.poll(); assert.equal(f.hcCalls, 3);
  assert.ok(!JSON.stringify(f.logs).includes('private utterance'));
});
test('post-connect errors never fall back; two unacked attempts open the breaker and registration resets it', async t => {
  const f = fixture(t, { socketTransport: { send: async request => { request.onWriting(identity, 'idle'); return { status: 'post_write' }; } } });
  f.create(); await f.queue.poll(); f.create('v-2'); await f.queue.poll();
  assert.equal(f.hcCalls, 0); assert.equal(f.inbox.entries.get('v-2')!.reason, 'socket_unacked'); assert.equal(f.queue.breaker.state, 'OPEN');
  f.queue.onSocketRegistered({ sessionId: 'new', socketPath: 'new' }); assert.equal(f.queue.breaker.state, 'CLOSED');
  f.queue.breaker.recordUnacked(); f.queue.onSocketRegistered({ sessionId: 'new', socketPath: 'new' });
  assert.equal(f.queue.breaker.consecutiveUnacked, 1);
  f.queue.onSettingsReload({ orchTransport: 'hc' } as Parameters<InboxDelivery['onSettingsReload']>[0]); f.queue.onSettingsReload({ orchTransport: 'auto' } as Parameters<InboxDelivery['onSettingsReload']>[0]);
  assert.equal(f.queue.breaker.consecutiveUnacked, 0);
});
test('idle timeout, late revival window and target-session binding prevent duplicate execution', async t => {
  const f = fixture(t); f.create(); const pending = f.queue.poll(); await turn();
  await f.advance(DEFAULT_SETTINGS.ackWaitMs); await pending;
  assert.equal(f.hcCalls, 0); assert.equal(f.inbox.entries.get('v-1')!.reason, 'socket_unacked');
  assert.equal(f.queue.ack('v-1', { ...identity, terminalId: 'other' }).valid, false);
  assert.equal(f.queue.ack('v-1', identity).valid, true); assert.equal(f.inbox.entries.get('v-1')!.state, 'acked');
  f.inbox.answer('v-1', {}); f.create('v-2'); const next = f.queue.poll(); await turn(); await f.advance(15000); await next;
  await f.advance(60001); const stale = f.queue.ack('v-2', identity);
  assert.equal(stale.valid, false); assert.equal(stale.reason, 'socket_unacked');
});
test('working socket waits beyond idle budget, fast-fails after Stop settle, and caps a missing Stop', async t => {
  const f = fixture(t, { socketTransport: { send: async request => { request.onWriting(identity, 'working'); return { status: 'written', terminalState: 'working' }; } } });
  f.create(); const first = f.queue.poll(); await turn();
  await f.advance(25000); assert.equal(f.inbox.entries.get('v-1')!.state, 'delivered');
  f.queue.ack('v-1', identity); await first; assert.deepEqual(f.notices, ['working']); f.inbox.answer('v-1', {});
  f.create('v-2'); const second = f.queue.poll(); await turn(); await f.advance(3000);
  f.queue.onTargetStop('other'); assert.equal(f.timers.size, 1);
  f.queue.onTargetStop(identity.terminalId); f.queue.onTargetStop(identity.terminalId);
  await f.advance(5000); await second; assert.equal(f.inbox.entries.get('v-2')!.reason, 'socket_unacked');
  f.create('v-3'); const third = f.queue.poll(); await turn(); await f.advance(45000); await third;
  assert.ok(f.logs.some(row => row.event === 'inbox.socket_wait_capped')); assert.equal(f.hcCalls, 0);
});
test('dead target remains pending and blocked target is never written', async t => {
  const f = fixture(t, { readTarget: async () => null }); f.create(); await f.queue.poll();
  assert.equal(f.inbox.entries.get('v-1')!.state, 'pending'); assert.deepEqual(f.notices, ['offline']);
  f.queue.readTarget = async () => ({ ...target, status: { state: 'blocked', kind: 'question' } });
  await f.queue.poll(); assert.equal(f.inbox.entries.get('v-1')!.state, 'pending'); assert.equal(f.hcCalls, 0);
  f.queue.readTarget = async () => target;
  const resumed = f.queue.poll(); await turn(); f.queue.ack('v-1', identity); await resumed;
  assert.equal(f.inbox.entries.get('v-1')!.state, 'acked');
});
test('circuit half-open trial succeeds, fails or stays half-open after a pre-write failure', () => {
  let now = 0; const states: string[] = [], breaker = new SocketCircuitBreaker({ now: () => now, onChange: state => states.push(state) });
  breaker.recordUnacked(); breaker.recordUnacked(); assert.equal(breaker.available(), false);
  now = 600000; assert.equal(breaker.available(), true); assert.equal(breaker.state, 'HALF_OPEN');
  assert.equal(breaker.available(), true); breaker.recordUnacked(); assert.equal(breaker.state, 'OPEN');
  now += 600000; breaker.available(); breaker.reset(); assert.equal(breaker.state, 'CLOSED'); assert.deepEqual(states, ['open', 'open', 'closed']);
});
test('post-call updates persist, cap, expire and surface silently independently of an already-spoken receipt', t => {
  const f = fixture(t); f.create(); f.inbox.deliver('v-1', 'session-socket', identity); f.inbox.ack('v-1', identity);
  f.inbox.answer('v-1', { spokenText: 'Receipt', replySpoken: true });
  for (let i = 0; i < 3; i++) assert.ok(f.inbox.recordUpdate('v-1', { updateId: `u${i}`, spokenText: 'Done' }));
  assert.equal(f.inbox.recordUpdate('v-1', {} as InboxUpdate), null); assert.equal(f.inbox.recordUpdate('missing', {} as InboxUpdate), null);
  f.inbox.compact(); const recovered = new VoiceInbox({ stateDir: f.dir, now: () => f.now });
  assert.equal(recovered.unspokenUpdates('next-call').length, 3);
  recovered.markUpdateState('v-1', 'u0', 'spoken'); recovered.markUpdateState('v-1', 'u1', 'surfaced_silent');
  assert.equal(recovered.unspokenUpdates('next-call').length, 1); assert.equal(recovered.markUpdateState('v-1', 'missing', 'spoken'), null);
  assert.equal(readInbox(f.dir).get('v-1')!.targetName, 'secretary');
});
test('transport config and live settings enum validate without coercion', () => {
  assert.equal(loadConfig({}).orchTransport, 'hc'); assert.equal(loadConfig({ VOICE_ORCH_TRANSPORT: 'auto' }).orchTransport, 'auto');
  for (const bad of ['bad', 'AUTO']) assert.throws(() => loadConfig({ VOICE_ORCH_TRANSPORT: bad }));
  for (const bad of ['0', '-1', 'NaN']) assert.throws(() => loadConfig({ VOICE_SOCKET_TIMEOUT_MS: bad }));
  for (const good of ['hc', 'auto', 'socket']) assert.equal(validateSettings({ orchTransport: good }).orchTransport, good);
  for (const bad of [null, 'bad', 1]) assert.throws(() => validateSettings({ orchTransport: bad }));
});
test('SendMessage gate permits only exact orchestrator addresses and rejects alternate routing', async t => {
  const f = fixture(t); f.create(); f.inbox.deliver('v-1', 'session-socket', identity); f.inbox.ack('v-1', identity);
  const env = { VOICE_STATE_DIR: f.dir };
  const input = { session_id: identity.sessionId, tool_use_id: 'tool', hook_event_name: 'PreToolUse', tool_name: 'SendMessage', tool_input: { to: 'orch', message: '[voice-escalation:v-1] hello' } };
  for (const to of ['orch', '@orch']) {
    assert.equal((await gateSecretarySendMessage({ env, now: () => f.now, input: { ...input, tool_input: { ...input.tool_input, to } } })).hookSpecificOutput.permissionDecision, 'allow');
    finishEscalation(f.dir, 'v-1', 'tool', false, f.now);
  }
  for (const to of ['worker', '@find', '@parent', 'uds:/tmp/private', '*', '']) assert.equal((await gateSecretarySendMessage({ input: { ...input, tool_input: { ...input.tool_input, to } } })).hookSpecificOutput.permissionDecision, 'deny');
  for (const bad of [null, {}, { ...input, agent_id: 'child' }, { ...input, tool_input: { ...input.tool_input, options: { session_name: 'orch' } } }]) assert.equal((await gateSecretarySendMessage({ input: bad })).hookSpecificOutput.permissionDecision, 'deny');
  const bomb = { get tool_input() { throw new Error(); } }; assert.equal((await gateSecretarySendMessage({ input: bomb })).hookSpecificOutput.permissionDecision, 'deny');
});
test('gate CLI fails closed on malformed input, unauthorized targets, and missing state paths, and allows valid escalations', t => {
  for (const stdin of ['bad json', '{}', JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'SendMessage', tool_input: { to: 'worker', message: 'x' } })]) {
    const blocked = spawnSync(process.execPath, ['voice/hooks/gate-secretary-send-message.ts'], { input: stdin, encoding: 'utf8' });
    assert.equal(blocked.status, 2);
    assert.equal(JSON.parse(blocked.stdout).hookSpecificOutput.permissionDecision, 'deny');
  }
  const f = fixture(t);
  const missingState = spawnSync(process.execPath, ['voice/hooks/gate-secretary-send-message.ts'], {
    env: { ...process.env, VOICE_STATE_DIR: path.join(f.dir, 'missing-state-dir') },
    input: JSON.stringify({ session_id: identity.sessionId, tool_use_id: 'missing', hook_event_name: 'PreToolUse', tool_name: 'SendMessage', tool_input: { to: 'orch', message: '[voice-escalation:v-process] x' } }),
    encoding: 'utf8',
  });
  assert.equal(missingState.status, 2);
  assert.equal(JSON.parse(missingState.stdout).hookSpecificOutput.permissionDecision, 'deny');
  const badFlag = spawnSync(process.execPath, ['voice/hooks/gate-secretary-send-message.ts', '--unknown-mode'], { input: '{}', encoding: 'utf8' });
  assert.equal(badFlag.status, 2);
  const live = new VoiceInbox({ stateDir: f.dir });
  live.create({ id: 'v-process', transcript: 'fixture', sessionId: 'call', targetName: 'secretary' }); live.deliver('v-process', 'hc-send', identity); live.ack('v-process', identity);
  const valid = spawnSync(process.execPath, ['voice/hooks/gate-secretary-send-message.ts'], {
    env: { ...process.env, VOICE_STATE_DIR: f.dir },
    input: JSON.stringify({ session_id: identity.sessionId, tool_use_id: 'process', hook_event_name: 'PreToolUse', tool_name: 'SendMessage', tool_input: { to: 'orch', message: '[voice-escalation:v-process] x' } }),
    encoding: 'utf8',
  });
  assert.equal(valid.status, 0);
  assert.equal(JSON.parse(valid.stdout).hookSpecificOutput.permissionDecision, 'allow');
});
test('startup registration retries classification, skips children and failures, and reminds after compaction', async t => {
  const f = fixture(t); writeFileSync(path.join(f.dir, 'hook-token'), 'fake-token', { mode: 0o600 });
  const env = { VOICE_STATE_DIR: f.dir, VOICE_ORCH_TERMINAL: 'secretary', CLAUDE_CODE_MESSAGING_SOCKET: '/fake/socket' };
  Object.defineProperty(env, 'CLAUDE_CODE_MESSAGING_TOKEN', { get: () => assert.fail('must not read child token') });
  let attempts = 0, now = 0; const posts: Record<string, unknown>[] = [], logs: Record<string, unknown>[] = [];
  const options = { env, input: { session_id: 'secretary', source: 'compact' }, identityImpl: async () => ++attempts > 1 ? identity : null,
    now: () => now, sleep: async (ms: number) => { now += ms; }, execImpl: async () => ({ stdout: '2.1.336 (Claude Code)' }),
    fetchImpl: async (_url: string, init: HookRequestInit) => { posts.push(JSON.parse(init.body)); return Response.json({ ok: true }); }, log: (row: Record<string, unknown>) => logs.push(row) };
  assert.match((await registerSecretarySocket(options))!.hookSpecificOutput.additionalContext, /Post-compaction/); assert.equal(attempts, 2); assert.equal(posts[0].claudeVersion, '2.1.336');
  for (const source of ['startup', 'resume', 'clear', 'fork']) assert.equal(await registerSecretarySocket({ ...options, input: { session_id: 'secretary', source } }), null);
  await registerSecretarySocket({ ...options, identityImpl: async () => null }); assert.equal(logs[0].event, 'secretary.socket_register_skipped');
  assert.equal(await registerSecretarySocket({ ...options, input: { session_id: 'secretary', agent_id: 'child' } }), null);
  assert.equal(await registerSecretarySocket({ ...options, env: {} }), null);
  assert.equal(await registerSecretarySocket({ ...options, fetchImpl: async () => { throw new Error(); } }), null);
  await registerSecretarySocket({ ...options, execImpl: async () => { throw new Error(); } });
});
test('stale socket ack blocks UserPromptSubmit and update Stop posts its original ID', async t => {
  const f = fixture(t); writeFileSync(path.join(f.dir, 'hook-token'), 'fake-token', { mode: 0o600 });
  const env = { VOICE_STATE_DIR: f.dir }, options = { env, identityImpl: async () => identity };
  const result = await injectVoiceInbox({ ...options, input: { session_id: 'secretary', hook_event_name: 'UserPromptSubmit', prompt: '[voice:v-1] stale' },
    fetchImpl: async () => Response.json({ valid: false, state: 'withdrawn', reason: 'socket_unacked' }, { status: 409 }) });
  assert.equal((result as HookBlock).decision, 'block');
  const posts: Record<string, unknown>[] = [];
  assert.equal(await stopVoiceReply({ ...options, input: { session_id: 'secretary', hook_event_name: 'Stop', last_assistant_message: '[voice-update:v-1] Done.' },
    fetchImpl: async (_url: string, init: HookRequestInit) => { posts.push(JSON.parse(init.body)); return Response.json({ ok: true }); } }), true);
  assert.deepEqual(posts[0].updates, [{ id: 'v-1', message: 'Done.' }]);
});

test('secretary stays queued while offline even with the hc rollback transport selected', async t => {
  const f = fixture(t, { queueWhenTargetDown: true, readTarget: async () => null }); f.mode = 'hc'; f.create();
  await f.queue.poll(); assert.equal(f.hcCalls, 0); assert.equal(f.inbox.entries.get('v-1')!.state, 'pending');
  assert.deepEqual(f.notices, ['offline']);
});

test('gate executable blocks uncaught exceptions and rejections after loading; registration CLI exits safely', t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'phase2-hook-crash-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const input = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'SendMessage', tool_input: { to: 'orch', message: 'x' } });
  for (const crash of ["throw new Error('fake crash')", "Promise.reject(new Error('fake rejection'))"]) {
    const preloader = path.join(dir, 'crash.mjs');
    writeFileSync(preloader, `await import(${JSON.stringify(new URL('../hooks/gate-secretary-send-message.ts', import.meta.url).href)});setImmediate(()=>{${crash}});`);
    assert.equal(spawnSync(process.execPath, ['--import', preloader, 'voice/hooks/gate-secretary-send-message.ts'], { input }).status, 2);
  }
  assert.equal(spawnSync(process.execPath, ['voice/hooks/register-secretary-socket.ts'], { input: '{}', env: { PATH: process.env.PATH } }).status, 0);
  assert.equal(spawnSync(process.execPath, ['voice/hooks/register-secretary-socket.ts'], { input: 'malformed', env: { PATH: process.env.PATH } }).status, 0);
});

test('working acknowledgement cap includes time already spent connecting and writing', async t => {
  let release!: () => void;
  const f = fixture(t, { socketTransport: { send: async request => {
    request.onWriting(identity, 'working'); await new Promise<void>(resolve => { release = resolve; });
    return { status: 'written', terminalState: 'working' };
  } } });
  f.create(); const pending = f.queue.poll(); await turn(); await f.advance(4000); release(); await turn();
  assert.equal([...f.timers.values()][0].at - f.now, DEFAULT_SETTINGS.requestTimeoutMs - 4000);
  await f.advance(41000); await pending;
  assert.ok(f.logs.some(entry => entry.event === 'inbox.socket_wait_capped')); assert.equal(f.hcCalls, 0);
});
