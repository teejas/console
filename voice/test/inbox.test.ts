import type { BridgeAppendEvent } from '../src/bridge.ts';
import type { TestContext } from 'node:test';
import type { InboxDeliveryOptions } from '../src/inbox-delivery.ts';
import type { TimerHandle } from '../src/blocked-alerts.ts';
import type { TransportRequest, TransportResult } from '../src/orchestrator-transport.ts';
import type { MockTimer, RecordedEvent, StoredRequest } from './entrypoint-types.d.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { appendFileSync, chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { VoiceInbox, readInbox, RETENTION_MS } from '../src/inbox.ts';
import { VoiceBridge } from '../src/bridge.ts';
import { OrchestratorTransport } from '../src/orchestrator-transport.ts';
import { InboxDelivery } from '../src/inbox-delivery.ts';
import { checkInbox } from '../bin/inbox-check.ts';
import { DEFAULT_SETTINGS, validateSettings } from '../src/settings-schema.ts';

const identity = { sessionId: 'fake-orch-session', terminalId: 'fake-terminal', interactivePid: 42 };
function fixture(t: TestContext, config = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'voice-inbox-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let time = 1000;
  const inbox = new VoiceInbox({ stateDir: dir, now: () => time, ...config });
  writeFileSync(path.join(dir, 'hook-token'), 'fake-hook-token', { mode: 0o600 });
  const create = (id = 'v-1', fields = {}) => inbox.create({ id, sessionId: 'fake-live', transcript: 'User: fake request', ...fields });
  return { dir, inbox, create, env: { VOICE_STATE_DIR: dir, VOICE_SETTINGS_PATH: path.join(dir, 'settings.json') }, get time() { return time; }, set time(value) { time = value; } };
}

test('inbox folds pending → delivered → acked → answered, with same-session idempotent verification', t => {
  const f = fixture(t); f.create();
  assert.equal(statSync(f.inbox.file).mode & 0o777, 0o600);
  assert.equal(statSync(f.inbox.flag).mode & 0o777, 0o600);
  f.inbox.deliver('v-1', 'hook-inject', identity);
  assert.equal(existsSync(f.inbox.flag), false);
  assert.equal(f.inbox.deliver('v-1', 'hook-inject', identity), null);
  assert.equal(f.inbox.ack('v-1', identity).valid, true);
  const before = readFileSync(f.inbox.file, 'utf8');
  assert.equal(f.inbox.ack('v-1', identity).valid, true);
  assert.equal(f.inbox.ack('v-1', { ...identity, sessionId: 'different-session' }).valid, false);
  assert.equal(readFileSync(f.inbox.file, 'utf8'), before);
  assert.deepEqual(f.inbox.answer('v-1', { replyText: 'fake answer' }), { accepted: true });
  assert.deepEqual(f.inbox.answer('v-1', { replyText: 'duplicate' }), { accepted: false, duplicate: true });
  assert.equal(f.inbox.ack('v-1', identity).valid, false);
  assert.equal(readInbox(f.dir).get('v-1').replyText, 'fake answer');
});

test('recovered acknowledgements can repeat in the same Claude session after process restart', t => {
  const f = fixture(t); f.create(); f.inbox.deliver('v-1', 'hook-inject', identity); f.inbox.ack('v-1', identity);
  const recovered = new VoiceInbox({ stateDir: f.dir, now: () => f.time });
  assert.equal(recovered.ack('v-1', { ...identity, interactivePid: 99 }).valid, true);
  assert.equal(recovered.ack('v-1', { ...identity, interactivePid: 99, sessionId: 'new-session' }).valid, false);
  f.time += 1_800_000;
  assert.equal(recovered.ack('v-1', identity).valid, false);
});

test('withdrawal, superseding pending follow-ups, FIFO, and active-entry exclusion', t => {
  const f = fixture(t); f.create('first'); f.create('second');
  assert.equal(f.inbox.oldestPending()!.id, 'first');
  assert.equal(f.inbox.ack('second', identity).valid, false);
  f.inbox.deliver('first', 'hc-send'); assert.equal(f.inbox.oldestPending(), null);
  f.inbox.withdraw('first'); assert.equal(f.inbox.answer('first', {}).accepted, false);
  f.create('replacement', { supersedesId: 'second' });
  assert.equal(f.inbox.entries.get('second')!.reason, 'superseded');
  assert.equal(f.inbox.oldestPending()!.id, 'replacement');
  f.create('follow-a', { followUpTo: 'replacement' }); f.create('follow-b', { followUpTo: 'replacement' });
  assert.equal(f.inbox.entries.get('follow-a')!.state, 'withdrawn');
});

test('startup repairs a torn last line and restores pending.flag without losing valid history', t => {
  const f = fixture(t); f.create(); appendFileSync(f.inbox.file, '{"op":"tran');
  assert.equal(readInbox(f.dir).get('v-1').state, 'pending');
  unlinkSync(f.inbox.flag);
  const recovered = new VoiceInbox({ stateDir: f.dir, now: () => f.time });
  assert.equal(existsSync(recovered.flag), true);
  recovered.deliver('v-1', 'hc-send');
  assert.equal(readInbox(f.dir).get('v-1').state, 'delivered');
  appendFileSync(f.inbox.file, 'not-json\n');
  assert.throws(() => new VoiceInbox({ stateDir: f.dir }));
});

test('state IO rejects symlinks and insecure directory or file modes', t => {
  const f = fixture(t); f.create();
  chmodSync(f.inbox.file, 0o644); assert.throws(() => readInbox(f.dir));
  chmodSync(f.inbox.file, 0o600); chmodSync(f.dir, 0o755); assert.throws(() => readInbox(f.dir));
  chmodSync(f.dir, 0o700);
  const target = path.join(f.dir, 'target'); writeFileSync(target, 'untouched', { mode: 0o600 });
  unlinkSync(f.inbox.file); symlinkSync(target, f.inbox.file);
  assert.throws(() => readInbox(f.dir)); assert.throws(() => f.inbox.append({ op: 'create', id: 'bad' } as Parameters<VoiceInbox['append']>[0]));
  assert.equal(readFileSync(target, 'utf8'), 'untouched');
});

test('retention deletes transcripts and replies on compaction, independent of inbox TTL', t => {
  const f = fixture(t); f.create('old'); f.inbox.deliver('old', 'hc-send'); f.inbox.answer('old', { replyText: 'private old answer' });
  f.time += RETENTION_MS; f.create('new');
  assert.deepEqual(f.inbox.history().map(entry => entry.id), ['new']);
  f.inbox.compact(); const raw = readFileSync(f.inbox.file, 'utf8');
  assert.ok(!raw.includes('private old answer')); assert.equal(readInbox(f.dir).size, 1);
  f.time += RETENTION_MS; new VoiceInbox({ stateDir: f.dir, now: () => f.time });
  assert.equal(readFileSync(f.inbox.file, 'utf8'), '');
});

for (const state of ['pending', 'delivered', 'acked']) {
  test(`inbox-check derives ${state} expiry from stale crash timestamps without contacting the server`, async t => {
    const f = fixture(t); f.create();
    if (state !== 'pending') f.inbox.deliver('v-1', 'hook-inject', identity);
    if (state === 'acked') f.inbox.ack('v-1', identity);
    f.time += state === 'pending' ? 900_000 : 1_800_000;
    const result = await checkInbox(['v-1'], { env: f.env, now: () => f.time, fetchImpl: () => assert.fail('must not contact server') });
    assert.deepEqual(result, { code: 0, output: 'STATUS expired 1 User: fake request' });
  });
}

test('CLI reads status and transcript without a token, process tools, or a server and never acknowledges', async t => {
  const f = fixture(t); f.inbox.now = Date.now; f.create(); f.inbox.deliver('v-1', 'hc-send');
  unlinkSync(path.join(f.dir, 'hook-token'));
  const before = readFileSync(f.inbox.file, 'utf8');
  const result = spawnSync(process.execPath, [new URL('../bin/inbox-check.ts', import.meta.url).pathname, 'v-1'], {
    env: { ...process.env, ...f.env, PATH: '/missing-tools', PORT: 'invalid',
      CLAUDECODE: '1', HC_TERMINAL_ID: identity.terminalId, CLAUDE_CODE_SESSION_ID: identity.sessionId },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0); assert.match(result.stdout, /^STATUS delivered 1 User: fake request/);
  assert.equal(result.stderr, '');
  assert.equal(readFileSync(f.inbox.file, 'utf8'), before);
  assert.equal(f.inbox.entries.get('v-1')!.state, 'delivered');
});

test('recent defaults to five, caps at twenty and 8 KiB, and filters retained history', async t => {
  const f = fixture(t);
  for (let i = 0; i < 30; i++) f.create(`v-${i}`);
  const read = (args: string[]) => checkInbox(args, { env: f.env, now: () => f.time });
  assert.equal(JSON.parse((await read(['--recent'])).output).length, 5);
  assert.equal(JSON.parse((await read(['--recent', '999'])).output).length, 20);
  f.inbox.entries.get('v-29')!.transcript = 'x'.repeat(9000); f.inbox.compact();
  assert.ok(Buffer.byteLength((await read(['--recent', '20'])).output) <= 8192);
  f.time += RETENTION_MS; assert.deepEqual(JSON.parse((await read(['--recent'])).output), []);
});

test('delivery queue serializes hc and hook claims and leaves busy/blocked requests pending', async t => {
  const f = fixture(t); f.create(); let finish: ((result: TransportResult) => void) | undefined; const logs: RecordedEvent[] = [];
  const queue = new InboxDelivery({ inbox: f.inbox, now: () => f.time, log: entry => logs.push(entry),
    transport: { send: request => { assert.equal(request.retry, false); return new Promise<TransportResult>(resolve => { finish = resolve; }); } } });
  const poll = queue.poll(); assert.equal(queue.claim(identity), null);
  finish!({ status: 'busy' }); await poll;
  assert.equal(f.inbox.entries.get('v-1')!.state, 'pending'); assert.ok(existsSync(f.inbox.flag));
  assert.deepEqual(logs, [{ event: 'inbox.requeued', requestId: 'v-1', status: 'busy', reason: 'busy', hc: undefined }]);
  assert.ok(!JSON.stringify(logs).includes('fake request'));
  assert.equal(queue.claim(identity)!.id, 'v-1'); assert.equal(queue.claim(identity), null);
  queue.close();
});

test('fresh pending entries recover through hc polling; delivered entries never resend on restart', async t => {
  const f = fixture(t); f.create(); let calls = 0;
  const queue = new InboxDelivery({ inbox: new VoiceInbox({ stateDir: f.dir, now: () => f.time }),
    transport: { send: async () => { calls++; return { status: 'sent' }; } } });
  await queue.poll(); assert.equal(readInbox(f.dir).get('v-1').deliveryMethod, 'hc-send');
  await queue.poll(); assert.equal(calls, 1); queue.close();
});

test('read-only history and verification do not create missing state directories', async t => {
  const f = fixture(t), missing = path.join(f.dir, 'missing');
  assert.equal((await checkInbox(['--recent'], { env: { VOICE_STATE_DIR: missing } })).code, 1);
  assert.equal(existsSync(missing), false);
});

test('parent and subagent Bash share the same environment and can only read inbox status', async t => {
  const f = fixture(t); f.create();
  const parentEnv = { ...f.env, HC_TERMINAL_ID: identity.terminalId, CLAUDE_CODE_SESSION_ID: identity.sessionId,
    CLAUDECODE: '1', AI_AGENT: 'claude-code_fake_agent' };
  const subagentEnv = { ...parentEnv, CLAUDE_AGENT_ID: 'subagent-1', CLAUDE_CODE_SUBAGENT: '1' };
  const before = readFileSync(f.inbox.file, 'utf8');
  for (const [caller, env] of [['parent', parentEnv], ['subagent', subagentEnv]] as [string, NodeJS.ProcessEnv][]) {
    assert.deepEqual(await checkInbox(['v-1'], { env, now: () => f.time }),
      { code: 0, output: 'STATUS pending 1 User: fake request' }, caller);
    assert.deepEqual(await checkInbox(['v-1', '--ack'], { env, now: () => f.time }),
      { code: 1, output: 'STATUS unavailable' }, caller);
  }
  assert.equal(readFileSync(f.inbox.file, 'utf8'), before);
  assert.equal(f.inbox.oldestPending()!.id, 'v-1');
});

test('a forged next ID or even a known pending ID cannot ack or stall the real queued request', async t => {
  const f = fixture(t);
  const bridge = new VoiceBridge({ sessionId: 'fake-live', sendSideband: () => {}, sendToOrchestrator: () => {} });
  const guessed = 'v-fake-live-1';
  const realId = bridge.nextId(); assert.notEqual(realId, guessed);
  f.create(realId);
  const options = { env: f.env, now: () => f.time };
  assert.deepEqual(await checkInbox([guessed], options), { code: 1, output: 'STATUS unknown' });
  assert.deepEqual(await checkInbox([realId], options), { code: 0, output: 'STATUS pending 1 User: fake request' });
  assert.equal(f.inbox.ack(realId, identity).valid, false);
  assert.equal(f.inbox.entries.get(realId)!.state, 'pending');
  assert.equal(f.inbox.oldestPending()!.id, realId); assert.ok(existsSync(f.inbox.flag));
  const queue = new InboxDelivery({ inbox: f.inbox, transport: {} as InboxDeliveryOptions['transport'] });
  assert.equal(queue.claim(identity)!.id, realId);
  assert.equal(f.inbox.ack(realId, identity).valid, true); queue.close();
});

test('hc request is marked delivered before typing, so an immediate real check can ack it', async t => {
  const f = fixture(t); f.create();
  const transport = new OrchestratorTransport({ execFileImpl: (bin, args, options, callback) => {
    if (args[0] === 'get') callback(null, JSON.stringify({ state: 'live', status: { app: 'claude-code', state: 'idle' } }), '');
    else {
      assert.equal(f.inbox.entries.get('v-1')!.state, 'delivered');
      assert.equal(f.inbox.ack('v-1', identity).valid, true);
      callback(null, '{"turn":1}', '');
    }
  } });
  const queue = new InboxDelivery({ inbox: f.inbox, transport });
  await queue.poll(); assert.equal(f.inbox.entries.get('v-1')!.state, 'acked'); queue.close();
});

for (const outcome of ['sent', 'unconfirmed']) {
  test(`a hook ack before hc returns ${outcome} speaks nothing and delivers once`, async t => {
    const f = fixture(t), events: BridgeAppendEvent[] = [], logs: RecordedEvent[] = [], delivered: [string, string | undefined][] = [];
    let sends = 0, finishSend: (() => void) | null | undefined, completion!: ReturnType<InboxDelivery['send']>;
    const transport = new OrchestratorTransport({ execFileImpl(bin, args, options, callback) {
      if (args[0] === 'get') callback(null, JSON.stringify({ state: 'live', status: { app: 'claude-code', state: 'idle' } }), '');
      else {
        sends++;
        finishSend = () => outcome === 'sent' ? callback(null, '{"turn":1}', '')
          : callback(Object.assign(new Error('fake send timeout'), { code: 'ETIMEDOUT', killed: true }), '', 'send timed out');
      }
    } });
    const queue = new InboxDelivery({ inbox: f.inbox, transport,
      onDelivered: (entry, state) => { delivered.push([entry.id, state]); bridge.markSent(bridge.inFlight, state); } });
    const bridge = new VoiceBridge({ sessionId: 'fake-live', sendSideband: (event: BridgeAppendEvent) => events.push(event),
      createRequest: (request: StoredRequest) => f.inbox.create(request), log: (event: RecordedEvent) => logs.push(event),
      sendToOrchestrator: (request: Parameters<InboxDelivery['send']>[0]) => (completion = queue.send(request)) });
    t.after(() => { finishSend?.(); queue.close(); bridge.onSidebandEvent({ type: 'session.closed' }); });
    bridge.start({ requestId: 'v-fast-ack', delegationId: 'fake-delegation', promptText: 'User: fake request' } as Parameters<VoiceBridge['start']>[0]);
    await new Promise(setImmediate);
    assert.equal(typeof finishSend, 'function');
    assert.equal(f.inbox.entries.get('v-fast-ack')!.state, 'delivered');
    assert.equal(bridge.inFlight!.sending, true); assert.deepEqual(events, []);
    assert.equal(queue.ack('v-fast-ack', { ...identity, hookEvent: 'UserPromptSubmit' }).valid, true);
    assert.equal((await completion).status, 'sent');
    assert.equal(bridge.inFlight!.sent, true); assert.deepEqual(events, []);
    assert.deepEqual(delivered, [['v-fast-ack', 'idle']]);
    finishSend!(); finishSend = null;
    await new Promise(setImmediate);
    assert.equal(queue.ack('v-fast-ack', identity).valid, true);
    await queue.poll();
    assert.equal(f.inbox.entries.get('v-fast-ack')!.state, 'acked');
    assert.equal(sends, 1); assert.equal(delivered.length, 1);
    assert.equal(logs.filter(event => event.event === 'sent').length, 1);
    assert.deepEqual(events, []);
  });
}

test('a pre-send timeout requeues without typing or withdrawing and can later deliver', async t => {
  let time = 100_000, gets = 0, sends = 0, completion!: ReturnType<InboxDelivery['send']>;
  t.mock.method(Date, 'now', () => time);
  const f = fixture(t), events: BridgeAppendEvent[] = [], logs: RecordedEvent[] = [];
  const transport = new OrchestratorTransport({ execFileImpl(bin, args, options, callback) {
    if (args[0] === 'get' && ++gets === 1) {
      time += 5001;
      callback(Object.assign(new Error('fake pre-send timeout'), { code: 'ETIMEDOUT', killed: true }), '', 'get timed out');
    } else if (args[0] === 'get') callback(null, JSON.stringify({ state: 'live', status: { app: 'claude-code', state: 'idle' } }), '');
    else { sends++; callback(null, '{"turn":1}', ''); }
  } });
  const queue = new InboxDelivery({ inbox: f.inbox, transport, log: (event: RecordedEvent) => logs.push(event) });
  const bridge = new VoiceBridge({ sessionId: 'fake-live', now: () => time,
    createRequest: (request: StoredRequest) => f.inbox.create(request), sendSideband: (event: BridgeAppendEvent) => events.push(event),
    log: (event: RecordedEvent) => logs.push(event), sendToOrchestrator: (request: Parameters<InboxDelivery['send']>[0]) => (completion = queue.send(request)) });
  t.after(() => { queue.close(); bridge.onSidebandEvent({ type: 'session.closed' }); });
  bridge.start({ requestId: 'v-presend', delegationId: 'fake-delegation', promptText: 'User: fake request' } as Parameters<VoiceBridge['start']>[0]);
  const result = await completion;
  await Promise.resolve();
  assert.equal(result.status, 'busy'); assert.equal(result.reason, 'presend_timeout');
  assert.equal(sends, 0); assert.equal(f.inbox.entries.get('v-presend')!.state, 'pending');
  assert.ok(existsSync(f.inbox.flag)); assert.equal(f.inbox.oldestPending()!.id, 'v-presend');
  assert.equal(bridge.inFlight!.sent, false); assert.equal(bridge.inFlight!.sending, false);
  assert.equal(logs.filter(event => event.event === 'inbox.requeued' && event.reason === 'presend_timeout').length, 1);
  assert.equal((logs.find(event => event.event === 'inbox.requeued')!.hc)!.command, 'get');
  assert.ok(!logs.some(event => event.event === 'delivery_failed' || event.event === 'inbox.withdrawn'));
  assert.ok(!events.some(event => /Got it|couldn't/.test(event.content!)));
  await queue.poll();
  assert.equal((await result.completion)!.status, 'sent');
  await Promise.resolve();
  assert.equal(bridge.inFlight!.sent, true); assert.equal(sends, 1);
  assert.equal(f.inbox.entries.get('v-presend')!.state, 'delivered');
});

test('a refused hc status race restores pending and never leaves the FIFO queue stuck', async t => {
  const f = fixture(t), logs: RecordedEvent[] = []; f.create();
  const transport = new OrchestratorTransport({ execFileImpl: (bin, args, options, callback) => {
    if (args[0] === 'get') callback(null, JSON.stringify({ state: 'live', status: { app: 'claude-code', state: 'idle' } }), '');
    else callback(Object.assign(new Error('fake status race'), { code: 10 }), '', '{"error":{"kind":"status_mismatch"}}');
  } });
  const queue = new InboxDelivery({ inbox: f.inbox, transport, log: (event: RecordedEvent) => logs.push(event) });
  await queue.poll(); assert.equal(f.inbox.entries.get('v-1')!.state, 'pending');
  assert.equal(logs[0].event, 'inbox.requeued'); assert.equal(logs[0].reason, 'status_mismatch');
  assert.equal(logs[0].hc!.exitCode, 10); assert.ok(Number.isInteger(logs[0].hc!.elapsedMs));
  assert.equal(logs[0].hc!.stderrFirstLine, '{"error":{"kind":"status_mismatch"}}');
  assert.equal(f.inbox.ack('v-1', identity).valid, false); assert.ok(existsSync(f.inbox.flag));
  assert.equal(queue.claim(identity)!.id, 'v-1'); queue.close();
});

test('failed pre-send inbox persistence prevents hc terminal input', async t => {
  const f = fixture(t); f.create(); let sends = 0;
  const transport = new OrchestratorTransport({ execFileImpl: (bin, args, options, callback) => {
    if (args[0] === 'get') callback(null, JSON.stringify({ state: 'live', status: { app: 'claude-code', state: 'idle' } }), '');
    else { sends++; callback(null, '{"turn":1}', ''); }
  } });
  f.inbox.deliver = () => { throw new Error('fake unavailable storage'); };
  const queue = new InboxDelivery({ inbox: f.inbox, transport });
  await queue.poll(); assert.equal(sends, 0); queue.close();
});

test('hook claim reports idle for Stop hooks and working for PostToolUse hooks', t => {
  const f = fixture(t); f.create('v-stop'); f.create('v-tool'); f.create('v-fail');
  const delivered: [string, string | undefined][] = [];
  const queue = new InboxDelivery({ inbox: f.inbox, transport: {} as InboxDeliveryOptions['transport'], onDelivered: (entry, state) => delivered.push([entry.id, state]) });
  assert.equal(queue.claim({ ...identity, hookEvent: 'Stop' })!.id, 'v-stop');
  f.inbox.answer('v-stop', { replyText: 'ok' });
  assert.equal(queue.claim({ ...identity, hookEvent: 'PostToolUse' })!.id, 'v-tool');
  f.inbox.answer('v-tool', { replyText: 'ok' });
  assert.equal(queue.claim({ ...identity, hookEvent: 'PostToolUseFailure' })!.id, 'v-fail');
  assert.deepEqual(delivered, [['v-stop', 'idle'], ['v-tool', 'working'], ['v-fail', 'working']]);
  queue.close();
});

for (const sendMs of [4000, 10_000]) {
  test(`a slow ${sendMs} ms hook-idle send gets its own budget and never speaks failure`, async t => {
    let time = 100_000, sends = 0;
    t.mock.method(Date, 'now', () => time);
    const f = fixture(t), events: BridgeAppendEvent[] = [], logs: RecordedEvent[] = [], budgets: [string, number][] = [];
    const transport = new OrchestratorTransport({ screenStabilityMs: 0, isHookIdle: () => true,
      execFileImpl(bin, args, options, callback) {
        budgets.push([args[0], options.timeout]);
        if (args[0] === 'get') {
          time += 800;
          callback(null, JSON.stringify({ state: 'live', status: { app: 'claude-code', state: 'working' } }), '');
        } else if (args[0] === 'read') { time += 400; callback(null, 'stable idle screen', ''); }
        else { sends++; time += sendMs; callback(null, '{"turn":1}', ''); }
      } });
    const queue = new InboxDelivery({ inbox: f.inbox, transport });
    let completion!: ReturnType<InboxDelivery['send']>;
    const bridge = new VoiceBridge({ sessionId: 'fake-live', now: () => time,
      createRequest: (request: StoredRequest) => f.inbox.create(request), sendSideband: (event: BridgeAppendEvent) => events.push(event),
      log: (event: RecordedEvent) => logs.push(event), sendToOrchestrator: (request: Parameters<InboxDelivery['send']>[0]) => (completion = queue.send(request)) });
    t.after(() => { queue.close(); bridge.onSidebandEvent({ type: 'session.closed' }); });
    bridge.start({ requestId: 'v-slow', delegationId: 'fake-delegation', promptText: 'User: fake request' } as Parameters<VoiceBridge['start']>[0]);
    assert.equal((await completion)!.status, 'sent');
    await Promise.resolve();
    assert.deepEqual(budgets.map(([command]) => command), ['get', 'read', 'read', 'send']);
    assert.ok(budgets.slice(0, 3).every(([, budget]) => budget > 0 && budget <= 5000));
    assert.equal(budgets.at(-1)![1], 15_000);
    assert.equal(f.inbox.entries.get('v-slow')!.state, 'delivered');
    assert.equal(bridge.inFlight!.sent, true);
    assert.ok(!events.some(event => /couldn't reach/.test(event.content!)));
    assert.ok(!logs.some(event => event.event === 'delivery_failed'));
    await queue.poll(); assert.equal(sends, 1);
  });
}

function unconfirmedFixture(t: TestContext, { earlyAck = false } = {}) {
  const f = fixture(t), events: BridgeAppendEvent[] = [], logs: RecordedEvent[] = [], timers = new Map<unknown, MockTimer>();
  let sends = 0, completion!: ReturnType<InboxDelivery['send']>, queue: InboxDelivery, bridgeTime = Date.now();
  const transport = new OrchestratorTransport({ execFileImpl(bin, args, options, callback) {
    if (args[0] === 'get') callback(null, JSON.stringify({ state: 'live', status: { app: 'claude-code', state: 'idle' } }), '');
    else {
      sends++;
      if (earlyAck) assert.equal(queue.ack('v-unconfirmed', identity).valid, true);
      callback(Object.assign(new Error('fake send timeout'), { code: 'ETIMEDOUT', killed: true }), '',
        'send timed out\nadditional diagnostic details');
    }
  } });
  queue = new InboxDelivery({ inbox: f.inbox, transport, log: (event: RecordedEvent) => logs.push(event),
    setTimer(fn, ms) { const timer = { fn, ms }; timers.set(timer, timer); return timer as unknown as TimerHandle; },
    clearTimer(timer) { timers.delete(timer); } });
  const bridge = new VoiceBridge({ sessionId: 'fake-live', now: () => bridgeTime, sendSideband: (event: BridgeAppendEvent) => events.push(event),
    createRequest: (request: StoredRequest) => f.inbox.create(request), log: (event: RecordedEvent) => logs.push(event),
    sendToOrchestrator: (request: Parameters<InboxDelivery['send']>[0]) => (completion = queue.send(request)) });
  t.after(() => { queue.close(); bridge.onSidebandEvent({ type: 'session.closed' }); });
  bridge.start({ requestId: 'v-unconfirmed', delegationId: 'fake-delegation', promptText: 'User: fake request' } as Parameters<VoiceBridge['start']>[0]);
  return { ...f, queue, bridge, events, logs, timers, completion, advanceBridge: (ms: number) => { bridgeTime += ms; }, get sends() { return sends; } };
}

test('a timed-out send waits for an exact hook ack, delivers once, and never resends', async t => {
  const f = unconfirmedFixture(t);
  await new Promise(setImmediate);
  assert.equal(f.inbox.entries.get('v-unconfirmed')!.state, 'delivered');
  assert.equal(f.timers.size, 1); assert.equal([...f.timers.values()][0].ms, 15_000);
  assert.equal(f.queue.ack('v-other', identity).valid, false);
  assert.equal(f.queue.ack('v-unconfirmed', {}).valid, false);
  assert.equal(f.queue.claim(identity), null);
  await f.queue.poll(); assert.equal(f.sends, 1);
  assert.ok(!f.logs.some(event => event.event === 'delivery_failed'));
  assert.equal(f.queue.ack('v-unconfirmed', identity).valid, true);
  assert.equal((await f.completion).status, 'sent');
  await Promise.resolve();
  assert.equal(f.inbox.entries.get('v-unconfirmed')!.state, 'acked');
  assert.equal(f.bridge.inFlight!.sent, true); assert.equal(f.timers.size, 0);
  assert.equal(f.queue.ack('v-unconfirmed', identity).valid, true);
  await f.queue.poll(); assert.equal(f.sends, 1);
  assert.ok(!f.events.some(event => /Got it|couldn't/.test(event.content!)));
  assert.ok(!f.logs.some(event => event.event === 'delivery_failed' || event.event === 'inbox.withdrawn'));
});

test('a hook ack arriving before the timed-out hc callback already proves delivery', async t => {
  const f = unconfirmedFixture(t, { earlyAck: true });
  assert.equal((await f.completion).status, 'sent');
  await new Promise(setImmediate);
  assert.equal(f.inbox.entries.get('v-unconfirmed')!.state, 'acked');
  assert.equal(f.timers.size, 0); assert.equal(f.sends, 1);
  assert.ok(!f.logs.some(event => event.event === 'delivery_failed' || event.event === 'inbox.withdrawn'));
  assert.deepEqual(f.events, []);
});

test('an ack recorded during confirmation is accepted silently when the wait finishes', async t => {
  const f = unconfirmedFixture(t);
  await new Promise(setImmediate);
  assert.equal(f.inbox.ack('v-unconfirmed', identity).valid, true);
  [...f.timers.values()][0].fn();
  assert.equal((await f.completion).status, 'sent');
  await Promise.resolve();
  assert.equal(f.bridge.inFlight!.sent, true); assert.equal(f.sends, 1);
  assert.equal(f.events.length, 1); assert.equal(f.events[0].content, 'Still trying to confirm your request.');
});

test('a timed-out send with no ack fails once after 15 seconds and logs the reason and hc diagnostics', async t => {
  const f = unconfirmedFixture(t);
  await new Promise(setImmediate);
  assert.equal(f.inbox.entries.get('v-unconfirmed')!.state, 'delivered');
  assert.ok(!f.logs.some(event => event.event === 'delivery_failed'));
  const timer = [...f.timers.values()][0]; assert.equal(timer.ms, 15_000); f.advanceBridge(15_000); timer.fn();
  assert.equal((await f.completion).reason, 'send_timeout');
  await Promise.resolve();
  const entry = f.inbox.entries.get('v-unconfirmed');
  assert.equal(entry!.state, 'withdrawn'); assert.equal(entry!.reason, 'send_timeout');
  const withdrawn = f.logs.filter(event => event.event === 'inbox.withdrawn');
  assert.equal(withdrawn.length, 1); assert.equal(withdrawn[0].reason, 'send_timeout');
  assert.equal(withdrawn[0].hc!.exitCode, null); assert.equal(withdrawn[0].hc!.errorCode, 'ETIMEDOUT');
  assert.ok(Number.isInteger(withdrawn[0].hc!.elapsedMs));
  assert.equal(withdrawn[0].hc!.stderrFirstLine, 'send timed out');
  const failures = f.logs.filter(event => event.event === 'delivery_failed');
  assert.equal(failures.length, 1); assert.equal(failures[0].reason, 'send_timeout');
  assert.equal(f.events.filter(event => event.content === "I couldn't confirm delivery. Check the terminal.").length, 1);
  assert.ok(!f.events.some(event => /couldn't reach/.test(event.content!)));
  assert.equal(f.queue.ack(entry!.id, identity).valid, false);
  await f.queue.poll(); assert.equal(f.sends, 1); assert.equal(f.timers.size, 0);
});

test('closing during ack confirmation cancels the wait without withdrawing or resending', async t => {
  const f = unconfirmedFixture(t);
  await new Promise(setImmediate); f.queue.close();
  assert.equal((await f.completion).reason, 'closed');
  await new Promise(setImmediate);
  assert.equal(f.timers.size, 0); assert.equal(f.sends, 1);
  assert.equal(f.inbox.entries.get('v-unconfirmed')!.state, 'delivered');
  assert.ok(!f.logs.some(event => event.event === 'inbox.withdrawn'));
});

test('pending TTL snapshots survive reload and inbox compaction/restart', t => {
  const f = fixture(t);
  const old = validateSettings({ pendingTtlMs: 60000 }), next = validateSettings({ pendingTtlMs: 120000 });
  f.create('v-old-settings', { settings: old }); f.create('v-new-settings', { settings: next });
  f.inbox.compact();
  const restored = new VoiceInbox({ stateDir: f.dir, now: () => f.time, pendingTtlMs: 3600000 });
  f.time += 60000; restored.expire();
  assert.equal(restored.entries.get('v-old-settings')!.state, 'expired');
  assert.equal(restored.entries.get('v-new-settings')!.state, 'pending');
  f.time += 60000; restored.expire(); assert.equal(restored.entries.get('v-new-settings')!.state, 'expired');
});

test('an unconfirmed delivery uses its captured ack budget after settings change', async t => {
  const f = fixture(t);
  const captured = validateSettings({ ackWaitMs: 5000 });
  let current = captured, timer: MockTimer | undefined;
  f.create('v-ack-settings', { settings: captured });
  const queue = new InboxDelivery({ inbox: f.inbox, getSettings: () => current,
    setTimer: (fn, ms) => { timer = { fn, ms }; return 1; }, clearTimer: () => {},
    transport: { send: async request => {
      current = DEFAULT_SETTINGS;
      assert.equal((request.settings as { ackWaitMs: number }).ackWaitMs, 5000);
      request.onProgress!({ phase: 'sending' });
      return { status: 'unconfirmed', reason: 'send_timeout' };
    } },
  });
  const completion = queue.poll(); await Promise.resolve();
  assert.equal(timer!.ms, 5000); timer!.fn(); await completion;
  assert.equal(f.inbox.entries.get('v-ack-settings')!.state, 'withdrawn'); queue.close();
});

test('inbox-check reads pending TTL from settings and falls back to defaults without using the removed env var', async t => {
  const f = fixture(t); f.create(); f.time += 60000;
  const env = { ...f.env, VOICE_INBOX_PENDING_TTL_MS: '1' };
  const status = async () => (await checkInbox(['v-1'], { env, now: () => f.time })).output;
  assert.match(await status(), /^STATUS pending/);
  writeFileSync(f.env.VOICE_SETTINGS_PATH, '{"pendingTtlMs":60000}', { mode: 0o600 });
  assert.match(await status(), /^STATUS expired/);
  for (const content of ['{invalid', '{"pendingTtlMs":1}', '{"requestTimeoutMs":35000}']) {
    writeFileSync(f.env.VOICE_SETTINGS_PATH, content);
    assert.match(await status(), /^STATUS pending/);
  }
  writeFileSync(f.env.VOICE_SETTINGS_PATH, '{"pendingTtlMs":60000}'); chmodSync(f.env.VOICE_SETTINGS_PATH, 0o644);
  assert.match(await status(), /^STATUS pending/);
  chmodSync(f.env.VOICE_SETTINGS_PATH, 0o600);
  f.create('v-captured', { settings: validateSettings({ pendingTtlMs: 120000 }) });
  f.time += 60000;
  assert.match((await checkInbox(['v-captured'], { env, now: () => f.time })).output, /^STATUS pending/);
  const recent = JSON.parse((await checkInbox(['--recent'], { env, now: () => f.time })).output);
  assert.equal(recent.find((entry: { id: string; state: string }) => entry.id === 'v-captured').state, 'pending');
});

test('request trace context survives delivery requeue, disk recovery, compaction and acknowledgement', t => {
  const f = fixture(t);
  const context = { traceparent: `00-${'a'.repeat(32)}-${'b'.repeat(16)}-01`, correlation_id: 'v-1' };
  f.create('v-1', context);
  f.inbox.deliver('v-1', 'hc-send');
  assert.equal(f.inbox.requeue('v-1')!.state, 'pending');
  const recovered = new VoiceInbox({ stateDir: f.dir, now: () => f.time });
  recovered.compact();
  for (const entry of [recovered.oldestPending(), readInbox(f.dir).get('v-1')]) {
    assert.equal(entry.traceparent, context.traceparent);
    assert.equal(entry.correlation_id, context.correlation_id);
  }
  recovered.deliver('v-1', 'hook-inject', identity);
  recovered.ack('v-1', identity);
  assert.equal(readInbox(f.dir).get('v-1').traceparent, context.traceparent);
  assert.equal(readInbox(f.dir).get('v-1').orchSessionId, identity.sessionId);
});

test('reply outbox states survive compaction and restart while staying compatible with inbox-check', async t => {
  const f = fixture(t);
  f.create('v-spoken', { sessionId: 'sess-1' });
  f.inbox.deliver('v-spoken', 'hc-send');
  f.inbox.answer('v-spoken', { replyText: 'Spoken reply.', spokenText: 'Spoken reply.', replySpoken: false, late: false });
  assert.equal(f.inbox.entries.get('v-spoken')!.replyState, 'queued');
  assert.equal(f.inbox.entries.get('v-spoken')!.replyPriority, 'normal');
  assert.equal(f.inbox.entries.get('v-spoken')!.replyQueuedAtMs, 1000);
  f.inbox.markReplyState('v-spoken', 'draining');
  f.time += 500;
  f.inbox.markReplyState('v-spoken', 'spoken');
  assert.equal(f.inbox.entries.get('v-spoken')!.replySpoken, true);
  assert.equal(f.inbox.entries.get('v-spoken')!.replySpokenAtMs, 1500);

  f.create('v-withdrawn', { sessionId: 'sess-1' });
  f.inbox.deliver('v-withdrawn', 'hc-send');
  f.inbox.answer('v-withdrawn', { replyText: 'Never speak.', spokenText: 'Never speak.', replySpoken: false, late: false });
  f.inbox.markReplyState('v-withdrawn', 'withdrawn');

  f.create('v-normal', { sessionId: 'sess-1' });
  f.inbox.deliver('v-normal', 'hc-send');
  f.inbox.answer('v-normal', { replyText: 'Normal unread.', spokenText: 'Normal unread.', replySpoken: false, late: false });

  f.create('v-urgent', { sessionId: 'sess-1' });
  f.inbox.deliver('v-urgent', 'hc-send');
  f.inbox.answer('v-urgent', { replyText: 'Urgent error.', spokenText: 'Urgent error.', replySpoken: false, late: true, failed: true });

  f.create('v-current', { sessionId: 'sess-2' });
  f.inbox.deliver('v-current', 'hc-send');
  f.inbox.answer('v-current', { replyText: 'Current session.', spokenText: 'Current session.', replySpoken: false, late: false });

  f.create('v-pending', { sessionId: 'sess-2' });
  assert.equal(f.inbox.markReplyState('v-pending', 'spoken'), null);
  assert.equal(f.inbox.markReplyState('v-missing', 'spoken'), null);

  f.inbox.compact();
  const restored = new VoiceInbox({ stateDir: f.dir, now: () => f.time });
  assert.equal(restored.entries.get('v-spoken')!.replyState, 'spoken');
  assert.equal(restored.entries.get('v-spoken')!.replySpoken, true);
  assert.equal(restored.entries.get('v-withdrawn')!.replyState, 'withdrawn');
  assert.equal(restored.entries.get('v-urgent')!.replyPriority, 'urgent');

  assert.deepEqual(restored.queuedReplies('sess-1').map(e => e.id), ['v-urgent', 'v-normal']);
  assert.deepEqual(restored.queuedReplies('sess-2').map(e => e.id), ['v-current']);

  const prior = restored.unspokenPriorReplies('sess-2', 5);
  assert.deepEqual(prior.map(e => e.id), ['v-normal', 'v-urgent']);
  restored.markReplyState('v-normal', 'surfaced_silent');
  assert.equal(restored.entries.get('v-normal')!.lateSurfacedAtMs, f.time);
  assert.deepEqual(restored.unspokenPriorReplies('sess-2', 5).map(e => e.id), ['v-urgent']);

  const status = await checkInbox(['v-normal'], { env: f.env, now: () => f.time });
  assert.match(status.output, /^STATUS answered /);
});


test('delivery sends a short typed preview and preserves the complete authoritative transcript', async t => {
  const f = fixture(t), requests: TransportRequest[] = [];
  const transcript = 'User: original request ' + 'context '.repeat(180) + 'FULL TRANSCRIPT END';
  const queue = new InboxDelivery({ inbox: f.inbox, now: () => f.time,
    transport: { send: async request => { requests.push(request); return { status: 'sent' }; } } });
  t.after(() => queue.close());
  for (const [id, fields] of [['v-long', {}], ['v-followup', { followUpTo: 'v-parent' }], ['v-supersedes', { supersedesId: 'v-old' }]] as [string, { followUpTo?: string; supersedesId?: string }][]) {
    f.create(id, { transcript, ...fields }); await queue.poll();
    const request = requests.at(-1), prefix = `[voice:${id}] `;
    assert.ok(request!.text.startsWith(prefix)); assert.ok(request!.text.length <= prefix.length + 300);
    assert.ok(request!.text.length < 413); assert.ok(request!.text.includes('User: original request'));
    assert.ok(!request!.text.includes('FULL TRANSCRIPT END'));
    if (fields.followUpTo) assert.ok(request!.text.includes('Follow-up to v-parent'));
    if (fields.supersedesId) assert.ok(request!.text.includes('Supersedes v-old'));
    assert.equal(readInbox(f.dir).get(id).transcript, transcript);
    f.inbox.answer(id, {});
  }
});

test('delivery withdraws on unexpected transport rejection while open, and preserves pending entry when closed', async t => {
  const f = fixture(t);
  f.create('v-throw', { transcript: 'User: throw test' });
  const openQueue = new InboxDelivery({
    inbox: f.inbox,
    now: () => f.time,
    transport: { send: async () => { throw new Error('transport exploded'); } },
  });
  t.after(() => openQueue.close());
  const failedResult = await openQueue.send({ requestId: 'v-throw' } as Parameters<InboxDelivery['send']>[0]);
  assert.equal(failedResult.status, 'error');
  assert.equal(failedResult.reason, 'delivery_failed');
  assert.equal(readInbox(f.dir).get('v-throw').state, 'withdrawn');
  assert.equal(readInbox(f.dir).get('v-throw').reason, 'delivery_failed');

  f.create('v-close-race', { transcript: 'User: close race' });
  let rejectSend: ((error: Error) => void) | undefined;
  const racingQueue = new InboxDelivery({
    inbox: f.inbox,
    now: () => f.time,
    transport: { send: () => new Promise((_resolve, reject) => { rejectSend = reject; }) },
  });
  const pendingPoll = racingQueue.poll();
  racingQueue.close();
  rejectSend!(new Error('aborted during close'));
  await pendingPoll;
  assert.equal(readInbox(f.dir).get('v-close-race').state, 'pending');
});
