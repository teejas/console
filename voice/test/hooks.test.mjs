import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { loadHookToken } from '../src/config.mjs';
import { stopVoiceReply } from '../hooks/stop-voice-reply.mjs';
import { writePrivateJson } from '../src/private-state.mjs';

const fakeToken = 'obviously-fake-hook-token-not-a-credential';
const stopHook = new URL('../hooks/stop-voice-reply.mjs', import.meta.url);

function state(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'voice-hooks-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, 'hook-token'), fakeToken, { mode: 0o600 });
  return dir;
}

async function invoke(script, input, env, { raw = false } = {}) {
  const child = spawn(process.execPath, [script.pathname], {
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  child.stdin.end(raw ? input : JSON.stringify(input));
  const [code] = await once(child, 'close');
  assert.equal(code, 0); assert.equal(stdout, ''); assert.equal(stderr, '');
}

async function receiver(t) {
  const posts = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    posts.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: JSON.parse(body) });
    res.end('{"ok":true}');
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return { posts, port: server.address().port };
}

test('Stop hook posts only an explicitly tagged reply using a private token', async t => {
  const dir = state(t); const { posts, port } = await receiver(t);
  await invoke(stopHook, { hook_event_name: 'Stop', last_assistant_message: '[voice-reply:spike-1] pong' },
    { VOICE_STATE_DIR: dir, PORT: String(port) });
  assert.deepEqual(posts, [{ method: 'POST', url: '/internal/hook/stop', auth: `Bearer ${fakeToken}`,
    body: { id: 'spike-1', message: 'pong', hookEvent: 'Stop', matchedBy: 'tag', failed: false, error: null } }]);
});

test('non-voice Stop makes no HTTP call and never uses pending state or transcript fallback', async t => {
  const dir = state(t); const { posts, port } = await receiver(t);
  writePrivateJson(path.join(dir, 'pending-request.json'), { id: 'spike-1', sentAtMs: Date.now() });
  await invoke(stopHook, { hook_event_name: 'Stop', last_assistant_message: 'ordinary typed chat',
    transcript_path: '/must-not-read/transcript.jsonl' }, { VOICE_STATE_DIR: dir, PORT: String(port) });
  assert.equal(posts.length, 0);
});

test('StopFailure uses only fresh pending IDs and does not forward raw failure text', async t => {
  const dir = state(t); const { posts, port } = await receiver(t);
  for (const age of [0, 120_000, 130_000, -60_000]) {
    writePrivateJson(path.join(dir, 'pending-request.json'), { id: 'spike-1', sentAtMs: Date.now() - age });
    await invoke(stopHook, { hook_event_name: 'StopFailure', error: 'rate_limit',
      error_details: 'must-not-forward', last_assistant_message: 'must-not-forward' },
    { VOICE_STATE_DIR: dir, PORT: String(port) });
  }
  assert.equal(posts.length, 1);
  assert.equal(posts[0].body.id, 'spike-1');
  assert.equal(posts[0].body.failed, true);
  assert.equal(posts[0].body.matchedBy, 'pending');
  assert.equal(posts[0].body.error, 'rate_limit');
  assert.ok(!JSON.stringify(posts[0].body).includes('must-not-forward'));
});

test('unreachable receiver and insecure hook tokens still leave hook exit status zero', async t => {
  const dir = state(t); const { posts, port } = await receiver(t);
  for (const mode of [0o644, 0o400]) {
    chmodSync(path.join(dir, 'hook-token'), mode);
    await invoke(stopHook, { hook_event_name: 'Stop', last_assistant_message: '[voice-reply:spike-1] pong' },
      { VOICE_STATE_DIR: dir, PORT: String(port) });
  }
  assert.equal(posts.length, 0);
  chmodSync(path.join(dir, 'hook-token'), 0o600);
  const closed = http.createServer(); closed.listen(0, '127.0.0.1'); await once(closed, 'listening');
  const closedPort = closed.address().port; await new Promise(resolve => closed.close(resolve));
  await invoke(stopHook, { hook_event_name: 'Stop', last_assistant_message: '[voice-reply:spike-1] pong' },
    { VOICE_STATE_DIR: dir, PORT: String(closedPort) });
});

test('hook token loader rejects symlinks and never includes fake token contents in errors', t => {
  const dir = state(t); const tokenPath = path.join(dir, 'hook-token');
  symlinkSync(tokenPath, path.join(dir, 'link'));
  for (const candidate of [path.join(dir, 'link'), path.join(dir, 'missing')]) {
    assert.throws(() => loadHookToken(candidate), error => !error.message.includes(fakeToken));
  }
  chmodSync(tokenPath, 0o644);
  assert.throws(() => loadHookToken(tokenPath), error => /mode 0644/.test(error.message) && !error.message.includes(fakeToken));
});

test('hook uses a five-second abort signal and treats fetch failures silently', async t => {
  const dir = state(t); let calls = 0;
  const result = await stopVoiceReply({ env: { VOICE_STATE_DIR: dir, PORT: '4791' },
    input: { hook_event_name: 'Stop', last_assistant_message: '[voice-reply:test-1] pong' },
    fetchImpl: async (url, options) => { calls++; assert.ok(options.signal instanceof AbortSignal);
      assert.equal(options.redirect, 'error'); throw new Error(fakeToken); } });
  assert.equal(result, false); assert.equal(calls, 1);
});


test('malformed hook stdin and invalid reply tags stay silent without HTTP calls', async t => {
  const dir = state(t); const { posts, port } = await receiver(t);
  const env = { VOICE_STATE_DIR: dir, PORT: String(port) };
  await invoke(stopHook, '{not-json', env, { raw: true });
  for (const message of ['prefix [voice-reply:test-1] reply', '[voice-reply:invalid/id] reply', 42]) {
    await invoke(stopHook, { hook_event_name: 'Stop', last_assistant_message: message }, env);
  }
  assert.equal(posts.length, 0);
});

test('StopFailure drops unknown raw error strings and posts only an allowlisted category', async t => {
  const dir = state(t); let body;
  writePrivateJson(path.join(dir, 'pending-request.json'), { id: 'test-1', sentAtMs: 1000 });
  const result = await stopVoiceReply({ env: { VOICE_STATE_DIR: dir }, now: () => 2000,
    input: { hook_event_name: 'StopFailure', error: fakeToken, error_details: fakeToken, last_assistant_message: fakeToken },
    fetchImpl: async (url, options) => { body = JSON.parse(options.body); return new Response('{}'); } });
  assert.equal(result, true); assert.equal(body.id, 'test-1'); assert.equal(body.error, 'unknown');
  assert.ok(!JSON.stringify(body).includes(fakeToken));
});


test('StopFailure uses the configured reply window after 90 seconds', async t => {
  const dir = state(t); writePrivateJson(path.join(dir, 'pending-request.json'), { id: 'late-1', sentAtMs: 1000 });
  let calls = 0;
  const fetchImpl = async () => { calls++; return new Response('{}'); };
  const options = { input: { hook_event_name: 'StopFailure', error: 'rate_limit' }, now: () => 151000, fetchImpl };
  assert.equal(await stopVoiceReply({ ...options, env: { VOICE_STATE_DIR: dir, VOICE_REPLY_TIMEOUT_MS: '180000' } }), true);
  assert.equal(await stopVoiceReply({ ...options, env: { VOICE_STATE_DIR: dir } }), false);
  assert.equal(calls, 1);
});
