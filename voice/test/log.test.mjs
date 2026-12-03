import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '../src/config.mjs';
import { createJsonlLogger } from '../src/log.mjs';

test('log config has the active-minute rate and a configurable file inside the state dir', () => {
  const config = loadConfig({ VOICE_STATE_DIR: '/fake/state' });
  assert.equal(config.liveUsdPerMinute, 0.05); assert.equal(config.logPath, '/fake/state/server.jsonl');
  const custom = loadConfig({ VOICE_STATE_DIR: '/fake/state', VOICE_LOG_FILE: '/fake/state/custom.jsonl', VOICE_USD_PER_MINUTE: '0.12' });
  assert.equal(custom.liveUsdPerMinute, 0.12); assert.equal(custom.logPath, '/fake/state/custom.jsonl');
  for (const rate of ['-0.1', 'NaN', 'Infinity']) assert.throws(() => loadConfig({ VOICE_USD_PER_MINUTE: rate }));
  assert.throws(() => loadConfig({ VOICE_STATE_DIR: '/fake/state', VOICE_LOG_FILE: '/elsewhere/events.jsonl' }));
});

test('JSONL log appends across logger restarts, preserves stdout and repairs file mode to 0600', t => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'voice-log-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const config = loadConfig({ VOICE_STATE_DIR: stateDir }), lines = [];
  writeFileSync(config.logPath, '{"event":"previous"}\n', { mode: 0o644 });
  const first = createJsonlLogger(config, { output: { write: line => lines.push(line) } });
  first({ event: 'session.usage', usageSeconds: 60, estUsd: 0.05 });
  const second = createJsonlLogger(config, { output: { write: line => lines.push(line) } });
  second({ event: 'restarted' });
  const stored = readFileSync(config.logPath, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(stored, [{ event: 'previous' }, { event: 'session.usage', usageSeconds: 60, estUsd: 0.05 }, { event: 'restarted' }]);
  assert.equal(statSync(config.logPath).mode & 0o777, 0o600); assert.equal(lines.length, 2);
});

test('logger refuses a symlink and a log path outside its private state dir', t => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'voice-log-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const target = path.join(stateDir, 'target'); writeFileSync(target, 'unchanged');
  const config = loadConfig({ VOICE_STATE_DIR: stateDir }); symlinkSync(target, config.logPath);
  assert.throws(() => createJsonlLogger(config)); assert.equal(readFileSync(target, 'utf8'), 'unchanged');
  assert.throws(() => createJsonlLogger({ ...config, logPath: path.join(stateDir, '..', 'outside') }));
});

test('hc diagnostics redact every collector token shape before writing server.jsonl and stdout', async t => {
  const { OrchestratorTransport, sanitizeHcStderr } = await import('../src/orchestrator-transport.mjs');
  const { redactSecrets, containsSecret } = await import('../src/secret-redaction.mjs');
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'hc-secret-log-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const output = [], config = loadConfig({ VOICE_STATE_DIR: stateDir });
  const logger = createJsonlLogger(config, { output: { write: line => output.push(line) } });
  const tokens = [
    ...['ghp_', 'gho_', 'ghu_', 'ghs_', 'ghr_', 'github_pat_'].map(prefix => prefix + 'FAKE123456789'),
    ...['xoxa-', 'xoxb-', 'xoxp-', 'xoxr-', 'xoxs-'].map(prefix => prefix + 'fake-123456789'),
    ...['AKIA', 'ASIA'].map(prefix => prefix + 'A'.repeat(16)),
    'eyJmYWtl.eyJmYWtl.c2lnbmF0dXJl', 'A'.repeat(40), 'B'.repeat(39) + '=', 'C'.repeat(38) + '==',
  ];
  for (const token of tokens) {
    assert.equal(containsSecret(token), true); assert.equal(redactSecrets(token), '[redacted]');
    for (const firstLine of [false, true]) assert.ok(!sanitizeHcStderr(`plain ${token} trailing\nmore`, [], { firstLine }).includes(token));
    const transport = new OrchestratorTransport({ execFileImpl: (_file, _args, _options, callback) => {
      callback(Object.assign(new Error('fixture failure'), { code: 23 }), '', `unlabelled ${token} trailing\n${token}`);
    } });
    const result = await transport.send({ requestId: 'v-redaction', text: 'mock request', retry: false,
      onProgress: row => logger({ event: 'transport.progress', ...row }) });
    logger({ event: 'delivery.failed', hc: result.hc });
  }
  const stored = readFileSync(config.logPath, 'utf8');
  for (const token of tokens) { assert.ok(!stored.includes(token)); assert.ok(!output.join('').includes(token)); }
  assert.match(stored, /\[redacted\]/); assert.ok(stored.includes('unlabelled'));
  assert.equal(redactSecrets('plain safe-id'), 'plain safe-id');
  assert.equal(redactSecrets('A'.repeat(40) + ' ' + 'B'.repeat(40)), '[redacted] [redacted]');
});
