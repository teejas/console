import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import type { AddressInfo } from 'node:net';
import http from 'node:http';
import { once } from 'node:events';
import { createTelemetry } from '../src/telemetry.ts';
import { createAppServer, main } from '../src/server.mjs';
import { loadConfig } from '../src/config.ts';
import { createJsonlLogger } from '../src/log.ts';

interface OtlpLogRecord {
  body: { stringValue: string };
  attributes: Array<{ key: string; value: { stringValue?: string; intValue?: number } }>;
}

interface OtlpLogPayload {
  resourceLogs?: Array<{ scopeLogs?: Array<{ logRecords: OtlpLogRecord[] }> }>;
}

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
  const stored = readFileSync(config.logPath, 'utf8').trim().split('\n').map(JSON.parse as (text: string) => { event: string });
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
  const { OrchestratorTransport, sanitizeHcStderr } = await import('../src/orchestrator-transport.ts');
  const { redactSecrets, containsSecret } = await import('../src/secret-redaction.ts');
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'hc-secret-log-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const output: string[] = [], config = loadConfig({ VOICE_STATE_DIR: stateDir });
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

async function logReceiver(t: TestContext) {
  const records: OtlpLogRecord[] = [], server = http.createServer((req, res) => {
    let text = ''; req.on('data', chunk => { text += chunk; }); req.on('end', () => {
      const payload = JSON.parse(text) as OtlpLogPayload;
      for (const resource of payload.resourceLogs ?? []) for (const scope of resource.scopeLogs ?? []) records.push(...scope.logRecords);
      res.end('{}');
    });
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { records, endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

test('JSONL logger reuses the SDK for plain message and serialized-record bodies with the same attribute filter', async t => {
  const receiver = await logReceiver(t), stateDir = mkdtempSync(path.join(os.tmpdir(), 'jsonl-otlp-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const config = loadConfig({ VOICE_STATE_DIR: stateDir }), output: string[] = [];
  const telemetry = createTelemetry({ env: { OTEL_EXPORTER_OTLP_ENDPOINT: receiver.endpoint } }); t.after(() => telemetry.close());
  const logger = createJsonlLogger(config, { telemetry, output: { write: line => output.push(line) } });
  const entries = [{ event: 'server.ready', message: 'Plain server message.', model: 'example-model', 'http.status_code': 200, unlisted: 'local detail' },
    { event: 'session.ready', duration_ms: 25 }];
  for (const entry of entries) logger(entry);
  await telemetry.flush();
  assert.deepEqual(receiver.records.map(record => record.body.stringValue), [entries[0].message, JSON.stringify(entries[1])]);
  const attrs = (record: OtlpLogRecord) => Object.fromEntries(record.attributes.map(({ key, value }) => [key, value.stringValue ?? value.intValue]));
  assert.deepEqual(attrs(receiver.records[0]), { 'event.name': 'server.log', model: 'example-model', 'http.status_code': 200 });
  assert.equal(attrs(receiver.records[1]).duration_ms, 25);
  assert.deepEqual(output.map(line => JSON.parse(line)), entries);
  assert.deepEqual(readFileSync(config.logPath, 'utf8').trim().split('\n').map(JSON.parse as (text: string) => { event: string }), entries);
});

test('OTLP failure preserves local log output and drop diagnostics do not recursively re-export', t => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'jsonl-fail-open-')); t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const config = loadConfig({ VOICE_STATE_DIR: stateDir }), output: string[] = []; let calls = 0, logger!: ReturnType<typeof createJsonlLogger>;
  logger = createJsonlLogger(config, { output: { write: line => output.push(line) }, telemetry: { log() {
    calls++; logger({ event: 'telemetry.dropped', error_class: 'log_queue_full' }); throw new Error('synthetic exporter failure');
  } } });
  assert.doesNotThrow(() => logger({ event: 'server.ready', message: 'Still recorded locally.' }));
  assert.equal(calls, 1); assert.equal(output.length, 2);
  assert.deepEqual(readFileSync(config.logPath, 'utf8').trim().split('\n').map(JSON.parse as (text: string) => { event: string }).map(row => row.event), ['server.ready', 'telemetry.dropped']);
});

test('main wires its existing SDK to the default JSONL logger', async t => {
  const receiver = await logReceiver(t), stateDir = mkdtempSync(path.join(os.tmpdir(), 'jsonl-main-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const previous = process.env.OTEL_EXPORTER_OTLP_ENDPOINT; process.env.OTEL_EXPORTER_OTLP_ENDPOINT = receiver.endpoint;
  t.after(() => { if (previous === undefined) delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT; else process.env.OTEL_EXPORTER_OTLP_ENDPOINT = previous; });
  const config = { ...loadConfig({ VOICE_STATE_DIR: stateDir, VOICE_MODE: 'responses' }), port: 0 }; let telemetry!: ReturnType<typeof createTelemetry>;
  const server = main({ config, apiKey: 'synthetic-key', createServer: options => { telemetry = options.telemetry!; return createAppServer(options); } });
  t.after(async () => { await server.shutdown(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  await once(server, 'listening'); await telemetry.flush();
  const copies = receiver.records.filter(record => record.attributes.some(attr => attr.key === 'event.name' && attr.value.stringValue === 'server.log'));
  assert.equal(copies.length, 1); assert.equal(JSON.parse(copies[0].body.stringValue).event, 'server.listening');
});
