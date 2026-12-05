import assert from 'node:assert/strict';
import { once } from 'node:events';
import http, { type IncomingMessage, type RequestListener, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { test, type TestContext } from 'node:test';
import {
  createTelemetry, formatTraceparent, parseTraceparent, safeAttributes, SAFE_ATTRIBUTE_KEYS, TRANSCRIPT_BODY_MAX_BYTES,
  type TelemetryDrop,
} from '../src/telemetry.ts';
import { VoiceBridge } from '../src/bridge.mjs';
import { formatReport, runBenchmark, summarize } from '../scripts/bench-telemetry.mjs';

interface OtlpAttr {
  key: string;
  value: { stringValue?: string };
}

interface OtlpLogRecord {
  attributes: OtlpAttr[];
  body: { stringValue: string };
}

interface OtlpPayload {
  resourceSpans?: Array<{
    resource: { attributes: OtlpAttr[] };
    scopeSpans: Array<{ spans: Array<{ parentSpanId?: string; startTimeUnixNano: string; endTimeUnixNano: string; attributes: OtlpAttr[] }> }>;
  }>;
  resourceLogs?: Array<{ scopeLogs: Array<{ logRecords: OtlpLogRecord[] }> }>;
  resourceMetrics?: Array<{
    scopeMetrics?: Array<{
      metrics?: Array<{
        name?: string;
        sum?: {
          aggregationTemporality?: number;
          dataPoints?: Array<{ attributes?: OtlpAttr[]; asInt?: number | string; asDouble?: number }>;
        };
      }>;
    }>;
  }>;
}

const parent = `00-${'a'.repeat(32)}-${'b'.repeat(16)}-01`;

async function sink(t: TestContext, handler: RequestListener): Promise<string> {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function readJsonBody(req: IncomingMessage, callback: (body: OtlpPayload) => void): void {
  let body = '';
  req.on('data', chunk => { body += chunk; });
  req.on('end', () => callback(body ? JSON.parse(body) as OtlpPayload : {}));
}

function extractDropped(metricPayloads: OtlpPayload[]) {
  const latest = new Map<string, number>();
  let temporality: number | null = null;
  for (const payload of metricPayloads) {
    for (const rm of payload.resourceMetrics ?? []) {
      for (const sm of rm.scopeMetrics ?? []) {
        for (const metric of sm.metrics ?? []) {
          if (metric.name !== 'telemetry.dropped') continue;
          temporality = metric.sum?.aggregationTemporality ?? temporality;
          for (const dp of metric.sum?.dataPoints ?? []) {
            const cls = dp.attributes?.find(a => a.key === 'error_class')?.value?.stringValue;
            const val = dp.asInt ?? dp.asDouble;
            if (cls) latest.set(cls, Number(val));
          }
        }
      }
    }
  }
  return { latest, temporality };
}

test('W3C version 00 parses and formats without accepting zero IDs or malformed context', () => {
  assert.deepEqual(parseTraceparent(parent), { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), traceFlags: 1 });
  assert.equal(formatTraceparent(parseTraceparent(parent)!), parent);
  assert.equal(formatTraceparent({ ...parseTraceparent(parent)!, traceFlags: 0 }), parent.slice(0, -2) + '00');
  for (const bad of [undefined, null, '', parent.toUpperCase(), `${parent}\n`, ` ${parent}`, `${parent}-extra`,
    parent.replace(/^00/, 'ff'), parent.replace('a'.repeat(32), '0'.repeat(32)), parent.replace('b'.repeat(16), '0'.repeat(16))]) {
    assert.equal(parseTraceparent(bad), null);
  }
  assert.throws(() => formatTraceparent({ traceId: '0'.repeat(32), spanId: 'b'.repeat(16) }));
  assert.throws(() => formatTraceparent({ ...parseTraceparent(parent)!, traceFlags: 256 }));
});

test('mock OTLP sink receives a parented span, delta counter, and blank log with only safe attributes and no ambient resource leak', async t => {
  const prevResourceAttrs = process.env.OTEL_RESOURCE_ATTRIBUTES;
  process.env.OTEL_RESOURCE_ATTRIBUTES = 'secret.key=AMBIENT_LEAK,host.name=ambient-host';
  t.after(() => {
    if (prevResourceAttrs === undefined) delete process.env.OTEL_RESOURCE_ATTRIBUTES;
    else process.env.OTEL_RESOURCE_ATTRIBUTES = prevResourceAttrs;
  });

  const received: Array<{ url: string; type: string | undefined; body: OtlpPayload }> = [];
  const endpoint = await sink(t, (req, res) => {
    readJsonBody(req, body => {
      received.push({ url: req.url ?? '', type: req.headers['content-type'], body });
      res.end('{}');
    });
  });
  const telemetry = createTelemetry({
    env: { OTEL_EXPORTER_OTLP_ENDPOINT: endpoint },
    resource: { 'service.version': '1.0', 'user.email': 'private@example.invalid' },
  });
  t.after(() => telemetry.close());
  const attrs = {
    'orch.session_id': 'fake-session', correlation_id: 'v-fake-1', duration_ms: 42,
    'http.route': '/api/session', 'http.request.method': 'POST',
    speech_to_dispatch_ms: 120, speech_to_first_audio_ms: 350, speech_to_spoken_ms: 900,
    transcript: 'PRIVATE_TRANSCRIPT', prompt: 'PRIVATE_PROMPT', reply: 'PRIVATE_REPLY',
    'tool.input': 'PRIVATE_TOOL_INPUT', 'user.email': 'private@example.invalid',
    'organization.id': 'private-org', api_key: 'PRIVATE_SECRET',
    model: 'sk-fakeSecret12345678', error_class: 'Bearer fake-token',
    tool_name_safe: 'eyJmYWtl.eyJmYWtl.c2lnbmF0dXJl', 'service.namespace': 'ghp_FAKESECRET123456',
    bash_command_class: 'github_pat_FAKESECRET123456', 'host.arch': String.fromCharCode(65, 75, 73, 65) + '1'.repeat(16),
    'executor.harness': 'xoxb-1234567890-FAKESECRET',
    'executor.status': 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYFAKEKEY123',
    'os.type': 'private\n', queue: { depth: 2 }, cost_usd: Infinity,
  };
  const span = telemetry.startSpan('voice.request', { parent, attributes: attrs });
  assert.equal(span.traceId, parseTraceparent(parent)!.traceId);
  assert.notEqual(span.spanId, parseTraceparent(parent)!.spanId);
  assert.equal(span.end({ 'http.status_code': 200 }), true);
  assert.equal(span.end(), false);
  assert.equal(telemetry.counter('empty_transcript', 1, attrs), true);
  assert.equal(telemetry.log('session.close', attrs, span), true);
  await telemetry.flush();

  const byUrl = Object.fromEntries(received.map(x => [x.url, x]));
  assert.ok(byUrl['/v1/traces'] && byUrl['/v1/metrics'] && byUrl['/v1/logs']);
  assert.ok(received.every(x => x.type === 'application/json'));
  const wire = JSON.stringify(received);
  for (const forbidden of [
    'PRIVATE_', 'private@', 'private-org', 'sk-fake', 'Bearer', 'ghp_', 'github_pat_',
    'AKIA', 'xoxb-', 'wJalrXUtnFEMI', 'eyJm', 'private\\n', 'AMBIENT_LEAK', 'ambient-host',
  ]) {
    assert.equal(wire.includes(forbidden), false, forbidden);
  }
  const exported = byUrl['/v1/traces'].body.resourceSpans![0];
  assert.equal(exported.resource.attributes.find(x => x.key === 'service.name')!.value.stringValue, 'console-voice');
  const output = exported.scopeSpans[0].spans[0];
  assert.equal(output.parentSpanId, 'b'.repeat(16));
  assert.ok(BigInt(output.endTimeUnixNano) >= BigInt(output.startTimeUnixNano));
  assert.ok(output.attributes.every(a => SAFE_ATTRIBUTE_KEYS.includes(a.key)));
  assert.equal(byUrl['/v1/metrics'].body.resourceMetrics![0].scopeMetrics![0].metrics![0].sum!.aggregationTemporality, 1);
  assert.equal(byUrl['/v1/logs'].body.resourceLogs![0].scopeLogs[0].logRecords[0].body.stringValue, '');
});

test('fake Slack and 40-char AWS-secret shapes are rejected in attributes and signal names without blocking safe IDs', async () => {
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
    await telemetry.close();
  }
});

test('disabled, invalid, and remote endpoints load zero OTel packages and act as silent no-ops', async () => {
  let loads = 0;
  const loadSdk = (): never => { loads++; throw new Error('must not load'); };
  for (const endpoint of [undefined, '', 'invalid', 'https://example.invalid:4318', 'http://user:pass@127.0.0.1:4318']) { // trufflehog:ignore
    const telemetry = createTelemetry({ env: { OTEL_EXPORTER_OTLP_ENDPOINT: endpoint }, loadSdk });
    assert.equal(telemetry.startSpan('voice.request').end(), false);
    assert.equal(telemetry.counter('empty_transcript'), false);
    assert.equal(telemetry.log('session.close'), false);
    await telemetry.flush();
    await telemetry.close();
  }
  assert.equal(loads, 0);

  // Also verify in a fresh child process that zero @opentelemetry modules are loaded when endpoint is unset.
  const code = `import { createRequire } from 'node:module';
    import { createTelemetry } from ${JSON.stringify(new URL('../src/telemetry.ts', import.meta.url).href)};
    const t = createTelemetry({ env: {} });
    t.startSpan('voice.request').end(); t.counter('empty_transcript'); t.log('session.close');
    await t.close();
    const req = createRequire(import.meta.url);
    const loaded = Object.keys(req.cache).filter(k => k.includes('@opentelemetry'));
    process.stdout.write(JSON.stringify(loaded));`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', timeout: 5000 });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), []);
});

test('missing SDK fails open to no-op and reports sdk_unavailable once via onDrop', async () => {
  const drops: TelemetryDrop[] = [];
  const telemetry = createTelemetry({
    env: { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4318' },
    loadSdk: () => { throw new Error('Cannot find package @opentelemetry/api'); },
    onDrop: drop => drops.push(drop),
  });
  assert.deepEqual(drops, [{ error_class: 'sdk_unavailable', count: 1, total: 1 }]);
  const span = telemetry.startSpan('voice.request');
  assert.ok(parseTraceparent(span.traceparent));
  assert.equal(span.end(), false);
  assert.equal(telemetry.counter('empty_transcript'), false);
  assert.equal(telemetry.log('session.close'), false);
  await telemetry.close();
});

test('burst of 1000 events in one tick batches into <= 4 POSTs with zero drops', async t => {
  let spanPosts = 0;
  let logPosts = 0;
  let spanCount = 0;
  let logCount = 0;
  const metricPayloads: OtlpPayload[] = [];
  const endpoint = await sink(t, (req, res) => {
    readJsonBody(req, body => {
      if (req.url === '/v1/traces') {
        spanPosts++;
        spanCount += (body.resourceSpans ?? []).reduce((n, r) => n + r.scopeSpans.reduce((m, s) => m + s.spans.length, 0), 0);
      } else if (req.url === '/v1/logs') {
        logPosts++;
        logCount += (body.resourceLogs ?? []).reduce((n, r) => n + r.scopeLogs.reduce((m, s) => m + s.logRecords.length, 0), 0);
      } else if (req.url === '/v1/metrics') {
        metricPayloads.push(body);
      }
      res.end('{}');
    });
  });
  const telemetry = createTelemetry({
    env: { OTEL_EXPORTER_OTLP_ENDPOINT: endpoint },
    spanScheduleDelayMs: 50,
    logScheduleDelayMs: 50,
  });
  t.after(() => telemetry.close());
  for (let i = 0; i < 500; i++) {
    telemetry.startSpan('voice.request', { attributes: { duration_ms: i } }).end();
    telemetry.log('reply.draining', { duration_ms: i });
  }
  await telemetry.flush();
  assert.equal(spanCount, 500);
  assert.equal(logCount, 500);
  assert.ok(spanPosts + logPosts <= 4, `expected <= 4 POSTs for 1000 events, got ${spanPosts + logPosts}`);
  assert.equal(extractDropped(metricPayloads).latest.size, 0);
});

test('HTTP 503 with Retry-After is retried and delivered', async t => {
  let attempts = 0;
  let delivered = 0;
  const endpoint = await sink(t, (req, res) => {
    readJsonBody(req, body => {
      if (req.url === '/v1/traces') {
        attempts++;
        if (attempts === 1) {
          res.writeHead(503, { 'Retry-After': '1' });
          res.end('{}');
          return;
        }
        delivered += body.resourceSpans![0].scopeSpans[0].spans.length;
      }
      res.end('{}');
    });
  });
  const telemetry = createTelemetry({
    env: { OTEL_EXPORTER_OTLP_ENDPOINT: endpoint },
    spanScheduleDelayMs: 20,
    exportTimeoutMs: 5000,
  });
  t.after(() => telemetry.close());
  telemetry.startSpan('voice.request').end();
  await telemetry.flush({ timeoutMs: 4000 });
  assert.equal(attempts, 2);
  assert.equal(delivered, 1);
});

test('HTTP 400 is not retried and increments telemetry.dropped across spans, logs, and metrics', async t => {
  const counts: Record<string, number> = { '/v1/traces': 0, '/v1/logs': 0, '/v1/metrics': 0 };
  let failMetrics = true;
  const metricPayloads: OtlpPayload[] = [];
  const drops: TelemetryDrop[] = [];
  let now = 100_000;
  const endpoint = await sink(t, (req, res) => {
    readJsonBody(req, body => {
      const url = req.url ?? '';
      counts[url] = (counts[url] ?? 0) + 1;
      if (url === '/v1/traces' || url === '/v1/logs') {
        res.writeHead(400);
        res.end('{}');
        return;
      }
      if (url === '/v1/metrics' && failMetrics) {
        res.writeHead(400);
        res.end('{}');
        return;
      }
      if (url === '/v1/metrics') metricPayloads.push(body);
      res.end('{}');
    });
  });
  const telemetry = createTelemetry({
    env: { OTEL_EXPORTER_OTLP_ENDPOINT: endpoint },
    spanScheduleDelayMs: 5000,
    logScheduleDelayMs: 5000,
    metricExportIntervalMs: 60_000,
    now: () => now,
    onDrop: drop => drops.push(drop),
  });
  t.after(() => telemetry.close());

  telemetry.startSpan('voice.request').end();
  telemetry.startSpan('voice.reply').end();
  telemetry.log('session.close');
  telemetry.counter('empty_transcript');
  await telemetry.flush();

  // HTTP 400 must never be retried (1 attempt each).
  assert.equal(counts['/v1/traces'], 1);
  assert.equal(counts['/v1/logs'], 1);
  assert.equal(counts['/v1/metrics'], 1);

  // Next metric flush succeeds and exports cumulative telemetry.dropped for all 3 classes.
  failMetrics = false;
  await telemetry.flush();

  const { latest, temporality } = extractDropped(metricPayloads);
  assert.equal(temporality, 2); // CUMULATIVE
  assert.equal(latest.get('span_export_failed'), 2);
  assert.equal(latest.get('log_export_failed'), 1);
  assert.ok((latest.get('metric_export_failed') ?? 0) >= 1);

  // onDrop was called once per error_class; another drop inside 60 s is rate-limited.
  assert.equal(drops.filter(d => d.error_class === 'span_export_failed').length, 1);
  telemetry.startSpan('voice.request').end();
  await telemetry.flush();
  assert.equal(drops.filter(d => d.error_class === 'span_export_failed').length, 1);
  now += 60_000;
  telemetry.startSpan('voice.request').end();
  await telemetry.flush();
  assert.equal(drops.filter(d => d.error_class === 'span_export_failed').length, 2);
});

test('queue-full drops overflow without throwing and exports span_queue_full and log_queue_full', async t => {
  const metricPayloads: OtlpPayload[] = [];
  const heldResponses: ServerResponse[] = [];
  const endpoint = await sink(t, (req, res) => {
    readJsonBody(req, body => {
      if (req.url === '/v1/metrics') {
        metricPayloads.push(body);
        res.end('{}');
        return;
      }
      // Hold trace/log exports briefly so the queue fills up.
      heldResponses.push(res);
    });
  });
  // First 4 items fill maxExportBatchSize (triggering an in-flight export stalled at the sink),
  // next 4 fill maxQueueSize, and the last 3 overflow synchronously -> 3 dropped per signal.
  const telemetry = createTelemetry({
    env: { OTEL_EXPORTER_OTLP_ENDPOINT: endpoint },
    maxQueueSize: 4,
    maxExportBatchSize: 4,
    spanScheduleDelayMs: 60_000,
    logScheduleDelayMs: 60_000,
    metricExportIntervalMs: 60_000,
  });
  t.after(async () => {
    for (const res of heldResponses) { try { res.end('{}'); } catch {} }
    await telemetry.close({ timeoutMs: 200 });
  });

  for (let i = 0; i < 11; i++) {
    assert.equal(telemetry.startSpan('voice.request').end(), true);
    assert.equal(telemetry.log('session.close'), true);
  }
  // Release held responses after metrics flush so close() settles cleanly.
  setTimeout(() => { for (const res of heldResponses) { try { res.end('{}'); } catch {} } }, 50);
  await telemetry.flush();

  const { latest, temporality } = extractDropped(metricPayloads);
  assert.equal(temporality, 2);
  assert.equal(latest.get('span_queue_full'), 3);
  assert.equal(latest.get('log_queue_full'), 3);
});

test('multi-cycle 503 outage preserves exact cumulative telemetry.dropped total on recovery', async t => {
  let outage = true;
  let failedMetricExports = 0;
  const metricPayloads: OtlpPayload[] = [];
  const endpoint = await sink(t, (req, res) => {
    readJsonBody(req, body => {
      if (outage) {
        // Retry-After exceeding exportTimeoutMs aborts retries quickly so each cycle fails once.
        res.writeHead(503, { 'Retry-After': '60' });
        res.end('{}');
        if (req.url === '/v1/metrics') failedMetricExports++;
        return;
      }
      if (req.url === '/v1/metrics') metricPayloads.push(body);
      res.end('{}');
    });
  });
  const telemetry = createTelemetry({
    env: { OTEL_EXPORTER_OTLP_ENDPOINT: endpoint },
    spanScheduleDelayMs: 60_000,
    logScheduleDelayMs: 60_000,
    metricExportIntervalMs: 60_000,
    exportTimeoutMs: 500,
  });
  t.after(() => telemetry.close());

  // 3 consecutive failed export cycles during outage: 2 spans + 1 log + counter each cycle.
  for (let cycle = 0; cycle < 3; cycle++) {
    telemetry.startSpan('voice.request').end();
    telemetry.startSpan('voice.reply').end();
    telemetry.log('session.close');
    telemetry.counter('empty_transcript');
    await telemetry.flush({ timeoutMs: 1000 });
  }
  assert.equal(failedMetricExports, 3);
  assert.equal(metricPayloads.length, 0);

  // Collector recovers -> next flush exports exact cumulative totals across all 3 cycles.
  outage = false;
  await telemetry.flush({ timeoutMs: 2000 });
  const { latest, temporality } = extractDropped(metricPayloads);
  assert.equal(temporality, 2);
  assert.equal(latest.get('span_export_failed'), 6);
  assert.equal(latest.get('log_export_failed'), 3);
  assert.ok((latest.get('metric_export_failed') ?? 0) >= 3);
});

test('close flushes responsive sinks, bounds hung sinks to timeoutMs, suppresses unsampled spans, and caps counters', async t => {
  // Responsive sink: close() flushes pending span/log/metric before resolving.
  const received: Array<{ url: string; body: OtlpPayload }> = [];
  const responsive = await sink(t, (req, res) => {
    readJsonBody(req, body => { received.push({ url: req.url ?? '', body }); res.end('{}'); });
  });
  const ok = createTelemetry({
    env: { OTEL_EXPORTER_OTLP_ENDPOINT: responsive },
    spanScheduleDelayMs: 60_000,
    logScheduleDelayMs: 60_000,
    metricExportIntervalMs: 60_000,
  });
  assert.equal(ok.startSpan('voice.request', { parent: parent.slice(0, -2) + '00' }).end(), false);
  ok.startSpan('voice.request').end();
  ok.log('session.close');
  for (let i = 0; i < 256; i++) assert.equal(ok.counter(`metric_${i}`), true);
  assert.equal(ok.counter('metric_overflow'), false);
  const c1 = ok.close({ timeoutMs: 2000 });
  const c2 = ok.close({ timeoutMs: 2000 });
  assert.equal(c1, c2);
  await c1;
  assert.equal(ok.counter('empty_transcript'), false);
  assert.equal(ok.log('session.close'), false);
  assert.equal(ok.startSpan('voice.request').end(), false);
  await ok.flush();
  assert.ok(received.some(r => r.url === '/v1/traces'));
  assert.ok(received.some(r => r.url === '/v1/logs'));
  assert.ok(received.some(r => r.url === '/v1/metrics'));

  // Hung sink: close({ timeoutMs: 200 }) resolves within deadline without rejecting.
  const hung = await sink(t, () => {});
  const stalled = createTelemetry({
    env: { OTEL_EXPORTER_OTLP_ENDPOINT: hung },
    exportTimeoutMs: 10_000,
    spanScheduleDelayMs: 60_000,
  });
  stalled.startSpan('voice.request').end();
  const started = performance.now();
  await stalled.close({ timeoutMs: 200 });
  const elapsed = performance.now() - started;
  assert.ok(elapsed >= 150 && elapsed < 1500, `expected ~200 ms bounded close, got ${elapsed} ms`);
});

test('idle provider timers and keep-alive sockets do not keep a child Node process alive', async t => {
  const endpoint = await sink(t, (req, res) => { req.resume(); res.end('{}'); });
  const code = `import { createTelemetry } from ${JSON.stringify(new URL('../src/telemetry.ts', import.meta.url).href)};
    const t = createTelemetry({ env: { OTEL_EXPORTER_OTLP_ENDPOINT: ${JSON.stringify(endpoint)} },
      spanScheduleDelayMs: 60000, logScheduleDelayMs: 60000, metricExportIntervalMs: 60000 });
    t.startSpan('voice.request').end();
    await t.flush();`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => { if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL'); });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const guard = setTimeout(() => child.kill('SIGKILL'), 2000);
  const [status, signal] = await once(child, 'exit');
  clearTimeout(guard);
  assert.equal(signal, null);
  assert.equal(status, 0, stderr);
  assert.equal(stderr, '');
});

test('bench-telemetry script measures baseline, disabled, and enabled modes reproducibly', () => {
  assert.deepEqual(summarize([10, 30, 20]), { min: 10, median: 20, max: 30 });
  assert.deepEqual(summarize([10, 20, 30, 40]), { min: 10, median: 25, max: 40 });
  const report = runBenchmark({ runs: 1 });
  assert.equal(report.runs, 1);
  assert.ok(report.results.baseline.rssMb.median > 0);
  assert.ok(report.results.disabled.rssMb.median > 0);
  assert.ok(report.results.enabled.rssMb.median > 0);
  const formatted = formatReport(report);
  assert.match(formatted, /Telemetry benchmark/);
  assert.match(formatted, /delta\(enabled-baseline\)/);
});

test('wait and handback attributes accept only known enums and finite nonnegative numbers', () => {
  const valid = { floor_blocked_reason: 'user_transcript', input_mode: 'ptt', outbox_depth: 2,
    ms_since_draining: 40, orch_handback_ms: 123456, orch_work_ms: 5000, secretary_return_ms: 2500 };
  assert.deepEqual(safeAttributes(valid), valid);
  for (const value of ['PRIVATE_OUTCOME', true, {}, -1, Infinity, NaN]) {
    for (const key of Object.keys(valid)) assert.deepEqual(safeAttributes({ [key]: value }), {});
  }
});


test('accepted user and assistant transcripts use the existing OTLP path with body text and allowlisted session/role', async t => {
  const records: OtlpLogRecord[] = [], localLogs: unknown[] = [];
  const endpoint = await sink(t, (req, res) => readJsonBody(req, payload => {
    if (req.url === '/v1/logs') for (const r of payload.resourceLogs ?? []) for (const s of r.scopeLogs ?? []) records.push(...s.logRecords);
    res.end('{}');
  }));
  const telemetry = createTelemetry({ env: { OTEL_EXPORTER_OTLP_ENDPOINT: endpoint } });
  const timers = new Map<() => void, number>();
  const bridge = new VoiceBridge({ sessionId: 'live_fixture', telemetry, now: () => 1000, config: { sessionStartMs: 0 },
    setTimer: (fn: () => void, ms: number) => { timers.set(fn, ms); return fn; }, clearTimer: (fn: () => void) => timers.delete(fn),
    sendSideband() {}, sendToOrchestrator() {}, log: (e: unknown) => localLogs.push(e) });
  t.after(async () => { bridge.onSidebandEvent({ type: 'session.closed' }); await telemetry.close(); });
  const user = { type: 'session.input_transcript.delta', event_id: 'synthetic-user', start_ms: 100, end_ms: 200, delta: 'Is the blue square ready?' };
  const assistant = { type: 'session.output_transcript.delta', event_id: 'synthetic-assistant', start_ms: 300, end_ms: 400, delta: 'The blue square is ready.' };
  bridge.onSidebandEvent(user); bridge.onSidebandEvent(user); bridge.onSidebandEvent(assistant);
  bridge.onSidebandEvent({ ...user, event_id: 'invalid', start_ms: -1 });
  bridge.onSidebandEvent({ ...user, event_id: 'future', end_ms: 1e9 });
  bridge.onSidebandEvent({ ...user, event_id: 'empty', delta: '   ' });
  bridge.onSidebandEvent({ type: 'session.closed' }); bridge.onSidebandEvent({ ...user, event_id: 'after-close' });
  await telemetry.flush();
  const transcripts = records.filter(r => r.attributes.some(a => a.key === 'event.name' && a.value.stringValue === 'voice.transcript'));
  assert.equal(transcripts.length, 2);
  assert.deepEqual(transcripts.map(r => r.body.stringValue), [user.delta, assistant.delta]);
  for (const [index, record] of transcripts.entries()) {
    const attrs = Object.fromEntries(record.attributes.map(a => [a.key, a.value.stringValue]));
    assert.equal(attrs['voice.session_id'], 'live_fixture');
    assert.equal(attrs['voice.turn.role'], index === 0 ? 'user' : 'assistant');
    assert.ok(record.attributes.every(a => SAFE_ATTRIBUTE_KEYS.includes(a.key)));
  }
  assert.ok(!JSON.stringify(localLogs).includes('blue square'));
});

test('transcripts redact before capping bytes; other strings export and invalid transcript metadata is rejected', async t => {
  const records: OtlpLogRecord[] = [];
  const endpoint = await sink(t, (req, res) => readJsonBody(req, payload => {
    if (req.url === '/v1/logs') for (const r of payload.resourceLogs ?? []) for (const s of r.scopeLogs ?? []) records.push(...s.logRecords);
    res.end('{}');
  }));
  const telemetry = createTelemetry({ env: { OTEL_EXPORTER_OTLP_ENDPOINT: endpoint } }); t.after(() => telemetry.close());
  const attrs = { 'voice.session_id': 'live_fixture', 'voice.turn.role': 'user', transcript: 'must-never-be-an-attribute' };
  const tokens = ['Bearer fake-token', 'sk-fakeSecret12345678', 'ghp_FAKESECRET123456', 'github_pat_FAKESECRET123456',
    'xoxb-1234567890-FAKESECRET', 'AKIA' + 'A'.repeat(16), 'ASIA' + 'A'.repeat(16),
    'eyJmYWtl.eyJmYWtl.c2lnbmF0dXJl', `eyJmYWtl.${'X'.repeat(40)}.c2lnbmF0dXJl`,
    'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcd', 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789/+=='];
  const secretBody = 'Synthetic before ' + tokens.join(' / ') + ' synthetic after';
  assert.equal(telemetry.log('voice.transcript', attrs, { body: secretBody }), true);
  assert.equal(telemetry.log('voice.transcript', attrs, { body: '界'.repeat(4000) }), true);
  assert.equal(telemetry.log('voice.transcript', attrs, { body: ' '.repeat(8191) + '界' }), true);
  assert.equal(telemetry.log('voice.transcript', attrs, { body: ' '.repeat(8180) + tokens[1] }), true);
  assert.equal(telemetry.log('session.close', {}, { body: secretBody }), true);
  for (const body of [null, 42, {}]) assert.equal(telemetry.log('session.close', {}, { body }), true);
  assert.equal(telemetry.log('voice.transcript', null, { body: 'Synthetic.' }), false);
  for (const patch of [{ 'voice.session_id': '' }, { 'voice.session_id': true }, { 'voice.session_id': 'invalid session' },
    { 'voice.turn.role': 'tool' }, { 'voice.turn.role': false }]) assert.equal(telemetry.log('voice.transcript', { ...attrs, ...patch }, { body: 'Synthetic.' }), false);
  for (const body of [null, 42, {}, '', '   ']) assert.equal(telemetry.log('voice.transcript', attrs, { body }), false);
  await telemetry.flush();
  assert.equal(records.length, 8);
  const bodies = records.map(r => r.body.stringValue);
  for (const token of tokens) assert.ok(!bodies[0].includes(token));
  assert.ok(!bodies[0].includes('eyJmYWtl') && !bodies[0].includes('c2lnbmF0dXJl'));
  assert.match(bodies[0], /Synthetic before/); assert.match(bodies[0], /synthetic after/);
  assert.equal(bodies[1], '界'.repeat(2730)); assert.equal(bodies[2], ' '.repeat(8191));
  assert.equal(bodies[3], ' '.repeat(8180) + '[redacted]');
  // Ordinary SDK bodies pass through; the collector redacts and caps every body.
  assert.equal(bodies[4], secretBody); assert.deepEqual(bodies.slice(5), ['', '', '']);
  assert.ok(bodies.every(body => Buffer.byteLength(body) <= TRANSCRIPT_BODY_MAX_BYTES));
  assert.ok(!JSON.stringify(records).includes('must-never-be-an-attribute'));
});
