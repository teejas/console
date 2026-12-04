import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { z } from 'zod';
import { loadPrivateFile } from './config.mjs';
import { writePrivateJson } from './private-state.mjs';

const bounded = z.string().min(1).max(256).refine(value => !/[\x00-\x1f]/.test(value));
export const socketRegistrationSchema = z.object({
  sessionId: bounded, terminalId: bounded, interactivePid: z.number().int().positive(),
  socketPath: z.string().min(1).max(1024).refine(value => path.isAbsolute(value) && !value.includes('\0')),
  claudeVersion: z.string().max(80).regex(/^[A-Za-z0-9 .()+_-]*$/).optional(),
}).strict();
export const TESTED_CLAUDE_SOCKET_VERSIONS = ['2.1.335', '2.1.336'];

export function validateSocketEndpoint(socketPath) {
  let endpoint, parent;
  try { endpoint = lstatSync(socketPath); parent = lstatSync(path.dirname(socketPath)); }
  catch { throw new Error('endpoint_unavailable'); }
  const uid = process.getuid();
  if (!endpoint.isSocket() || !parent.isDirectory() || endpoint.uid !== uid || parent.uid !== uid
      || (endpoint.mode & 0o777) !== 0o600 || (parent.mode & 0o777) !== 0o700) throw new Error('unsafe_endpoint');
}
export function loadSocketRegistration(stateDir) {
  return socketRegistrationSchema.parse(JSON.parse(loadPrivateFile(path.join(stateDir, 'secretary-socket.json'),
    { exactMode: 0o600, requireOwner: true })));
}
export function registerSocket(stateDir, body) {
  const reg = socketRegistrationSchema.parse(body);
  validateSocketEndpoint(reg.socketPath);
  writePrivateJson(path.join(stateDir, 'secretary-socket.json'), reg);
  return reg;
}

/** @param {any} [options] */
export function readTarget({ hcBin = 'hc', terminal = 'orch', execFileImpl = execFile, signal, timeoutMs = 700 } = {}) {
  return new Promise(resolve => {
    try {
      execFileImpl(hcBin, ['get', terminal, '--json'], { encoding: 'utf8', shell: false, timeout: timeoutMs,
        maxBuffer: 64 * 1024, signal }, (error, stdout) => {
        try { resolve(error ? null : JSON.parse(stdout)); } catch { resolve(null); }
      });
    } catch { resolve(null); }
  });
}

export class SessionSocketTransport {
  /** @param {any} [options] */
  constructor({ stateDir, timeoutMs = 5000, readTargetImpl = readTarget, killImpl = process.kill,
    connectImpl = net.createConnection } = {}) {
    this.stateDir = stateDir; this.timeoutMs = timeoutMs; this.readTargetImpl = readTargetImpl;
    this.killImpl = killImpl; this.connectImpl = connectImpl;
  }
  /** @param {any} request */
  async send({ text, signal, settings, onWriting = () => {} }) {
    let reg, target;
    const pre = reason => ({ status: 'pre_write', reason });
    try { reg = loadSocketRegistration(this.stateDir); } catch { return pre('unregistered'); }
    try { target = await this.readTargetImpl({ signal, timeoutMs: settings?.presendMs }); }
    catch { return { status: 'target_down' }; }
    if (target?.state !== 'live' || target.status?.app !== 'claude-code') return { status: 'target_down' };
    const terminalState = target.status.state;
    if (terminalState === 'blocked') return { status: 'blocked', kind: target.status.kind === 'question' ? 'question' : 'permission' };
    if (!['idle', 'done', 'working'].includes(terminalState)) return pre('target_unavailable');
    if (target.address !== reg.terminalId) return pre('terminal_mismatch');
    try { this.killImpl(reg.interactivePid, 0); } catch { return pre('stale_pid'); }
    try { validateSocketEndpoint(reg.socketPath); } catch (error) { return pre(error.message); }
    const frame = `${JSON.stringify({ type: 'user', from: 'console-voice', priority: 'next', msg_id: randomUUID(),
      session_id: reg.sessionId, message: { role: 'user', content: text } })}\n`;
    if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(frame) > 1_000_000) return pre('invalid_request');
    if (signal?.aborted) return pre('cancelled');
    onWriting(reg, terminalState);
    return new Promise(resolve => {
      let socket, connected = false, flushed = false, finished = false;
      const finish = reason => {
        if (finished) return;
        finished = true; clearTimeout(timer); signal?.removeEventListener('abort', abort); socket?.destroy();
        resolve(reason ? { status: connected ? 'post_write' : 'pre_write', reason, connected, flushed, terminalState }
          : { status: 'written', acknowledged: false, connected, flushed, terminalState });
      };
      const abort = () => finish('cancelled');
      const timer = setTimeout(() => finish(connected ? 'send_timeout' : 'connect_failed'), this.timeoutMs);
      signal?.addEventListener('abort', abort, { once: true });
      try {
        socket = this.connectImpl({ path: reg.socketPath });
        socket.on('error', () => finish('connect_failed'));
        socket.on('data', () => {});
        socket.on('connect', () => {
          connected = true;
          socket.end(frame, () => { flushed = true; finish(); });
        });
        socket.on('close', () => finish('connection_closed'));
      } catch { finish('connect_failed'); }
    });
  }
}
