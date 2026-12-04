import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { formatSpikeFailure, runSpike, SpikeError } from '../scripts/spike-orch-roundtrip.mjs';
import { ensureStateDirectory, PrivateStateError, writePrivateJson } from '../src/private-state.mjs';
import { VoiceInbox, readInbox } from '../src/inbox.mjs';
import { OrchestratorTransport } from '../src/orchestrator-transport.mjs';

const fakeToken = 'obviously-fake-spike-token-not-a-credential';
const hookPath = new URL('../hooks/stop-voice-reply.mjs', import.meta.url).pathname;
const spikePath = new URL('../scripts/spike-orch-roundtrip.mjs', import.meta.url).pathname;
// A round trip starts two real Node hooks and their identity helpers. Allow
// scheduler contention in the parallel suite; deadline failures have separate tests.
const hookTimeoutMs = 10_000;

function state(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'voice-spike-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, 'hook-token'), fakeToken, { mode: 0o600 });
  return dir;
}

function stubHcEnv(root) {
  const bin = path.join(root, 'stub-bin'); const marker = path.join(root, 'hc-called');
  mkdirSync(bin);
  writeFileSync(path.join(bin, 'hc'), '#!/bin/sh\nprintf "%s\\n" "$1" >> "$VOICE_TEST_HC_MARKER"\nexit 97\n', { mode: 0o700 });
  return { PATH: `${bin}:${process.env.PATH}`, VOICE_TEST_HC_MARKER: marker };
}

async function postHook(dir, port) {
  const bin = path.join(dir, 'hook-bin'); mkdirSync(bin, { recursive: true });
  writeFileSync(path.join(bin, 'hc'), `#!/bin/sh
printf '%s\\n' '{"address":"fake-orch","state":"live","status":{"app":"claude-code"}}'
`, { mode: 0o700 });
  writeFileSync(path.join(bin, 'ps'), `#!/bin/sh
printf '1 claude\\n'
`, { mode: 0o700 });
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, HC_TERMINAL_ID: 'fake-orch', VOICE_STATE_DIR: dir, PORT: String(port) };
  const common = { session_id: 'fake-spike-session', transcript_path: '/fake/orch/session.jsonl', cwd: '/fake/orch', permission_mode: 'default' };
  async function invoke(script, input) {
    const child = spawn(process.execPath, [script], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let output = '', error = '';
    child.stdout.on('data', data => { output += data; }); child.stderr.on('data', data => { error += data; });
    child.stdin.end(JSON.stringify({ ...common, ...input }));
    const [code] = await once(child, 'close'); assert.equal(code, 0); assert.equal(error, '');
    return output;
  }
  const reminder = await invoke(new URL('../hooks/inject-voice-inbox.mjs', import.meta.url).pathname,
    { hook_event_name: 'UserPromptSubmit', prompt: '[voice:spike-1] diagnostic' });
  assert.match(JSON.parse(reminder).hookSpecificOutput.additionalContext, /AUTHORITATIVE TRANSCRIPT:/);
  const output = await invoke(hookPath, { hook_event_name: 'Stop', stop_hook_active: false, last_assistant_message: '[voice-reply:spike-1] pong' });
  assert.equal(output, '');
}

test('spike completes through a real child Stop hook with only mocked outbound delivery', async t => {
  const dir = state(t); let port, closed = false;
  const result = await runSpike({ stateDir: dir, port: 0, timeoutMs: hookTimeoutMs, transportMode: 'hc', onListening: address => { port = address.port; },
    transport: { send: async request => {
      request.onProgress({ phase: 'sending' });
      assert.equal(request.requestId, 'spike-1');
      assert.equal(request.text, '[voice:spike-1] Reply with exactly "[voice-reply:spike-1] pong" and nothing else.');
      assert.equal(readInbox(dir).get('spike-1').id, 'spike-1');
      assert.equal(lstatSync(path.join(dir, 'inbox.jsonl')).mode & 0o777, 0o600);
      await postHook(dir, port);
      return { status: 'sent', transport: 'mock-hc' };
    }, close: () => { closed = true; } } });
  assert.equal(result.payload.id, 'spike-1'); assert.equal(result.payload.message, 'pong');
  assert.equal(result.transport, 'mock-hc'); assert.ok(result.latencyMs >= 0); assert.equal(closed, true);
  assert.equal(existsSync(path.join(dir, 'pending-request.json')), false);
  assert.ok(!JSON.stringify(result).includes(fakeToken));
  assert.equal(readFileSync(path.join(dir, 'hook-token'), 'utf8'), fakeToken);
  await assert.rejects(fetch(`http://127.0.0.1:${port}/internal/hook/stop`));
});

test('spike rejects bad bearer/proxy requests and ignores mismatched IDs before matching pong', async t => {
  const dir = state(t); let port;
  const result = await runSpike({ stateDir: dir, port: 0, timeoutMs: hookTimeoutMs, transportMode: 'hc', onListening: address => { port = address.port; },
    transport: { send: async request => {
      request.onProgress({ phase: 'sending' });
      const url = `http://127.0.0.1:${port}/internal/hook/stop`;
      const send = (headers, body) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
      const pong = { id: 'spike-1', message: 'pong', hookEvent: 'Stop', extra: fakeToken };
      assert.equal((await send({ Authorization: 'Bearer obviously-fake-wrong-token' }, pong)).status, 403);
      assert.equal((await send({ Authorization: `Bearer ${fakeToken}`, 'X-Forwarded-For': '127.0.0.1' }, pong)).status, 403);
      assert.deepEqual(await (await send({ Authorization: `Bearer ${fakeToken}` }, { ...pong, id: 'wrong-id' })).json(), { ok: true, accepted: false });
      assert.deepEqual(await (await send({ Authorization: `Bearer ${fakeToken}` }, pong)).json(), { ok: true, accepted: true });
      return { status: 'sent', transport: 'mock-hc' };
    } } });
  assert.equal(result.payload.message, 'pong'); assert.ok(!JSON.stringify(result).includes(fakeToken));
});

test('spike waits for busy completion and still requires the matching hook reply', async t => {
  const dir = state(t); let port;
  const result = await runSpike({ stateDir: dir, port: 0, timeoutMs: hookTimeoutMs, transportMode: 'hc', onListening: address => { port = address.port; },
    transport: { send: async request => ({ status: 'busy', completion: (async () => {
      request.onProgress({ phase: 'sending' });
      await postHook(dir, port); return { status: 'sent', transport: 'mock-busy-hc' };
    })() }) } });
  assert.equal(result.transport, 'mock-busy-hc'); assert.equal(result.payload.message, 'pong');
});

test('spike timeout aborts delivery and removes only its own pending request', async t => {
  const dir = state(t); let aborted = false;
  await assert.rejects(runSpike({ stateDir: dir, port: 0, timeoutMs: 30, transportMode: 'hc',
    transport: { send: async ({ signal }) => { signal.addEventListener('abort', () => { aborted = true; }); return { status: 'sent', transport: 'mock' }; } },
  }), error => error instanceof SpikeError && error.code === 'hook_timeout');
  assert.equal(aborted, true); assert.equal(existsSync(path.join(dir, 'pending-request.json')), false);
});

test('spike refuses to overwrite an active pending request', async t => {
  const dir = state(t); const pending = { id: 'active-other-request', sentAtMs: Date.now() };
  const inbox = new VoiceInbox({ stateDir: dir });
  inbox.create({ id: pending.id, sessionId: 'fake-live', transcript: 'fake active request' });
  await assert.rejects(runSpike({ stateDir: dir, port: 0, transportMode: 'hc',
    transport: { send: async () => { assert.fail('must not submit'); } },
  }), error => error.code === 'pending_request_exists');
  assert.equal(readInbox(dir).get(pending.id).state, 'pending');
});

test('CLI rejects the retired inbox transport without creating runtime state', t => {
  const dir = state(t); const unused = path.join(dir, 'unused-state');
  const result = spawnSync(process.execPath, [spikePath, '--transport', 'inbox'], {
    env: { ...process.env, VOICE_STATE_DIR: unused }, encoding: 'utf8',
  });
  assert.equal(result.status, 1); assert.equal(result.stdout, '');
  assert.match(result.stderr, /invalid_options/);
  assert.equal(existsSync(unused), false);
});

test('0755 CLI startup fails specifically before token creation or hc; 0700 reaches only stub hc', t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'voice-startup-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'do-not-echo-this-path');
  mkdirSync(dir); chmodSync(dir, 0o755);
  // The PATH override prevents this regression from reaching any live terminal.
  const stub = stubHcEnv(root); const marker = stub.VOICE_TEST_HC_MARKER;
  const invoke = () => spawnSync(process.execPath, [spikePath, '--transport', 'hc'], {
    env: { ...process.env, ...stub, VOICE_STATE_DIR: dir, PORT: '0' }, encoding: 'utf8', timeout: 5000,
  });
  const insecure = invoke();
  assert.equal(insecure.status, 1); assert.equal(insecure.stdout, '');
  assert.match(insecure.stderr, /state_directory_insecure_mode/);
  assert.match(insecure.stderr, /chmod 700 ~\/.config\/console-voice/);
  assert.ok(!insecure.stderr.includes(dir)); assert.ok(!insecure.stderr.includes('spike_failed'));
  assert.equal(existsSync(path.join(dir, 'hook-token')), false);
  assert.equal(existsSync(marker), false);
  assert.equal(lstatSync(dir).mode & 0o777, 0o755);
  chmodSync(dir, 0o700);
  writeFileSync(path.join(dir, 'hook-token'), fakeToken, { mode: 0o600 });
  const privateDir = invoke();
  assert.equal(privateDir.status, 1);
  assert.match(privateDir.stderr, /transport_orchestrator_unavailable/);
  assert.equal(readFileSync(marker, 'utf8'), 'get\n');
  assert.ok(!privateDir.stderr.includes(fakeToken)); assert.ok(!privateDir.stderr.includes(dir));
  assert.equal(existsSync(path.join(dir, 'pending-request.json')), false);
});

test('insecure fake hook token has a specific category without printing its path or contents', t => {
  const dir = state(t); chmodSync(path.join(dir, 'hook-token'), 0o644);
  const result = spawnSync(process.execPath, [spikePath, '--transport', 'hc'], {
    env: { ...process.env, ...stubHcEnv(dir), VOICE_STATE_DIR: dir, PORT: '0' }, encoding: 'utf8',
  });
  assert.equal(result.status, 1); assert.equal(result.stdout, '');
  assert.match(result.stderr, /hook_token_invalid/);
  assert.ok(!result.stderr.includes(fakeToken)); assert.ok(!result.stderr.includes(dir));
  assert.equal(existsSync(path.join(dir, 'pending-request.json')), false);
});

test('non-directory and symlink state paths have safe categories without changing the target', t => {
  const dir = state(t); const file = path.join(dir, 'not-a-directory');
  writeFileSync(file, fakeToken, { mode: 0o600 });
  symlinkSync(dir, path.join(dir, 'directory-link'));
  for (const candidate of [file, path.join(dir, 'directory-link')]) {
    assert.throws(() => ensureStateDirectory(candidate), error => {
      assert.ok(error instanceof PrivateStateError);
      assert.equal(error.code, 'state_directory_not_directory');
      assert.ok(!formatSpikeFailure(error).includes(candidate));
      return true;
    });
  }
  assert.equal(lstatSync(dir).mode & 0o777, 0o700);
});

test('failure formatting never copies arbitrary error messages, paths or category strings', () => {
  for (const error of [new Error(fakeToken), Object.assign(new Error(fakeToken), { code: fakeToken }),
    new SpikeError(fakeToken), new PrivateStateError(fakeToken)]) {
    assert.equal(formatSpikeFailure(error), 'Voice round-trip spike failed: unexpected_failure\n');
  }
  const error = new PrivateStateError('state_directory_insecure_mode'); error.message = fakeToken;
  const output = formatSpikeFailure(error);
  assert.match(output, /state_directory_insecure_mode/); assert.ok(!output.includes(fakeToken));
});

for (const settledState of ['idle', 'done']) test(`real transport waits through working, delivers when ${settledState}, then accepts the local hook`, async t => {
  const dir = state(t); let port, gets = 0, sends = 0, hookPosted, sendArgs;
  const transport = new OrchestratorTransport({ terminal: 'mock-only-target', retryMs: 5, requestTimeoutMs: hookTimeoutMs,
    execFileImpl(file, args, options, callback) {
      if (args[0] === 'get') {
        callback(null, JSON.stringify({ state: 'live', status: { app: 'claude-code', state: ++gets <= 3 ? 'working' : settledState } }), '');
      } else {
        sends++; sendArgs = args; callback(null, JSON.stringify({ turn: 1, started: true }), '');
        hookPosted = postHook(dir, port);
      }
    } });
  const result = await runSpike({ stateDir: dir, port: 0, timeoutMs: hookTimeoutMs, transportMode: 'hc', transport,
    onListening: address => { port = address.port; } });
  await hookPosted;
  assert.equal(result.payload.message, 'pong'); assert.equal(gets, 4); assert.equal(sends, 1);
  assert.equal(sendArgs.includes('--if'), settledState !== 'done');
});

test('busy until deadline reports transport_busy_timeout rather than hook_timeout', async t => {
  const dir = state(t); let gets = 0, sends = 0;
  const transport = new OrchestratorTransport({ terminal: 'mock-only-target', retryMs: 5, requestTimeoutMs: 1000,
    execFileImpl(file, args, options, callback) {
      if (args[0] === 'get') { gets++; callback(null, JSON.stringify({ state: 'live', status: { app: 'claude-code', state: 'working' } }), ''); }
      else { sends++; callback(Object.assign(new Error('fixture race'), { code: 10 }), '', JSON.stringify({ error: { kind: 'status_mismatch' } })); }
    } });
  await assert.rejects(runSpike({ stateDir: dir, port: 0, timeoutMs: 60, transportMode: 'hc', transport }), error => {
    assert.equal(error.code, 'transport_busy_timeout');
    const output = formatSpikeFailure(error);
    assert.match(output, /hc get exit_code=0 last_state=working stderr=""/);
    assert.ok(!output.includes('hook_timeout')); return true;
  });
  assert.ok(gets >= 2); assert.equal(sends, 0);
  assert.equal(existsSync(path.join(dir, 'pending-request.json')), false);
});

test('CLI reports hc send exit code and stderr immediately using only a stub executable', t => {
  const dir = state(t); const stub = stubHcEnv(dir);
  const executable = path.join(dir, 'stub-bin', 'hc');
  writeFileSync(executable, '#!/bin/sh\nprintf "%s\\n" "$1" >> "$VOICE_TEST_HC_MARKER"\nif [ "$1" = "get" ]; then\n  printf \'{"state":"live","status":{"app":"claude-code","state":"idle"}}\\n\'\nelse\n  printf \'fixture send denied\\n\' >&2\n  exit 23\nfi\n', { mode: 0o700 });
  const result = spawnSync(process.execPath, [spikePath, '--transport', 'hc'], {
    env: { ...process.env, ...stub, VOICE_STATE_DIR: dir, PORT: '0' }, encoding: 'utf8', timeout: 5000,
  });
  assert.equal(result.status, 1); assert.equal(result.stdout, '');
  assert.match(result.stderr, /transport_hc_delivery_unconfirmed/);
  assert.match(result.stderr, /hc send exit_code=23 stderr="fixture send denied "/);
  assert.ok(!result.stderr.includes('hook_timeout')); assert.ok(!result.stderr.includes(fakeToken));
  assert.equal(readFileSync(stub.VOICE_TEST_HC_MARKER, 'utf8'), 'get\nsend\n');
  assert.equal(existsSync(path.join(dir, 'pending-request.json')), false);
});

test('diagnostic UserPromptSubmit hook acknowledges before the Stop reply and stores the answer', async t => {
  const dir = state(t); let port;
  const result = await runSpike({ stateDir: dir, port: 0, timeoutMs: hookTimeoutMs,
    onListening: address => { port = address.port; }, transport: { send: async request => {
      request.onProgress({ phase: 'sending' });
      const entry = readInbox(dir).get(request.requestId);
      assert.equal(request.text, `[voice:${entry.id}] ${entry.transcript}`);
      await postHook(dir, port); return { status: 'sent', transport: 'mock-hc' };
    } } });
  assert.equal(result.payload.message, 'pong');
  const entry = readInbox(dir).get(result.payload.id);
  assert.equal(entry.state, 'answered'); assert.equal(entry.replyText, 'pong');
});
