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
