import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createTelemetry, formatTraceparent, parseTraceparent, safeAttributes } from '../src/telemetry.mjs';

const parent = `00-${'a'.repeat(32)}-${'b'.repeat(16)}-01`;

async function sink(t, handler) {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}`;
}

test('W3C version 00 parses and formats without accepting zero IDs or malformed context', () => {
  assert.deepEqual(parseTraceparent(parent), { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), traceFlags: 1 });
  assert.equal(formatTraceparent(parseTraceparent(parent)), parent);
  assert.equal(formatTraceparent({ ...parseTraceparent(parent), traceFlags: 0 }), parent.slice(0, -2) + '00');
  for (const bad of [undefined, null, '', parent.toUpperCase(), `${parent}\n`, ` ${parent}`, `${parent}-extra`,
    parent.replace(/^00/, 'ff'), parent.replace('a'.repeat(32), '0'.repeat(32)), parent.replace('b'.repeat(16), '0'.repeat(16))]) {
    assert.equal(parseTraceparent(bad), null);
  }
  assert.throws(() => formatTraceparent({ traceId: '0'.repeat(32), spanId: 'b'.repeat(16) }));
  assert.throws(() => formatTraceparent({ ...parseTraceparent(parent), traceFlags: 256 }));
});

test('mock OTLP sink receives a parented span, delta counter and blank log with only safe attributes', async t => {
  const received = [];
  let complete;
  const done = new Promise(resolve => { complete = resolve; });
  const endpoint = await sink(t, (req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      received.push({ url: req.url, type: req.headers['content-type'], body: JSON.parse(body) });
      res.end('{}'); if (received.length === 3) complete();
    });
  });
  const telemetry = createTelemetry({ env: { OTEL_EXPORTER_OTLP_ENDPOINT: endpoint }, maxInFlight: 3,
    resource: { 'service.version': '1.0', 'user.email': 'private@example.invalid' } });
  t.after(() => telemetry.close());
  const attrs = { 'orch.session_id': 'fake-session', correlation_id: 'v-fake-1', duration_ms: 42,
    transcript: 'PRIVATE_TRANSCRIPT', prompt: 'PRIVATE_PROMPT', reply: 'PRIVATE_REPLY',
    'tool.input': 'PRIVATE_TOOL_INPUT', 'user.email': 'private@example.invalid',
    'organization.id': 'private-org', api_key: 'PRIVATE_SECRET',
    model: 'sk-fakeSecret12345678', error_class: 'Bearer fake-token',
    tool_name_safe: 'eyJmYWtl.eyJmYWtl.c2lnbmF0dXJl', 'service.namespace': 'ghp_FAKESECRET123456',
    'bash_command_class': 'github_pat_FAKESECRET123456', 'host.arch': 'AKIA1234567890123456',
    'executor.harness': 'xoxb-1234567890-FAKESECRET',
    'executor.status': 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYFAKEKEY123',
    'os.type': 'private\n', queue: { depth: 2 }, cost_usd: Infinity };
  const span = telemetry.startSpan('voice.request', { parent, attributes: attrs });
  assert.equal(span.traceId, parseTraceparent(parent).traceId);
  assert.notEqual(span.spanId, parseTraceparent(parent).spanId);
  assert.equal(span.end(), true); assert.equal(span.end(), false);
  assert.equal(telemetry.counter('empty_transcript', 1, attrs), true);
  assert.equal(telemetry.log('session.close', attrs, span), true);
  await done;
  assert.deepEqual(received.map(x => x.url), ['/v1/traces', '/v1/metrics', '/v1/logs']);
  assert.ok(received.every(x => x.type === 'application/json'));
  const wire = JSON.stringify(received);
  for (const forbidden of ['PRIVATE_', 'private@', 'private-org', 'sk-fake', 'Bearer', 'ghp_', 'github_pat_', 'AKIA', 'xoxb-', 'wJalrXUtnFEMI', 'eyJm', 'private\\n']) {
    assert.equal(wire.includes(forbidden), false, forbidden);
  }
  const exported = received[0].body.resourceSpans[0];
  assert.equal(exported.resource.attributes.find(x => x.key === 'service.name').value.stringValue, 'console-voice');
  const output = exported.scopeSpans[0].spans[0];
  assert.equal(output.parentSpanId, 'b'.repeat(16));
  assert.ok(BigInt(output.endTimeUnixNano) >= BigInt(output.startTimeUnixNano));
  assert.deepEqual(output.attributes.map(x => x.key), ['orch.session_id', 'correlation_id', 'duration_ms']);
  assert.equal(received[1].body.resourceMetrics[0].scopeMetrics[0].metrics[0].sum.aggregationTemporality, 1);
  assert.equal(received[2].body.resourceLogs[0].scopeLogs[0].logRecords[0].body.stringValue, '');
});

test('fake Slack and 40-char AWS-secret shapes are rejected in attributes and signal names without blocking safe IDs', () => {
  const secrets = [
    'xoxa-1234567890-FAKESECRET',
    'xoxb-1234567890-FAKESECRET',
    'xoxp-1234567890-FAKESECRET',
    'xoxr-1234567890-FAKESECRET',
    'wJalrXUtnFEMI/K7MDENG/bPxRfiCYFAKEKEY123',
    'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789+abc',
    'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcd',
    'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789/+==',
  ];
  const telemetry = createTelemetry({ env: { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4318' } });
  try {
    for (const secret of secrets) {
      assert.deepEqual(safeAttributes({ model: secret }), {}, secret);
      assert.throws(() => telemetry.startSpan(secret), TypeError, secret);
      assert.equal(telemetry.counter(secret), false, secret);
      assert.equal(telemetry.log(secret), false, secret);
    }
    assert.deepEqual(safeAttributes({
      correlation_id: 'a'.repeat(32),
      'executor.run_id': '12345678-1234-4123-8123-123456789012',
      model: 'claude-sonnet-4-5-20250929',
    }), {
      correlation_id: 'a'.repeat(32),
      'executor.run_id': '12345678-1234-4123-8123-123456789012',
      model: 'claude-sonnet-4-5-20250929',
    });
  } finally {
    telemetry.close();
  }
});

test('disabled, invalid, and remote endpoints are silent no-ops', () => {
  for (const endpoint of [undefined, '', 'invalid', 'https://example.invalid:4318', 'http://user:pass@127.0.0.1:4318']) { // trufflehog:ignore
    const telemetry = createTelemetry({ env: { OTEL_EXPORTER_OTLP_ENDPOINT: endpoint } });
    assert.equal(telemetry.startSpan('voice.request').end(), false);
    assert.equal(telemetry.counter('empty_transcript'), false);
    assert.equal(telemetry.log('session.close'), false);
    telemetry.close();
  }
});

test('slow sinks have a fixed in-flight cap and deadline; drops never retry or block callers', async t => {
  let requests = 0;
  const endpoint = await sink(t, () => { requests++; });
  const telemetry = createTelemetry({ env: { OTEL_EXPORTER_OTLP_ENDPOINT: endpoint }, timeoutMs: 80, maxInFlight: 1 });
  t.after(() => telemetry.close());
  assert.equal(telemetry.counter('empty_transcript'), true);
  for (let i = 0; i < 100; i++) assert.equal(telemetry.counter('empty_transcript'), false);
  await delay(200);
  assert.equal(requests, 1);
  assert.equal(telemetry.counter('empty_transcript'), true); // Deadline released the slot.
  await delay(200);
  assert.equal(requests, 2);
});

test('down sinks drop without throwing, oversized payloads drop, and unsampled spans are suppressed', async t => {
  const endpoint = await sink(t, (_req, res) => res.end('{}'));
  const small = createTelemetry({ env: { OTEL_EXPORTER_OTLP_ENDPOINT: endpoint }, maxPayloadBytes: 1 });
  assert.equal(small.counter('empty_transcript'), false); small.close();
  const telemetry = createTelemetry({ env: { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:0' }, timeoutMs: 30 });
  t.after(() => telemetry.close());
  assert.equal(telemetry.counter('empty_transcript'), true);
  assert.equal(telemetry.startSpan('voice.request', { parent: parent.slice(0, -2) + '00' }).end(), false);
  await delay(100);
  telemetry.close(); assert.equal(telemetry.counter('empty_transcript'), false);
});

test('an outstanding export does not keep the process alive', async t => {
  const endpoint = await sink(t, () => {});
  const code = `import { createTelemetry } from ${JSON.stringify(new URL('../src/telemetry.mjs', import.meta.url).href)};
    createTelemetry({ env: { OTEL_EXPORTER_OTLP_ENDPOINT: ${JSON.stringify(endpoint)} }, timeoutMs: 10000 }).counter('empty_transcript');`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', code], { timeout: 2000, encoding: 'utf8' });
  assert.equal(child.error, undefined); assert.equal(child.status, 0); assert.equal(child.stderr, '');
});
