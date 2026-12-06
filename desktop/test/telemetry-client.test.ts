import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { once } from 'node:events';
import { test } from 'node:test';
import {
  CLIENT_ERROR_CLASSES,
  RENDERER_CLIENT_ERROR_CLASSES,
  classifyChildProcessGone,
  classifyPttHelperReason,
  classifyRenderProcessGone,
  createTelemetryClient,
} from '../src/telemetry-client.ts';
import type { CanvasFetchInit } from '../src/types.d.ts';

test('desktop telemetry client classifiers cover all main-process crash, CoreAudio, and PTT helper events', () => {
  assert.equal(CLIENT_ERROR_CLASSES.length, 33);
  assert.equal(RENDERER_CLIENT_ERROR_CLASSES.size, 17);

  assert.equal(classifyChildProcessGone({ serviceName: 'audio.mojom.AudioService', reason: 'crashed' }), 'audio_service_gone');
  assert.equal(classifyChildProcessGone({ name: 'Audio Service', reason: 'killed' }), 'audio_service_gone');
  assert.equal(classifyChildProcessGone({ serviceName: 'network.mojom.NetworkService', reason: 'crashed' }), 'child_process_gone');
  assert.equal(classifyChildProcessGone({ serviceName: 'audio.mojom.AudioService', reason: 'clean-exit' }), null);
  assert.equal(classifyChildProcessGone(null), null);

  assert.equal(classifyRenderProcessGone({ reason: 'crashed' }), 'renderer_gone_crashed');
  assert.equal(classifyRenderProcessGone({ reason: 'launch-failed' }), 'renderer_gone_crashed');
  assert.equal(classifyRenderProcessGone({ reason: 'oom' }), 'renderer_gone_oom');
  assert.equal(classifyRenderProcessGone({ reason: 'killed' }), 'renderer_gone_killed');
  assert.equal(classifyRenderProcessGone({ reason: 'abnormal-exit' }), 'renderer_gone_other');
  assert.equal(classifyRenderProcessGone({ reason: 'clean-exit' }), null);

  assert.equal(classifyPttHelperReason('helper_stopped'), 'ptt_helper_stopped');
  assert.equal(classifyPttHelperReason('helper_timeout'), 'ptt_helper_timeout');
  assert.equal(classifyPttHelperReason('helper_unavailable'), 'ptt_helper_unavailable');
  assert.equal(classifyPttHelperReason('input_monitoring_required'), 'ptt_input_monitoring_required');
  assert.equal(classifyPttHelperReason('starting'), null);
});

test('createTelemetryClient sends explicit Origin, enforces allowlists, logs non-2xx status, and swallows network errors', async () => {
  const requests: Array<{ url: string; init: CanvasFetchInit | undefined; body: Record<string, unknown> }> = [];
  const warnings: string[] = [];
  let nextStatus = 200;
  let throwNext = false;
  const client = createTelemetryClient({
    origin: 'http://127.0.0.1:4799',
    onWarn: message => warnings.push(message),
    fetchImpl: async (url, init) => {
      if (throwNext) { throwNext = false; throw new Error('network down'); }
      requests.push({ url, init, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      return new Response(JSON.stringify({ ok: nextStatus < 300 }), { status: nextStatus });
    },
  });

  assert.equal(await client.report('audio_service_gone', 'live_123'), true);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'http://127.0.0.1:4799/api/client-event');
  assert.equal(requests[0].init?.method, 'POST');
  assert.equal(requests[0].init?.headers?.Origin, 'http://127.0.0.1:4799');
  assert.equal(requests[0].init?.headers?.['Content-Type'], 'application/json');
  assert.equal(requests[0].init?.redirect, 'error');
  assert.deepEqual(requests[0].body, {
    errorClass: 'audio_service_gone',
    source: 'desktop_main',
    sessionId: 'live_123',
  });

  assert.equal(await client.reportFromRenderer({ errorClass: 'audio_device_not_readable', sessionId: 'live_456', extra: 'drop' }), true);
  assert.deepEqual(requests[1].body, {
    errorClass: 'audio_device_not_readable',
    source: 'desktop_renderer',
    sessionId: 'live_456',
  });
  assert.equal(await client.reportFromRenderer({ errorClass: 'audio_track_muted', sessionId: 'bad space' }), true);
  assert.deepEqual(requests[2].body, { errorClass: 'audio_track_muted', source: 'desktop_renderer' });
  assert.equal(await client.reportFromRenderer({ errorClass: 'audio_service_gone' }), false);
  assert.equal(await client.reportFromRenderer({ errorClass: 'not_an_enum' }), false);
  assert.equal(await client.reportFromRenderer(null), false);
  assert.equal(await client.report('not_an_enum'), false);
  assert.equal(requests.length, 3);

  nextStatus = 429;
  assert.equal(await client.report('mic_os_permission_denied'), false);
  assert.deepEqual(warnings, ['[telemetry] client-event status=429']);
  throwNext = true;
  assert.equal(await client.report('app_start_failed'), false);
});

test('createTelemetryClient Origin header passes loopback HTTP server check and returns 200', async t => {
  const seen: Array<{ origin: string | undefined; body: Record<string, unknown> }> = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk as Buffer));
    req.on('end', () => {
      const origin = req.headers.origin;
      const expected = `http://${req.headers.host}`;
      if (req.url !== '/api/client-event' || req.method !== 'POST' || origin !== expected) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'forbidden' }));
        return;
      }
      seen.push({ origin, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown> });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>(resolve => { server.close(() => resolve()); }));
  const port = (server.address() as AddressInfo).port;
  const client = createTelemetryClient({
    origin: `http://127.0.0.1:${port}`,
    fetchImpl: fetch,
  });
  assert.equal(await client.report('mic_os_permission_denied'), true);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].origin, `http://127.0.0.1:${port}`);
  assert.deepEqual(seen[0].body, { errorClass: 'mic_os_permission_denied', source: 'desktop_main' });
});
