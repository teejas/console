#!/usr/bin/env node
// Spike against Claude Code 2.1.335. Socket closure is not a delivery receipt.
import { randomUUID } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import net from 'node:net';
import { dirname, isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export interface SendToSessionOptions {
  token?: string;
  timeoutMs?: number;
}

export interface SendToSessionResult {
  status: 'written';
  acknowledged: false;
  messageId: string;
}

export async function sendToSession(socketPath: string, text: string, { token, timeoutMs = 5000 }: SendToSessionOptions = {}): Promise<SendToSessionResult> {
  if (typeof socketPath !== 'string' || !isAbsolute(socketPath) || socketPath.includes('\0')
      || typeof text !== 'string' || !text.trim() || !Number.isFinite(timeoutMs) || timeoutMs <= 0
      || (token !== undefined && (typeof token !== 'string' || !token))) {
    throw new Error('invalid_arguments');
  }
  const messageId = randomUUID();
  const message = { type: 'user', message: { role: 'user', content: text },
    from: 'console-voice', priority: 'next', msg_id: messageId };
  const auth = token === undefined ? '' : `${JSON.stringify({ type: 'auth', token })}\n`;
  const frame = `${auth}${JSON.stringify(message)}\n`;
  if (Buffer.byteLength(frame) > 1_000_000) throw new Error('message_too_large');

  // Limit accidental disclosure to an unsafe endpoint. This does not authenticate
  // the receiver process or protect against another process running as this user.
  let endpoint, parent;
  try { [endpoint, parent] = await Promise.all([lstat(socketPath), lstat(dirname(socketPath))]); }
  catch { throw new Error('endpoint_unavailable'); }
  const uid = process.getuid?.();
  if (uid === undefined || !endpoint.isSocket() || !parent.isDirectory()
      || endpoint.uid !== uid || parent.uid !== uid
      || (endpoint.mode & 0o077) !== 0 || (parent.mode & 0o077) !== 0) {
    throw new Error('unsafe_endpoint');
  }

  return new Promise((resolvePromise, reject) => {
    const socket = net.createConnection({ path: socketPath });
    let finished = false, flushed = false;
    const finish = (error?: string): void => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(new Error(error));
      else resolvePromise({ status: 'written', acknowledged: false, messageId });
    };
    const timer = setTimeout(() => finish('send_timeout'), timeoutMs);
    socket.on('error', () => finish('connection_failed'));
    // Drain any data; this protocol has no in-band delivery acknowledgement.
    socket.on('data', () => {});
    socket.on('connect', () => socket.end(frame, () => { flushed = true; }));
    socket.on('close', () => finish(flushed ? undefined : 'connection_closed_before_write'));
  });
}

async function main(args: string[]): Promise<void> {
  if (args.length === 1 && args[0] === '--help') {
    process.stdout.write('Usage: send-to-session.mjs <socket> <text>\n'
      + 'macOS/Linux spike; target must allow inbound messages.\n'
      + 'Optional auth: set CLAUDE_CODE_MESSAGING_SOCKET to the target and\n'
      + 'CLAUDE_CODE_MESSAGING_TOKEN to its token. Success means written only.\n');
    return;
  }
  if (args.length !== 2) throw new Error('invalid_arguments');
  const [socketPath, text] = args;
  const token = process.env.CLAUDE_CODE_MESSAGING_SOCKET === socketPath
    ? process.env.CLAUDE_CODE_MESSAGING_TOKEN : undefined;
  process.stdout.write(`${JSON.stringify(await sendToSession(socketPath, text, { token }))}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { await main(process.argv.slice(2)); }
  catch (error) {
    const codes = new Set(['invalid_arguments', 'message_too_large', 'endpoint_unavailable',
      'unsafe_endpoint', 'send_timeout', 'connection_failed', 'connection_closed_before_write']);
    const message = error instanceof Error ? error.message : '';
    process.stderr.write(`send-to-session: ${codes.has(message) ? message : 'unexpected_failure'}\n`);
    process.exitCode = 1;
  }
}
