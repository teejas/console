import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OrchestratorTransport, parseScreen, sanitizeHcStderr,
  type HcExecFile, type HcExecOptions, type TransportProgress, type TransportSettings } from '../src/orchestrator-transport.ts';

type HcCall = { file: string; args: string[]; options: HcExecOptions };


const fakeToken = 'obviously-fake-hc-token-not-a-credential';
const request = { requestId: 'test-1', text: '[voice:test-1] hello\n$(must-not-run); "quoted"' };
function hcStub(handler?: (args: string[], calls: HcCall[]) => Record<string, unknown>) {
  const calls: HcCall[] = [];
  const execFileImpl: HcExecFile = (file, args, options, callback) => {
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
  const beforeInvalid = hc.calls.length;
  for (const bad of [{ requestId: 'bad id!', text: 'ok' }, { requestId: 'ok-1', text: '   ' }, { requestId: 'ok-2', text: 'x'.repeat(64 * 1024 + 1) }]) {
    assert.deepEqual(await transport.send(bad), { status: 'error', reason: 'invalid_request' });
  }
  assert.equal(hc.calls.length, beforeInvalid);
});

test('a refused send waits through working and only delivers once it is idle', async () => {
  let gets = 0, sends = 0;
  const hc = hcStub(args => {
    if (args[0] === 'get') return { state: 'live', status: { app: 'claude-code', state: ++gets === 2 ? 'working' : 'idle' } };
    return ++sends === 1 ? { error: { kind: 'status_mismatch' } } : { turn: 2, started: false };
  });
  const transport = new OrchestratorTransport({ ...hc, retryMs: 5, requestTimeoutMs: 1000 });
  const result = await transport.send(request); assert.equal(result.status, 'busy');
  assert.equal((await transport.send(request)).completion, result.completion!);
  assert.deepEqual(await result.completion!, { status: 'sent', transport: 'hc-send' });
  assert.equal(gets, 3); assert.equal(sends, 2); assert.equal(transport.pending.size, 0);
  assert.ok(hc.calls.every(call => call.args[0] !== 'send' || !call.args.includes('working')));
});

test('working Claude Code is never typed into, and cancelling its wait submits nothing', async () => {
  const hc = hcStub(() => ({ state: 'live', status: { app: 'claude-code', state: 'working' } }));
  const transport = new OrchestratorTransport({ ...hc, retryMs: 5 });
  const result = await transport.send(request); assert.equal(result.status, 'busy');
  transport.close();
  const final = await result.completion!;
  assert.equal(final.status, 'error');
  assert.equal(final.reason, 'cancelled_or_timed_out');
  assert.equal(transport.pending.size, 0);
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

test('busy retries abort on supersede and are limited by the request timeout', async () => {
  for (const abort of [true, false]) {
    const hc = hcStub(args => args[0] === 'get' ? { state: 'live', status: { app: 'claude-code', state: 'idle' } } : { error: { kind: 'status_mismatch' } });
    const controller = new AbortController();
    const transport = new OrchestratorTransport({ ...hc, retryMs: 5, requestTimeoutMs: 25 });
    const result = await transport.send({ ...request, signal: controller.signal });
    if (abort) controller.abort();
    assert.equal((await result.completion!).status, 'error');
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
    transport.close(); if (result.completion) await result.completion!;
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
  assert.equal((await result.completion!).status, 'sent');
  assert.equal(gets, 3); assert.equal(sends, 3);
});

test('busy process errors retain the last exit code and stderr through the shared deadline', async () => {
  let clock = 10_000, sends = 0; const progress: TransportProgress[] = [];
  const stderr = JSON.stringify({ error: { kind: 'status_mismatch', message: 'expected idle, found working' } });
  const transport = new OrchestratorTransport({ terminal: 'mock-only-target', retryMs: 2000, requestTimeoutMs: 10_000, now: () => clock,
    execFileImpl(file, args, options, callback) {
      if (args[0] === 'get') callback(null, JSON.stringify({ state: 'live', status: { app: 'claude-code', state: 'idle' } }), '');
      else { sends++; callback(Object.assign(new Error(fakeToken), { code: 10 }), '', stderr); }
    } });
  transport.sleep = async ms => { clock += ms; };
  const result = await transport.send({ ...request, deadlineMs: clock + 5000, onProgress: event => progress.push(event) });
  assert.equal(result.status, 'busy');
  const final = await result.completion!;
  assert.equal(final.reason, 'busy_timeout');
  assert.equal(sends, 3);
  assert.equal(final.hc!.command, 'send'); assert.equal(final.hc!.exitCode, 10); assert.equal(final.hc!.stderr, stderr);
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
  assert.equal(result.hc!.command, 'send'); assert.equal(result.hc!.exitCode, 23);
  assert.match(result.hc!.stderr, /fixture send refused/);
  assert.ok(!JSON.stringify(result).includes(fakeToken)); assert.ok(!result.hc!.stderr.includes(request.text));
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
  let clock = 10_000;
  const timeouts: number[] = [];
  const transport = new OrchestratorTransport({ terminal: 'mock-only-target', requestTimeoutMs: 1000, now: () => clock,
    execFileImpl(file, args, options, callback) {
      timeouts.push(options.timeout);
      if (args[0] === 'get') {
        clock += 40;
        callback(null, JSON.stringify({ state: 'live', status: { app: 'claude-code', state: 'idle' } }), '');
      } else {
        callback(null, JSON.stringify({ turn: 1 }), '');
      }
    } });
  assert.equal((await transport.send({ ...request, deadlineMs: clock + 150 })).status, 'sent');
  assert.deepEqual(timeouts, [150, 110]);
  assert.ok(timeouts[1] < timeouts[0]);
});

test('pre-send checks keep their short deadline and never become an unconfirmed send', async () => {
  const calls: string[] = [];
  const transport = new OrchestratorTransport({ execFileImpl(file, args, options, callback) {
    calls.push(args[0]);
    assert.ok(options.timeout > 0 && options.timeout <= 15);
    setTimeout(() => callback(Object.assign(new Error('fake check timeout'), { killed: true }), '', 'get timed out'), 20);
  } });
  const result = await transport.send({ ...request, preSendTimeoutMs: 15, retry: false });
  assert.equal(result.status, 'error'); assert.equal(result.reason, 'presend_timeout');
  assert.deepEqual(calls, ['get']); assert.equal(result.hc!.command, 'get');
  assert.ok(result.hc!.elapsedMs! >= 15); assert.equal(result.hc!.stderrFirstLine, 'get timed out');
});

test('expiry of the send phase is unconfirmed and is never retried', async () => {
  let sends = 0;
  const transport = new OrchestratorTransport({ sendTimeoutMs: 15,
    execFileImpl(file, args, options, callback) {
      if (args[0] === 'get') callback(null, JSON.stringify({ state: 'live', status: { app: 'claude-code', state: 'idle' } }), '');
      else {
        sends++;
        assert.ok(options.timeout > 0 && options.timeout <= 15);
        const timer = setTimeout(() => assert.fail('send deadline must abort the subprocess'), 1000);
        options.signal.addEventListener('abort', () => {
          clearTimeout(timer);
          callback(Object.assign(new Error('fake aborted send'), { code: 'ABORT_ERR' }), '', 'send deadline elapsed\nmore detail');
        }, { once: true });
      }
    } });
  const result = await transport.send(request);
  assert.equal(result.status, 'unconfirmed'); assert.equal(result.reason, 'send_timeout');
  assert.equal(result.hc!.command, 'send'); assert.equal(result.hc!.exitCode, null);
  assert.ok(result.hc!.elapsedMs! >= 10); assert.equal(result.hc!.stderrFirstLine, 'send deadline elapsed');
  assert.equal(result.completion!, undefined); assert.equal(sends, 1); assert.equal(transport.pending.size, 0);
});

test('superseding a request aborts an in-flight hc subprocess before any send', async () => {
  const controller = new AbortController(); const calls: string[][] = [];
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
  assert.equal((await result.completion!).status, 'sent');
  assert.equal(hc.calls.filter(call => call.args[0] === 'send').length, 1);
  assert.ok(hc.calls.every(call => !call.args.includes('--force')));
});

test('hook-confirmed idle requires a stable screen and guards send with --if working, failing closed on change, read error, mismatch, or blocked', async () => {
  const stableScreen = Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\n');
  const hcStableCalls: string[][] = [];
  const hcStable: { execFileImpl: HcExecFile } = {
    execFileImpl: (_file, args, _options, callback) => {
      hcStableCalls.push(args);
      if (args[0] === 'get') callback(null, JSON.stringify({ address: 't1k', state: 'live', status: { app: 'claude-code', state: 'working' } }), '');
      else if (args[0] === 'read') callback(null, stableScreen, '');
      else callback(null, JSON.stringify({ turn: 7, started: true }), '');
    },
  };
  const transport = new OrchestratorTransport({ ...hcStable, screenStabilityMs: 10, isHookIdle: terminal => terminal.address === 't1k' });
  assert.deepEqual(await transport.send(request), { status: 'sent', transport: 'hc-send' });
  assert.deepEqual(hcStableCalls, [
    ['get', 'orch', '--json'], ['read', 'orch'], ['read', 'orch'], ['send', 'orch', '--if', 'working', '--json', request.text],
  ]);
  assert.ok(hcStableCalls.every(args => !args.includes('--force')));

  let reads = 0;
  const hcChangingCalls: string[][] = [];
  const changingTransport = new OrchestratorTransport({
    screenStabilityMs: 10, isHookIdle: () => true,
    execFileImpl: (_file, args, _options, callback) => {
      hcChangingCalls.push(args);
      if (args[0] === 'get') callback(null, JSON.stringify({ address: 't1k', state: 'live', status: { app: 'claude-code', state: 'working' } }), '');
      else if (args[0] === 'read') callback(null, `prompt\nspinner ${++reads}s`, '');
      else assert.fail('must not send when screen is changing');
    },
  });
  assert.deepEqual(await changingTransport.send({ ...request, retry: false }), { status: 'busy' });
  assert.equal(hcChangingCalls.filter(args => args[0] === 'send').length, 0);

  const hcReadErrCalls: string[][] = [];
  const errTransport = new OrchestratorTransport({
    screenStabilityMs: 10, isHookIdle: () => true,
    execFileImpl: (_file, args, _options, callback) => {
      hcReadErrCalls.push(args);
      if (args[0] === 'get') callback(null, JSON.stringify({ address: 't1k', state: 'live', status: { app: 'claude-code', state: 'working' } }), '');
      else if (args[0] === 'read') callback(Object.assign(new Error('hc read failed'), { code: 1 }), '', 'read error');
      else assert.fail('must not send when hc read fails');
    },
  });
  assert.deepEqual(await errTransport.send({ ...request, retry: false }), { status: 'busy' });
  assert.equal(hcReadErrCalls.filter(args => args[0] === 'send').length, 0);

  const hcMismatchCalls: string[][] = [];
  const mismatchTransport = new OrchestratorTransport({
    screenStabilityMs: 10, isHookIdle: () => true,
    execFileImpl: (_file, args, _options, callback) => {
      hcMismatchCalls.push(args);
      if (args[0] === 'get') callback(null, JSON.stringify({ address: 't1k', state: 'live', status: { app: 'claude-code', state: 'working' } }), '');
      else if (args[0] === 'read') callback(null, stableScreen, '');
      else callback(Object.assign(new Error('mismatch'), { code: 10 }), '', JSON.stringify({ error: { kind: 'status_mismatch' } }));
    },
  });
  assert.deepEqual(await mismatchTransport.send({ ...request, retry: false }), { status: 'busy' });
  assert.deepEqual(hcMismatchCalls.at(-1), ['send', 'orch', '--if', 'working', '--json', request.text]);

  const hcBlocked = hcStub(() => ({ address: 't1k', state: 'live', status: { app: 'claude-code', state: 'blocked', kind: 'permission' } }));
  const blockedTransport = new OrchestratorTransport({ ...hcBlocked, screenStabilityMs: 10, isHookIdle: () => true });
  const res = await blockedTransport.send({ ...request, retry: false });
  assert.equal(res.status, 'blocked'); assert.equal(res.kind, 'permission');
  assert.equal(hcBlocked.calls.length, 1);
});

test('real Claude Code idle screen with ticking background-agent timers delivers, while active spinner or visible dialog refuses', async () => {
  const rule = '─'.repeat(120);
  const idleWithBgAgent = (secs: number, tokens: string) => [
    '✻ Waiting for 1 background agent to finish',
    '',
    '⏺ Agent "Review changes" finished · 1m 26s',
    '',
    '❯ check the installer terminal',
    '',
    '  Ran 1 shell command',
    '',
    '⏺ The installer terminal is waiting at:',
    '',
    '  ==> Do you want to proceed with the installation? [y/n]',
    '',
    '  Type y and press Enter when ready.',
    '',
    '✻ Churned for 1m 49s · done 1:08 AM · 1 monitor still running',
    '',
    rule,
    '❯\u00a0',
    rule,
    `  ◯ general-purpose (review worker) … ${secs}s · ↓ ${tokens}k tokens`,
    '  ⏵⏵ auto mode on · 1 background agent · ↓ to manage',
  ].join('\n');

  let idleReads = 0;
  const idleCalls: string[][] = [];
  const idleTransport = new OrchestratorTransport({
    screenStabilityMs: 10, isHookIdle: () => true,
    execFileImpl: (_file, args, _options, callback) => {
      idleCalls.push(args);
      if (args[0] === 'get') callback(null, JSON.stringify({ address: 't1k', state: 'live', status: { app: 'claude-code', state: 'working' } }), '');
      else if (args[0] === 'read') callback(null, ++idleReads === 1 ? idleWithBgAgent(50, '113.7') : idleWithBgAgent(52, '115.4'), '');
      else callback(null, JSON.stringify({ turn: 8, started: true }), '');
    },
  });
  assert.deepEqual(await idleTransport.send({ ...request, retry: false }), { status: 'sent', transport: 'hc-send' });
  assert.deepEqual(idleCalls, [
    ['get', 'orch', '--json'], ['read', 'orch'], ['read', 'orch'], ['send', 'orch', '--if', 'working', '--json', request.text],
  ]);

  let activeReads = 0;
  const activeScreen = (secs: number) => [
    '❯ run the tests',
    '',
    `✻ Working… (${secs}s · ↓ 1.2k tokens)`,
    '',
    rule,
    '❯\u00a0',
    rule,
    '  ⏵⏵ auto mode on · 1 monitor · ↓ to manage',
  ].join('\n');
  const activeCalls: string[][] = [];
  const activeTransport = new OrchestratorTransport({
    screenStabilityMs: 10, isHookIdle: () => true,
    execFileImpl: (_file, args, _options, callback) => {
      activeCalls.push(args);
      if (args[0] === 'get') callback(null, JSON.stringify({ address: 't1k', state: 'live', status: { app: 'claude-code', state: 'working' } }), '');
      else if (args[0] === 'read') callback(null, activeScreen(12 + ++activeReads), '');
      else assert.fail('must not send while active turn spinner changes above the input box');
    },
  });
  assert.deepEqual(await activeTransport.send({ ...request, retry: false }), { status: 'busy' });
  assert.equal(activeCalls.filter(args => args[0] === 'send').length, 0);

  const dialogs = [
    [
      '⏺ Running command',
      rule,
      ' Bash command',
      '   rm -rf /tmp/scratch',
      '',
      ' Do you want to proceed?',
      ' ❯ 1. Yes',
      '   2. Yes, and don\'t ask again',
      '   3. No',
      '',
      ' Esc to cancel · Tab to amend',
    ].join('\n'),
    [
      rule,
      ' Which approach should we take?',
      ' ❯ 1. Option A',
      '   2. Option B',
      ' Enter to select · ↑/↓ to navigate · Esc to cancel',
    ].join('\n'),
  ];
  for (const dialogScreen of dialogs) {
    assert.equal(parseScreen(dialogScreen).dialog, true);
    const dialogCalls: string[][] = [];
    const dialogTransport = new OrchestratorTransport({
      screenStabilityMs: 10, isHookIdle: () => true,
      execFileImpl: (_file, args, _options, callback) => {
        dialogCalls.push(args);
        if (args[0] === 'get') callback(null, JSON.stringify({ address: 't1k', state: 'live', status: { app: 'claude-code', state: 'working' } }), '');
        else if (args[0] === 'read') callback(null, dialogScreen, '');
        else assert.fail('must not send when a permission or question dialog is visible');
      },
    });
    assert.deepEqual(await dialogTransport.send({ ...request, retry: false }), { status: 'busy' });
    assert.equal(dialogCalls.filter(args => args[0] === 'send').length, 0);
  }

  const draftScreens = [
    [
      '✻ Churned for 1m 49s · done 1:08 AM · 1 monitor still running',
      '',
      rule,
      '❯\u00a0can you check the deploy',
      rule,
      '  ⏵⏵ auto mode on · 1 monitor · ↓ to manage',
    ].join('\n'),
    [
      '✻ Churned for 1m 49s · done 1:08 AM · 1 monitor still running',
      '',
      rule,
      '❯\u00a0first line of draft',
      '  second line of draft',
      rule,
      '  ⏵⏵ auto mode on · 1 monitor · ↓ to manage',
    ].join('\n'),
  ];
  for (const draftScreen of draftScreens) {
    assert.equal(parseScreen(draftScreen).draft, true);
    const draftCalls: string[][] = [];
    const progress: TransportProgress[] = [];
    const draftTransport = new OrchestratorTransport({
      screenStabilityMs: 10, isHookIdle: () => true,
      execFileImpl: (_file, args, _options, callback) => {
        draftCalls.push(args);
        if (args[0] === 'get') callback(null, JSON.stringify({ address: 't1k', state: 'live', status: { app: 'claude-code', state: 'working' } }), '');
        else if (args[0] === 'read') callback(null, draftScreen, '');
        else assert.fail('must not send when the input box contains a half-typed draft');
      },
    });
    assert.deepEqual(await draftTransport.send({ ...request, retry: false, onProgress: event => progress.push(event) }), { status: 'busy' });
    assert.equal(draftCalls.filter(args => args[0] === 'send').length, 0);
    assert.equal(progress.at(-1)!.terminalState, 'screen_draft');
  }
});

test('request snapshots control all hc phase budgets and hook stability checks', async () => {
  const settings = Object.freeze({ presendMs: 8000, sendMs: 20000, ackWaitMs: 10000,
    requestTimeoutMs: 60000, settleMs: 3000, stabilityGapMs: 2000 });
  const calls: { command: string; budget: number }[] = [], gaps: number[] = [], idleSettings: (TransportSettings | undefined)[] = [];
  const transport = new OrchestratorTransport({
    isHookIdle: (_terminal, request) => { idleSettings.push(request.settings); return true; },
    execFileImpl(bin, args, options, callback) {
      calls.push({ command: args[0], budget: options.timeout });
      const stdout = args[0] === 'get' ? JSON.stringify({ state: 'live', status: { app: 'claude-code', state: 'working' } })
        : args[0] === 'read' ? 'stable screen' : '{"turn":1}';
      callback(null, stdout, '');
    },
  });
  transport.sleep = async ms => { gaps.push(ms); };
  assert.equal((await transport.send({ ...request, settings })).status, 'sent');
  assert.deepEqual(calls.map(call => call.command), ['get', 'read', 'read', 'send']);
  assert.ok(calls.slice(0, 3).every(call => call.budget > 7000 && call.budget <= 8000));
  assert.ok(calls[3].budget > 19000 && calls[3].budget <= 20000);
  assert.deepEqual(gaps, [2000]); assert.ok(idleSettings.every(value => value === settings));
});

test('mid-stability hook-idle revocation, second-read dialog/draft/error, and pre-send abort refuse delivery without invoking hc send', async () => {
  const rule = '─'.repeat(80);
  const cleanScreen = ['⏺ Ready', '', rule, '❯ ', rule].join('\n');
  const dialogScreen = ['⏺ Running command', rule, ' Do you want to proceed?', ' ❯ 1. Yes', ' Esc to cancel'].join('\n');
  const draftScreen = ['⏺ Ready', '', rule, '❯ half typed draft', rule].join('\n');
  const workingRow = JSON.stringify({ address: 't1k', state: 'live', status: { app: 'claude-code', state: 'working' } });

  const scenarios: {
    name: string;
    expectedState: string;
    expectedCommands: string[];
    onSleep?: (state: { hookIdle: boolean; reads: number }) => void;
    secondRead?: (state: { hookIdle: boolean; reads: number }) => { error: Error | null; stdout: string; stderr: string };
  }[] = [
    {
      name: 'hook-idle revoked during stability sleep',
      expectedState: 'working',
      expectedCommands: ['get', 'read'],
      onSleep: state => { state.hookIdle = false; },
    },
    {
      name: 'second screen read fails',
      expectedState: 'screen_read_failed',
      expectedCommands: ['get', 'read', 'read'],
      secondRead: () => ({ error: Object.assign(new Error('read failed'), { code: 1 }), stdout: '', stderr: 'io error' }),
    },
    {
      name: 'permission dialog appears on second screen read',
      expectedState: 'screen_dialog',
      expectedCommands: ['get', 'read', 'read'],
      secondRead: () => ({ error: null, stdout: dialogScreen, stderr: '' }),
    },
    {
      name: 'user draft appears on second screen read',
      expectedState: 'screen_draft',
      expectedCommands: ['get', 'read', 'read'],
      secondRead: () => ({ error: null, stdout: draftScreen, stderr: '' }),
    },
    {
      name: 'hook-idle revoked during second screen read',
      expectedState: 'working',
      expectedCommands: ['get', 'read', 'read'],
      secondRead: state => { state.hookIdle = false; return { error: null, stdout: cleanScreen, stderr: '' }; },
    },
  ];

  for (const scenario of scenarios) {
    const state = { hookIdle: true, reads: 0 };
    const calls: string[] = [];
    const progress: TransportProgress[] = [];
    const transport = new OrchestratorTransport({
      isHookIdle: () => state.hookIdle,
      execFileImpl: (_file, args, _options, callback) => {
        calls.push(args[0]);
        if (args[0] === 'get') {
          callback(null, workingRow, '');
          return;
        }
        if (args[0] === 'read') {
          state.reads += 1;
          if (state.reads === 1) {
            callback(null, cleanScreen, '');
            return;
          }
          const second = scenario.secondRead!(state);
          callback(second.error, second.stdout, second.stderr);
          return;
        }
        assert.fail(`must not invoke hc send during ${scenario.name}`);
      },
    });
    transport.sleep = async () => { scenario.onSleep?.(state); };
    const result = await transport.send({ ...request, retry: false, onProgress: event => progress.push(event) });
    assert.deepEqual(result, { status: 'busy' }, scenario.name);
    assert.deepEqual(calls, scenario.expectedCommands, scenario.name);
    assert.equal(progress.at(-1)!.terminalState, scenario.expectedState, scenario.name);
  }

  const abortCalls: string[] = [];
  const controller = new AbortController();
  const abortTransport = new OrchestratorTransport({
    isHookIdle: () => true,
    execFileImpl: (_file, args, _options, callback) => {
      abortCalls.push(args[0]);
      if (args[0] === 'get') callback(null, workingRow, '');
      else if (args[0] === 'read') callback(null, cleanScreen, '');
      else assert.fail('must not invoke hc send after pre-send persistence aborts signal');
    },
  });
  abortTransport.sleep = async () => {};
  const abortResult = await abortTransport.send({
    ...request,
    retry: false,
    signal: controller.signal,
    onProgress: event => {
      if (event.phase === 'sending') {
        controller.abort();
        throw new Error('persist failed');
      }
    },
  });
  assert.equal(abortResult.status, 'error');
  assert.equal(abortResult.reason, 'cancelled_or_timed_out');
  assert.deepEqual(abortCalls, ['get', 'read', 'read']);
});

test('named session top rule and background-agent timer lines stay stable for hook-idle hc delivery', async () => {
  const namedTopRule = `${'─'.repeat(100)} orch ─`;
  const bottomRule = '─'.repeat(108);
  const namedScreen = (m: number, s: number, tokens: string, prompt = '❯\u00a0') => [
    '✻ Crunched for 9m 33s · done 1:44 PM',
    '',
    '⏺ Telemetry PR 4 passed round 2 review with nothing blocking.',
    '                                                   auto-compact next',
    namedTopRule,
    prompt,
    bottomRule,
    '  ⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt · ↓ to manage',
    '',
    '  ⏺ main',
    `  ◯ general-purpose  Fixing timeline labels in gen.py       ${m}m ${s}s · ↓ ${tokens}k tokens · 1 queued`,
    `  ◯ general-purpose  Reading exec_runner.py popen call       7m ${s}s · ↓ 282.1k tokens`,
    `  ◯ general-purpose  Searching repo for event names          ${s}s · ↓ 136.7k tokens`,
  ].join('\n');

  const snap1 = parseScreen(namedScreen(14, 17, '255.6'));
  const snap2 = parseScreen(namedScreen(14, 19, '256.4'));
  assert.equal(snap1.dialog, false);
  assert.equal(snap1.draft, false);
  assert.equal(snap1.transcript, snap2.transcript);
  assert.ok(!snap1.transcript.includes('general-purpose'));
  assert.equal(parseScreen(namedScreen(14, 17, '255.6', '❯\u00a0half typed')).draft, true);

  const fallback1 = parseScreen([
    '⏺ Waiting on background agents',
    '  ◯ general-purpose  Fixing timeline labels in gen.py       14m 17s · ↓ 255.6k tokens · 1 queued',
    '  ◯ general-purpose  Long task                              1h 2m 10s · ↑ 1.2M tokens',
  ].join('\n'));
  const fallback2 = parseScreen([
    '⏺ Waiting on background agents',
    '  ◯ general-purpose  Fixing timeline labels in gen.py       14m 19s · ↓ 256.4k tokens · 1 queued',
    '  ◯ general-purpose  Long task                              1h 2m 12s · ↑ 1.3M tokens',
  ].join('\n'));
  assert.equal(fallback1.transcript, fallback2.transcript);

  let reads = 0;
  const calls: string[][] = [];
  const transport = new OrchestratorTransport({
    screenStabilityMs: 10,
    isHookIdle: () => true,
    execFileImpl: (_file, args, _options, callback) => {
      calls.push(args);
      if (args[0] === 'get') {
        callback(null, JSON.stringify({ address: 't1k', state: 'live', status: { app: 'claude-code', state: 'working' } }), '');
      } else if (args[0] === 'read') {
        callback(null, ++reads === 1 ? namedScreen(14, 17, '255.6') : namedScreen(14, 19, '256.4'), '');
      } else {
        callback(null, JSON.stringify({ turn: 9, started: true }), '');
      }
    },
  });
  assert.deepEqual(await transport.send({ ...request, retry: false }), { status: 'sent', transport: 'hc-send' });
  assert.deepEqual(calls, [
    ['get', 'orch', '--json'],
    ['read', 'orch'],
    ['read', 'orch'],
    ['send', 'orch', '--if', 'working', '--json', request.text],
  ]);
});
