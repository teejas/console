import type { TestContext } from 'node:test';
import type { SessionSocketTransportOptions } from '../src/session-socket-transport.ts';
import type { Socket } from 'node:net';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventEmitter, once } from 'node:events';
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { SessionSocketTransport, loadSocketRegistration, registerSocket, readTarget, validateSocketEndpoint } from '../src/session-socket-transport.ts';
const target = { state: 'live', address: 'term-secretary', status: { app: 'claude-code', state: 'idle' } };
async function fixture(t: TestContext) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'phase2-sock-')); chmodSync(dir, 0o700);
  const socketPath = path.join(dir, 'f.sock'), frames: string[] = [];
  const server = net.createServer(socket => { let frame = ''; socket.on('data', data => frame += data); socket.on('end', () => frames.push(frame)); });
  server.listen(socketPath); await once(server, 'listening'); chmodSync(socketPath, 0o600);
  const reg = { sessionId: 'session-secretary', terminalId: target.address, interactivePid: process.pid, socketPath };
  registerSocket(dir, reg);
  t.after(async () => { await new Promise(resolve => server.close(resolve)); rmSync(dir, { recursive: true, force: true }); });
  return { dir, reg, frames, server, transport: (options?: Partial<SessionSocketTransportOptions>) => new SessionSocketTransport({ stateDir: dir, readTargetImpl: async () => target, ...options }) };
}
test('session socket binds one NDJSON user frame to its registration and writes before ack', async t => {
  const f = await fixture(t); let writing = false;
  const result = await f.transport().send({ text: 'Hello\n世界', onWriting: reg => { writing = true; assert.deepEqual(reg, f.reg); } });
  assert.equal(writing, true); assert.equal(result.status, 'written'); assert.equal(result.acknowledged, false);
  while (!f.frames.length) await new Promise(resolve => setImmediate(resolve));
  const payload = JSON.parse(f.frames[0]);
  assert.equal(f.frames[0].split('\n').length, 2); assert.equal(payload.session_id, f.reg.sessionId);
  assert.equal(payload.type, 'user'); assert.equal(payload.from, 'console-voice'); assert.equal(payload.priority, 'next');
  assert.match(payload.msg_id, /^[0-9a-f-]{36}$/); assert.deepEqual(payload.message, { role: 'user', content: 'Hello\n世界' });
  assert.equal('auth' in payload, false); assert.deepEqual(loadSocketRegistration(f.dir), f.reg);
});
test('socket rejects missing/invalid/private registration, dead/blocked/mismatched target and dead PID', async t => {
  const f = await fixture(t), send = (options?: Partial<SessionSocketTransportOptions>) => f.transport(options).send({ text: 'x' });
  assert.equal((await send({ readTargetImpl: async () => null })).status, 'target_down');
  assert.equal((await send({ readTargetImpl: async () => { throw new Error('private path'); } })).status, 'target_down');
  assert.equal((await send({ readTargetImpl: async () => ({ ...target, address: 'other' }) })).reason, 'terminal_mismatch');
  assert.equal((await send({ readTargetImpl: async () => ({ ...target, status: { ...target.status, state: 'blocked' } }) })).kind, 'permission');
  assert.equal((await send({ readTargetImpl: async () => ({ ...target, status: { ...target.status, state: 'unknown' } }) })).reason, 'target_unavailable');
  assert.equal((await send({ killImpl: () => { throw new Error('private PID'); } })).reason, 'stale_pid');
  for (const content of ['{}', 'not json']) {
    writeFileSync(path.join(f.dir, 'secretary-socket.json'), content); assert.equal((await send()).reason, 'unregistered');
  }
  registerSocket(f.dir, f.reg); chmodSync(path.join(f.dir, 'secretary-socket.json'), 0o644);
  assert.equal((await send()).reason, 'unregistered');
  rmSync(path.join(f.dir, 'secretary-socket.json')); assert.equal((await send()).reason, 'unregistered');
  assert.equal(f.frames.length, 0);
});
test('endpoint checks reject symlinks and permission drift; no sensitive details in errors', async t => {
  const f = await fixture(t);
  for (const mode of [0o644, 0o700]) { chmodSync(f.reg.socketPath, mode); assert.equal((await f.transport().send({ text: 'x' })).reason, 'unsafe_endpoint'); }
  chmodSync(f.reg.socketPath, 0o600); chmodSync(f.dir, 0o755);
  assert.throws(() => validateSocketEndpoint(f.reg.socketPath), /unsafe_endpoint/); chmodSync(f.dir, 0o700);
  const link = path.join(f.dir, 'link.sock'); symlinkSync(f.reg.socketPath, link);
  assert.throws(() => registerSocket(f.dir, { ...f.reg, socketPath: link }), /unsafe_endpoint/);
  assert.throws(() => validateSocketEndpoint(path.join(f.dir, 'missing')), /endpoint_unavailable/);
  assert.equal((await f.transport().send({ text: 'x'.repeat(1_000_001) })).reason, 'invalid_request');
  assert.equal((await f.transport().send({ text: '' })).reason, 'invalid_request');
  assert.equal((await f.transport().send({ text: 'x', signal: AbortSignal.abort() })).reason, 'cancelled');
});
test('explicit connection state classifies error, timeout, close and abort without post-connect fallback', async t => {
  const f = await fixture(t);
  for (const connect of [false, true]) for (const event of ['error', 'close', 'timeout', 'abort']) {
    const controller = new AbortController();
    const result = await f.transport({ timeoutMs: 2, connectImpl: () => {
      const socket = new EventEmitter() as EventEmitter & { destroy: () => void; end: () => void }; socket.destroy = () => {}; socket.end = () => {};
      queueMicrotask(() => { if (connect) socket.emit('connect');
        if (event === 'abort') controller.abort(); else if (event !== 'timeout') socket.emit(event); });
      return socket as unknown as Socket;
    } }).send({ text: 'x', signal: controller.signal });
    assert.equal(result.status, connect ? 'post_write' : 'pre_write', `${connect}/${event}`);
    assert.equal(result.connected, connect); assert.equal(result.flushed, false);
  }
  assert.equal((await f.transport({ connectImpl: () => { throw new Error(); } }).send({ text: 'x' })).status, 'pre_write');
});
test('readTarget uses bounded shell-free hc argv and fails closed for invalid IO', async () => {
  for (const mode of ['ok', 'invalid', 'error', 'throw']) {
    const value = await readTarget({ terminal: 'secretary', execFileImpl: (bin, args, options, cb) => {
      assert.equal(bin, 'hc'); assert.deepEqual(args, ['get', 'secretary', '--json']); assert.equal(options.shell, false);
      if (mode === 'throw') throw new Error();
      cb(mode === 'error' ? new Error() : null, mode === 'invalid' ? 'bad' : JSON.stringify(target));
    } });
    assert.deepEqual(value, mode === 'ok' ? target : null);
  }
});
