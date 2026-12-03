import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OrchestratorTransport, sanitizeHcStderr } from '../src/orchestrator-transport.mjs';

const fakeToken = 'obviously-fake-hc-token-not-a-credential';
const request = { requestId: 'test-1', text: '[voice:test-1] hello\n$(must-not-run); "quoted"' };
function hcStub(handler) {
  const calls = [];
  const execFileImpl = (file, args, options, callback) => {
    calls.push({ file, args, options });
    const result = handler?.(args, calls) ?? (args[0] === 'get'
      ? { state: 'live', status: { app: 'claude-code', state: 'idle' } }
      : { started: true, status: 'working', turn: 1 });
    callback(result.error ? new Error(fakeToken) : null, JSON.stringify(result), '');
  };
  return { calls, execFileImpl };
}

test('hc is the only backend and idle delivery uses execFile arguments without a shell', async () => {
  const hc = hcStub();
  const transport = new OrchestratorTransport({ ...hc, hcBin: '/fake/hc' });
  assert.deepEqual(await transport.send(request), { status: 'sent', transport: 'hc-send' });
  assert.deepEqual(hc.calls.map(call => call.args), [
    ['get', 'orch', '--json'], ['send', 'orch', '--if', 'idle', '--json', request.text],
  ]);
  for (const call of hc.calls) { assert.equal(call.file, '/fake/hc'); assert.equal(call.options.shell, false); }
});

test('a refused send waits through working and only delivers once it is idle', async () => {
  let gets = 0, sends = 0;
  const hc = hcStub(args => {
    if (args[0] === 'get') return { state: 'live', status: { app: 'claude-code', state: ++gets === 2 ? 'working' : 'idle' } };
    return ++sends === 1 ? { error: { kind: 'status_mismatch' } } : { turn: 2, started: false };
  });
  const transport = new OrchestratorTransport({ ...hc, retryMs: 5, requestTimeoutMs: 1000 });
  const result = await transport.send(request); assert.equal(result.status, 'busy');
  assert.equal((await transport.send(request)).completion, result.completion);
  assert.deepEqual(await result.completion, { status: 'sent', transport: 'hc-send' });
  assert.equal(gets, 3); assert.equal(sends, 2); assert.equal(transport.pending.size, 0);
  assert.ok(hc.calls.every(call => call.args[0] !== 'send' || !call.args.includes('working')));
});

test('working Claude Code is never typed into, and cancelling its wait submits nothing', async () => {
  const hc = hcStub(() => ({ state: 'live', status: { app: 'claude-code', state: 'working' } }));
  const transport = new OrchestratorTransport({ ...hc, retryMs: 5 });
  const result = await transport.send(request); assert.equal(result.status, 'busy');
  transport.close(); assert.equal((await result.completion).status, 'error');
  assert.deepEqual(hc.calls.map(call => call.args), [['get', 'orch', '--json']]);
});

test('done is deliverable and omits unsupported --if done without forcing input', async () => {
  const hc = hcStub(args => args[0] === 'get'
    ? { state: 'live', status: { app: 'claude-code', state: 'done' } }
    : { turn: 4, started: true });
  const transport = new OrchestratorTransport({ ...hc, terminal: 'mock-only-target' });
  assert.deepEqual(await transport.send(request), { status: 'sent', transport: 'hc-send' });
  assert.deepEqual(hc.calls.map(call => call.args), [
    ['get', 'mock-only-target', '--json'], ['send', 'mock-only-target', '--json', request.text],
  ]);
  assert.ok(hc.calls.every(call => call.options.shell === false && !call.args.includes('--force')));
  assert.equal(transport.pending.size, 0);
});

test('hc status_mismatch is safely retried; a delivered started:false is never resent', async () => {
  let sends = 0;
  const hc = hcStub(args => args[0] === 'get' ? { state: 'live', status: { app: 'claude-code', state: 'idle' } }
    : (++sends === 1 ? { error: { kind: 'status_mismatch' } } : { turn: 3, started: false }));
  const transport = new OrchestratorTransport({ ...hc, retryMs: 5 });
  const result = await transport.send(request);
  assert.equal(result.status, 'busy');
  assert.equal((await result.completion).status, 'sent');
  assert.equal(sends, 2); assert.equal(transport.pending.size, 0);
});

test('busy retries abort on supersede and are limited by the request timeout', async () => {
  for (const abort of [true, false]) {
    const hc = hcStub(args => args[0] === 'get' ? { state: 'live', status: { app: 'claude-code', state: 'idle' } } : { error: { kind: 'status_mismatch' } });
    const controller = new AbortController();
    const transport = new OrchestratorTransport({ ...hc, retryMs: 5, requestTimeoutMs: 25 });
    const result = await transport.send({ ...request, signal: controller.signal });
    if (abort) controller.abort();
    assert.equal((await result.completion).status, 'error');
    assert.equal(transport.pending.size, 0);
    if (abort) assert.equal(hc.calls.length, 2);
    assert.ok(hc.calls.every(call => !call.args.includes('--force')));
  }
});

test('blocked/wrong/finished hc targets never receive text', async () => {
  for (const info of [{ state: 'finished' }, { state: 'live', status: { app: 'shell', state: 'idle' } },
    { state: 'live', status: { app: 'claude-code', state: 'blocked' } }]) {
    const hc = hcStub(() => info);
    const transport = new OrchestratorTransport({ ...hc });
    const result = await transport.send(request);
    assert.equal(result.status, info.status?.state === 'blocked' ? 'blocked' : 'error');
    transport.close(); if (result.completion) await result.completion;
    assert.equal(hc.calls.length, 1);
  }
});

test('pre-aborted requests never invoke hc', async () => {
  const hc = hcStub(); const controller = new AbortController(); controller.abort();
  const transport = new OrchestratorTransport({ ...hc });
  assert.equal((await transport.send({ ...request, signal: controller.signal })).status, 'error');
  assert.equal(hc.calls.length, 0);
});

test('busy exit 10 on stderr is retried even when stdout contains only whitespace', async () => {
  let gets = 0, sends = 0;
  const transport = new OrchestratorTransport({ terminal: 'mock-only-target', retryMs: 5,
    execFileImpl(file, args, options, callback) {
      if (args[0] === 'get') {
        gets++;
        callback(null, JSON.stringify({ state: 'live', status: { app: 'claude-code', state: 'idle' } }), '');
      } else if (++sends < 3) {
        callback(Object.assign(new Error(fakeToken), { code: 10 }), ' \n', sends === 1 ? 'fixture busy refusal'
          : JSON.stringify({ error: { kind: 'status_mismatch', message: 'expected idle, found working' } }));
      } else callback(null, JSON.stringify({ turn: 2, started: true }), '');
    } });
  const result = await transport.send(request);
  assert.equal(result.status, 'busy');
  assert.equal((await result.completion).status, 'sent');
  assert.equal(gets, 3); assert.equal(sends, 3);
});

test('busy process errors retain the last exit code and stderr through the shared deadline', async () => {
  let sends = 0; const progress = [];
  const stderr = JSON.stringify({ error: { kind: 'status_mismatch', message: 'expected idle, found working' } });
  const transport = new OrchestratorTransport({ terminal: 'mock-only-target', retryMs: 5, requestTimeoutMs: 1000,
    execFileImpl(file, args, options, callback) {
      if (args[0] === 'get') callback(null, JSON.stringify({ state: 'live', status: { app: 'claude-code', state: 'idle' } }), '');
      else { sends++; callback(Object.assign(new Error(fakeToken), { code: 10 }), '', stderr); }
    } });
  const result = await transport.send({ ...request, deadlineMs: Date.now() + 60, onProgress: event => progress.push(event) });
  assert.equal(result.status, 'busy');
  const final = await result.completion;
  assert.equal(final.reason, 'busy_timeout');
  assert.ok(sends >= 2);
  assert.equal(final.hc.command, 'send'); assert.equal(final.hc.exitCode, 10); assert.equal(final.hc.stderr, stderr);
  assert.equal(final.terminalState, 'status_mismatch');
  assert.ok(progress.some(event => event.phase === 'busy'));
  assert.ok(!JSON.stringify(final).includes(fakeToken));
});

test('fatal hc send errors retain numeric exit and redacted stderr without retries', async () => {
  let sends = 0;
  const transport = new OrchestratorTransport({ terminal: 'mock-only-target', redactValues: [fakeToken],
    execFileImpl(file, args, options, callback) {
      if (args[0] === 'get') callback(null, JSON.stringify({ state: 'live', status: { app: 'claude-code', state: 'idle' } }), '');
      else { sends++; callback(Object.assign(new Error(`must not copy ${fakeToken}`), { code: 23 }), '', `fixture send refused; token=${fakeToken}; request=${request.text}`); }
    } });
  const result = await transport.send(request);
  assert.equal(result.status, 'error'); assert.equal(result.reason, 'hc_delivery_unconfirmed');
  assert.equal(result.hc.command, 'send'); assert.equal(result.hc.exitCode, 23);
  assert.match(result.hc.stderr, /fixture send refused/);
  assert.ok(!JSON.stringify(result).includes(fakeToken)); assert.ok(!result.hc.stderr.includes(request.text));
  assert.equal(sends, 1); assert.equal(transport.pending.size, 0);
});

test('hc diagnostics redact credentials, echoed JSON prompt text, paths and control characters', () => {
  const prompt = 'private prompt\nwith "quoted" content';
  const stderr = JSON.stringify({ error: { message: prompt }, token: fakeToken })
    + ' Bearer sk-proj-obviouslyfaketestcredential /Users/example/private-state \u001b[31m';
  const safe = sanitizeHcStderr(stderr, [prompt, fakeToken]);
  for (const value of [fakeToken, 'private prompt', 'sk-proj-obviouslyfaketestcredential', '/Users/example', '\u001b']) assert.ok(!safe.includes(value));
  assert.match(safe, /redacted/);
  assert.ok(sanitizeHcStderr('x'.repeat(4000)).length <= 2048);
});

test('each hc subprocess timeout uses the remaining shared request budget', async () => {
  const timeouts = [];
  const transport = new OrchestratorTransport({ terminal: 'mock-only-target', requestTimeoutMs: 1000,
    execFileImpl(file, args, options, callback) {
      timeouts.push(options.timeout);
      if (args[0] === 'get') setTimeout(() => callback(null, JSON.stringify({ state: 'live', status: { app: 'claude-code', state: 'idle' } }), ''), 15);
      else callback(null, JSON.stringify({ turn: 1 }), '');
    } });
  assert.equal((await transport.send({ ...request, deadlineMs: Date.now() + 150 })).status, 'sent');
  assert.ok(timeouts.every(timeout => timeout > 0 && timeout <= 150));
  assert.ok(timeouts[1] < timeouts[0]);
});

test('superseding a request aborts an in-flight hc subprocess before any send', async () => {
  const controller = new AbortController(); const calls = [];
  const transport = new OrchestratorTransport({ terminal: 'mock-only-target',
    execFileImpl(file, args, options, callback) {
      calls.push(args);
      options.signal.addEventListener('abort', () => callback(Object.assign(new Error(fakeToken), { code: 'ABORT_ERR' }), '', ''), { once: true });
    } });
  const sending = transport.send({ ...request, signal: controller.signal });
  controller.abort();
  const result = await sending;
  assert.equal(result.status, 'error'); assert.equal(result.reason, 'cancelled_or_timed_out');
  assert.deepEqual(calls, [['get', 'mock-only-target', '--json']]);
  assert.ok(!JSON.stringify(result).includes(fakeToken));
});

test('close cancels pending busy delivery without a later hc send', async () => {
  const hc = hcStub(args => args[0] === 'get' ? { state: 'live', status: { app: 'claude-code', state: 'idle' } } : { error: { kind: 'status_mismatch' } });
  const transport = new OrchestratorTransport({ ...hc, retryMs: 5 });
  const result = await transport.send(request);
  assert.equal(result.status, 'busy'); transport.close();
  assert.equal((await result.completion).reason, 'cancelled_or_timed_out');
  assert.equal(hc.calls.length, 2); assert.equal(transport.pending.size, 0);
});


test('readonly status polling never sends keystrokes or exposes dialog contents', async () => {
  const hc = hcStub(() => ({ state: 'live', status: { app: 'claude-code', state: 'blocked', kind: 'question', text: 'private dialog contents' } }));
  const transport = new OrchestratorTransport(hc);
  assert.deepEqual(await transport.inspectStatus(), { state: 'blocked', kind: 'question' });
  assert.deepEqual(hc.calls.map(call => call.args), [['get', 'orch', '--json']]);
});

test('a blocked request reports its kind and retries only after the dialog clears', async () => {
  let blocked = true;
  const hc = hcStub(args => args[0] === 'get' ? { state: 'live', status: { app: 'claude-code', state: blocked ? 'blocked' : 'idle', kind: 'question' } } : { turn: 3 });
  const transport = new OrchestratorTransport({ ...hc, retryMs: 5 });
  const result = await transport.send(request); assert.equal(result.status, 'blocked'); assert.equal(result.kind, 'question');
  assert.equal(hc.calls.length, 1); blocked = false;
  assert.equal((await result.completion).status, 'sent');
  assert.equal(hc.calls.filter(call => call.args[0] === 'send').length, 1);
  assert.ok(hc.calls.every(call => !call.args.includes('--force')));
});
