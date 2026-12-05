import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { sendToSession, type SendToSessionOptions } from '../bin/send-to-session.ts';

const exec = promisify(execFile);
const script = fileURLToPath(new URL('../bin/send-to-session.ts', import.meta.url));
const cli = (args: string[], env: NodeJS.ProcessEnv = {}) => exec(process.execPath, [script, ...args], {
  env: { ...process.env, CLAUDE_CODE_MESSAGING_SOCKET: '', CLAUDE_CODE_MESSAGING_TOKEN: '', ...env },
});

async function inbox(t: TestContext, handler: (socket: net.Socket) => void) {
  const directory = await mkdtemp(join(tmpdir(), 'voice-sock-'));
  await chmod(directory, 0o700);
  const path = join(directory, 'inbox.sock');
  const clients = new Set<net.Socket>();
  const server = net.createServer({ allowHalfOpen: true }, socket => {
    clients.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => clients.delete(socket));
    handler(socket);
  });
  t.after(async () => {
    for (const socket of clients) socket.destroy();
    await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  server.listen(path);
  await once(server, 'listening');
  await chmod(path, 0o600);
  return { path, directory };
}

test('writes one JSON line preserving Unicode, newlines, and command-looking text', async t => {
  let received = '';
  const { path } = await inbox(t, socket => {
    socket.setEncoding('utf8');
    socket.on('data', chunk => { received += chunk; });
    socket.on('end', () => socket.end());
  });
  const text = 'Voice: café 🎙️\n/compact\n"quote" $(echo no-shell)';
  const result = await sendToSession(path, text);
  const lines = received.trimEnd().split('\n');
  assert.equal(lines.length, 1);
  const message = JSON.parse(lines[0]);
  assert.equal(message.type, 'user');
  assert.deepEqual(message.message, { role: 'user', content: text });
  assert.equal(message.from, 'console-voice');
  assert.equal(message.priority, 'next');
  assert.equal(message.msg_id, result.messageId);
  assert.deepEqual(result, { status: 'written', acknowledged: false, messageId: message.msg_id });
});

test('optional auth is the first line and is never returned as a receipt', async t => {
  let received = '';
  const { path } = await inbox(t, socket => {
    socket.on('data', chunk => { received += chunk; });
    socket.on('end', () => socket.end());
  });
  const token = 'test-only-value';
  const result = await sendToSession(path, 'hello', { token });
  const lines = received.trimEnd().split('\n').map(line => JSON.parse(line));
  assert.equal(lines.length, 2);
  assert.deepEqual(lines[0], { type: 'auth', token });
  assert.equal(lines[1].message.content, 'hello');
  assert.ok(!JSON.stringify(result).includes(token));
});

test('times out if a receiver keeps the connection open after EOF', async t => {
  const { path } = await inbox(t, socket => socket.resume());
  await assert.rejects(sendToSession(path, 'hello', { timeoutMs: 30 }), /^Error: send_timeout$/);
});

test('rejects symlinks and endpoints accessible to another user', async t => {
  let connections = 0;
  const { path, directory } = await inbox(t, socket => { connections++; socket.end(); });
  const link = join(directory, 'link.sock');
  await symlink(path, link);
  await assert.rejects(sendToSession(link, 'hello'), /^Error: unsafe_endpoint$/);
  await chmod(path, 0o666);
  await assert.rejects(sendToSession(path, 'hello'), /^Error: unsafe_endpoint$/);
  await chmod(path, 0o600);
  await chmod(directory, 0o755);
  await assert.rejects(sendToSession(path, 'hello'), /^Error: unsafe_endpoint$/);
  assert.equal(connections, 0);
});

test('rejects regular files, missing endpoints, invalid arguments, and oversized frames', async t => {
  const { directory } = await inbox(t, socket => socket.end());
  const file = join(directory, 'regular');
  await writeFile(file, '', { mode: 0o600 });
  await assert.rejects(sendToSession(file, 'hello'), /^Error: unsafe_endpoint$/);
  await assert.rejects(sendToSession(join(directory, 'missing'), 'hello'), /^Error: endpoint_unavailable$/);
  const invalidCases: [string, string, SendToSessionOptions?][] = [['relative', 'hello'], [file, ' '], [file, 'hello', { timeoutMs: 0 }]];
  for (const [path, text, options] of invalidCases) {
    await assert.rejects(sendToSession(path, text, options), /^Error: invalid_arguments$/);
  }
  await assert.rejects(sendToSession(file, '🎙️'.repeat(200_000)), /^Error: message_too_large$/);
});

test('CLI reports help and sanitized argument errors without exposing input', async () => {
  const help = await cli(['--help']);
  assert.match(help.stdout, /^Usage: send-to-session\.mjs <socket> <text>/);
  assert.equal(help.stderr, '');
  for (const args of [[], ['--help', 'private-input'], ['relative', 'private-input']]) {
    await assert.rejects(cli(args), (error: unknown) => {
      const err = error as { code?: unknown; stdout?: unknown; stderr?: unknown };
      assert.equal(err.code, 1);
      assert.equal(err.stdout, '');
      assert.equal(err.stderr, 'send-to-session: invalid_arguments\n');
      return true;
    });
  }
});

test('CLI sends environment auth only to the matching target and reports written only', async t => {
  for (const matches of [true, false]) {
    let received = '';
    const { path } = await inbox(t, socket => {
      socket.on('data', chunk => { received += chunk; });
      socket.on('end', () => socket.end());
    });
    const token = 'cli-test-only-value';
    const result = await cli([path, 'private-input'], {
      CLAUDE_CODE_MESSAGING_SOCKET: matches ? path : '/unrelated/session.sock',
      CLAUDE_CODE_MESSAGING_TOKEN: token,
    });
    assert.equal(result.stderr, '');
    const lines = received.trimEnd().split('\n').map(line => JSON.parse(line));
    assert.equal(lines.length, matches ? 2 : 1);
    if (matches) assert.deepEqual(lines.shift(), { type: 'auth', token });
    assert.equal(lines[0].message.content, 'private-input');
    assert.deepEqual(JSON.parse(result.stdout), {
      status: 'written', acknowledged: false, messageId: lines[0].msg_id,
    });
    for (const value of [path, token, 'private-input']) assert.ok(!result.stdout.includes(value));
  }
});
