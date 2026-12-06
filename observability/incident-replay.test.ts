import type { TestContext } from 'node:test';
import type { SQLInputValue } from 'node:sqlite';
import type { TimerHandle } from '../voice/src/blocked-alerts.ts';
interface AlertDefinition { name: string; enabled: boolean; query_condition: { sql: string } }
type Scalar = string | number | boolean | undefined;
type SqlRow = Record<string, SQLInputValue | boolean | undefined>;
interface ReplayLog extends Record<string, Scalar> { _timestamp: number; body: string; trace_id: string; span_id: string }
interface ReplaySpan { name: string; traceId: string; spanId: string; parentSpanId: string; startTimeUnixNano: bigint; endTimeUnixNano: bigint; attributes: Record<string, Scalar> }
interface MetricPoint { attributes?: { key: string }[] }
interface ReplayMetric { name: string; sum?: { dataPoints: MetricPoint[] }; gauge?: { dataPoints: MetricPoint[] } }
interface VoiceRequest { requestId: string; [key: string]: unknown }
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { COLLECTOR_ALLOWED_KEYS, METRIC_IDENTIFIER_KEYS } from './safe-attributes.ts';
import { createTelemetry, parseTraceparent } from '../voice/src/telemetry.ts';
import { createAppServer } from '../voice/src/server.mjs';
import { loadConfig } from '../voice/src/config.ts';
import { VoiceBridge } from '../voice/src/bridge.ts';
import { BlockedAlerts } from '../voice/src/blocked-alerts.ts';
import { readInbox } from '../voice/src/inbox.ts';
import { gateSecretarySendMessage, recordSecretarySendMessage } from '../voice/hooks/gate-secretary-send-message.ts';
import { recordHandback } from '../voice/hooks/record-escalation-handback.ts';
import { createTelemetryClient } from '../desktop/src/telemetry-client.ts';
import { createWatcherTelemetry } from '../orch-telemetry/src/telemetry.ts';
import { WatcherLifecycle } from '../orch-telemetry/src/lifecycle.ts';

const obsDir = path.dirname(fileURLToPath(import.meta.url));
const alertsDef = JSON.parse(readFileSync(path.join(obsDir, 'definitions/alerts.json'), 'utf8')) as AlertDefinition[];
const alertByName = new Map(alertsDef.map(alert => [alert.name, alert]));
const fakeApiKey = 'obviously-fake-openai-key-not-a-credential';
const fakeHookToken = 'obviously-fake-replay-hook-token';
const fakeOffer = 'v=0\r\ns=fake-offer\r\n';
const fakeAnswer = 'v=0\r\ns=fake-answer\r\n';

const TABLE_COLUMNS = [
  '_timestamp', 'body', 'trace_id', 'span_id',
  ...COLLECTOR_ALLOWED_KEYS.map(key => key.replace(/\./g, '_')),
];

function decodeValue(value: unknown): Scalar {
  const record = value as Record<string, Scalar>;
  if (!value || typeof value !== 'object') return undefined;
  if ('stringValue' in value) return record.stringValue;
  if ('boolValue' in value) return record.boolValue;
  if ('intValue' in value) return Number(value.intValue);
  if ('doubleValue' in value) return Number(value.doubleValue);
  return undefined;
}

function flattenAttributes(list: { key: string; value: unknown }[] | undefined) {
  const out: Record<string, Scalar> = {};
  for (const item of list ?? []) {
    out[item.key.replace(/\./g, '_')] = decodeValue(item.value);
  }
  return out;
}

function serverPort(srv: http.Server) {
  const addr = srv.address();
  assert.ok(addr && typeof addr === 'object');
  return addr.port;
}

async function startOtlpReceiver(t: TestContext) {
  const logs: ReplayLog[] = [];
  const spans: ReplaySpan[] = [];
  const metrics: ReplayMetric[] = [];
  const rawPayloads: string[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      rawPayloads.push(raw);
      try {
        const body = JSON.parse(raw);
        for (const rl of body.resourceLogs ?? []) {
          const resAttrs = flattenAttributes(rl.resource?.attributes);
          for (const sl of rl.scopeLogs ?? []) {
            for (const lr of sl.logRecords ?? []) {
              const attrs = flattenAttributes(lr.attributes);
              const tsNano = lr.timeUnixNano ?? lr.observedTimeUnixNano ?? '0';
              logs.push({
                ...resAttrs,
                ...attrs,
                _timestamp: Math.floor(Number(BigInt(tsNano) / 1000n)),
                body: (decodeValue(lr.body) ?? '') as string,
                trace_id: lr.traceId ?? '',
                span_id: lr.spanId ?? '',
              });
            }
          }
        }
        for (const rs of body.resourceSpans ?? []) {
          const resAttrs = flattenAttributes(rs.resource?.attributes);
          for (const ss of rs.scopeSpans ?? []) {
            for (const span of ss.spans ?? []) {
              spans.push({
                name: span.name,
                traceId: span.traceId,
                spanId: span.spanId,
                parentSpanId: span.parentSpanId ?? '',
                startTimeUnixNano: BigInt(span.startTimeUnixNano),
                endTimeUnixNano: BigInt(span.endTimeUnixNano),
                attributes: { ...resAttrs, ...flattenAttributes(span.attributes) },
              });
            }
          }
        }
        for (const rm of body.resourceMetrics ?? []) {
          for (const sm of rm.scopeMetrics ?? []) {
            for (const metric of sm.metrics ?? []) {
              metrics.push(metric);
            }
          }
        }
      } catch {}
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }));
  const port = serverPort(server);
  return { endpoint: `http://127.0.0.1:${port}`, logs, spans, metrics, rawPayloads };
}

function runAlertSql(alertName: string, rows: SqlRow[], nowUs = Date.now() * 1000) {
  const alert = alertByName.get(alertName);
  assert.ok(alert, `unknown alert ${alertName}`);
  assert.equal(typeof alert.enabled, 'boolean');
  return runSql(alert.query_condition.sql, rows, nowUs);
}

function runSql(query: string, rows: SqlRow[], nowUs = Date.now() * 1000) {
  const db = new DatabaseSync(':memory:');
  try {
    db.function('oo_now_epoch', () => Math.floor(nowUs / 1_000_000));
    db.function('now', () => nowUs);
    db.function('histogram', (ts, _interval) => Math.floor(Number(ts) / 86400000000) * 86400000000);
    db.function('date_format', ts => new Date(Math.floor(Number(ts) / 1000)).toISOString().slice(0, 10));
    db.function('to_char', ts => new Date(Math.floor(Number(ts) / 1000)).toISOString().slice(0, 10));
    const colDefs = TABLE_COLUMNS.map(col => `"${col}"`).join(', ');
    db.exec(`CREATE TABLE console (${colDefs})`);
    const placeholders = TABLE_COLUMNS.map(() => '?').join(', ');
    const insert = db.prepare(`INSERT INTO console (${colDefs}) VALUES (${placeholders})`);
    for (const row of rows) {
      insert.run(...TABLE_COLUMNS.map(col => {
        const value = row[col];
        if (value === undefined) return null;
        if (typeof value === 'boolean') return value ? 1 : 0;
        return value;
      }));
    }
    const sql = query.replace(/extract\s*\(\s*epoch\s+FROM\s+now\s*\(\s*\)\s*\)/gi, 'oo_now_epoch()');
    return db.prepare(sql).all();
  } finally {
    db.close();
  }
}

function assertPrivacyAndCardinality(receiver: Awaited<ReturnType<typeof startOtlpReceiver>>, forbiddenSecrets: string[] = []) {
  const joined = receiver.rawPayloads.join('\n');
  for (const secret of forbiddenSecrets) {
    assert.equal(joined.includes(secret), false, `leaked forbidden secret ${secret}`);
  }
  for (const metric of receiver.metrics) {
    const dataPoints = metric.sum?.dataPoints ?? metric.gauge?.dataPoints ?? [];
    for (const dp of dataPoints) {
      const keys = (dp.attributes ?? []).map(a => a.key);
      for (const idKey of METRIC_IDENTIFIER_KEYS) {
        assert.equal(keys.includes(idKey), false, `metric ${metric.name} leaked identifier ${idKey}`);
      }
    }
  }
}

function makeFakeClock(initial = 0) {
  let time = initial;
  let seq = 0;
  const timers = new Map<number, { fn: () => void; at: number }>();
  return {
    now: () => time,
    setTimer(fn: () => void, ms: number) {
      const id = ++seq;
      timers.set(id, { fn, at: time + ms });
      return id;
    },
    clearTimer(id: TimerHandle | undefined) { timers.delete(id as number); },
    advance(ms: number) {
      const target = time + ms;
      for (;;) {
        const next = [...timers].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!next) break;
        timers.delete(next[0]);
        time = next[1].at;
        next[1].fn();
      }
      time = target;
    },
  };
}

function createFakeSideband() {
  const sent: unknown[] = [];
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const ws = {
    readyState: 1,
    addEventListener(type: string, fn: (payload: unknown) => void) {
      const set = listeners.get(type) ?? new Set();
      set.add(fn);
      listeners.set(type, set);
    },
    send(payload: string) { sent.push(JSON.parse(payload)); },
    close() { ws.readyState = 3; },
    emit(type: string, payload: unknown) {
      for (const fn of listeners.get(type) ?? []) fn(payload);
    },
  };
  return {
    sent,
    ws,
    WebSocketImpl: class {
      constructor() {
        queueMicrotask(() => ws.emit('open', {}));
        return ws;
      }
    },
    deliver(event: unknown) { ws.emit('message', { data: JSON.stringify(event) }); },
  };
}

test('Incident #1: duplicate voice replies (self-answer + verbose receipt + double update) and hands-free F3 negative fixture', async t => {
  const receiver = await startOtlpReceiver(t);
  const clock = makeFakeClock(0);
  const telemetry = createTelemetry({
    env: { OTEL_EXPORTER_OTLP_ENDPOINT: receiver.endpoint },
    now: clock.now,
    spanScheduleDelayMs: 50,
    logScheduleDelayMs: 50,
  });
  t.after(() => telemetry.close());
  const sentRequests: VoiceRequest[] = [];
  const bridge = new VoiceBridge({
    sessionId: 'live_incident_1',
    sendSideband: () => {},
    sendToOrchestrator: async (req: VoiceRequest) => { sentRequests.push(req); return { status: 'sent' }; },
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    telemetry,
  });
  bridge.onSidebandEvent({ type: 'session.started' });

  const syntheticSecret = 'sk-fakeSecret12345678';
  bridge.onSidebandEvent({ type: 'session.input_transcript.delta', event_id: 'u1', start_ms: 1000, end_ms: 1200, delta: `Check the deploy with ${syntheticSecret} please.` });
  bridge.onSidebandEvent({ type: 'session.input_transcript.done' });
  bridge.onSidebandEvent({ type: 'session.delegation.created', event_id: 'd1', offset_ms: 1200, delegation: { target: 'client', id: 'del-1' } });
  clock.advance(400);
  const req1 = sentRequests[0];
  assert.ok(req1);

  bridge.onSidebandEvent({ type: 'session.output_transcript.delta', event_id: 'a-self', start_ms: 1700, end_ms: 2100, delta: 'The deployment already finished cleanly earlier today with all tests green.' });
  bridge.onSidebandEvent({ type: 'session.output_transcript.done' });

  for (let i = 0; i < 10; i++) {
    bridge.onAudioActivity({ role: 'user', rms: 0.08 });
    clock.advance(100);
  }
  bridge.onSidebandEvent({ type: 'session.input_transcript.delta', event_id: 'u-st', start_ms: 3500, end_ms: 3800, delta: 'How is your afternoon going?' });
  bridge.onSidebandEvent({ type: 'session.input_transcript.done' });
  bridge.onSidebandEvent({ type: 'session.output_transcript.delta', event_id: 'a-st', start_ms: 3900, end_ms: 4300, delta: 'My afternoon is going great thanks for asking, how can I help?' });
  bridge.onSidebandEvent({ type: 'session.output_transcript.done' });

  const verboseReceipt = 'I sent your deploy verification request over to orch right now and I am actively tracking every build step, staging migration, and health check until it finishes cleanly.';
  assert.ok(Buffer.byteLength(verboseReceipt, 'utf8') > 160);
  bridge.onHookReply({ id: req1.requestId, message: verboseReceipt, replyKind: 'receipt' });
  clock.advance(2000);
  bridge.onSidebandEvent({ type: 'session.output_transcript.delta', event_id: 'a-rcpt', start_ms: 7200, end_ms: 7600, delta: verboseReceipt });
  bridge.onSidebandEvent({ type: 'session.output_transcript.done' });

  bridge.enqueueReply({ id: 'update_direct_1', requestId: req1.requestId, spokenText: 'Direct update: deploy succeeded.', replyKind: 'update', late: true });
  clock.advance(2000);
  bridge.onSidebandEvent({ type: 'session.output_transcript.delta', event_id: 'a-u1', start_ms: 9800, end_ms: 10100, delta: 'Direct update: deploy succeeded.' });
  bridge.onSidebandEvent({ type: 'session.output_transcript.done' });

  bridge.enqueueReply({ id: 'update_sec_2', requestId: req1.requestId, spokenText: 'Secretary update: deploy succeeded.', replyKind: 'update', late: true });
  clock.advance(2000);
  bridge.onSidebandEvent({ type: 'session.output_transcript.delta', event_id: 'a-u2', start_ms: 12200, end_ms: 12500, delta: 'Secretary update: deploy succeeded.' });
  bridge.onSidebandEvent({ type: 'session.output_transcript.done' });

  bridge.onSidebandEvent({ type: 'session.input_transcript.delta', event_id: 'u2', start_ms: 15000, end_ms: 15300, delta: 'Check CI status.' });
  bridge.onSidebandEvent({ type: 'session.input_transcript.done' });
  bridge.onSidebandEvent({ type: 'session.delegation.created', event_id: 'd2', offset_ms: 15300, delegation: { target: 'client', id: 'del-2' } });
  clock.advance(400);
  const req2 = sentRequests[1];
  bridge.onHookReply({ id: req2.requestId, message: 'Sent to orch.', replyKind: 'receipt' });
  clock.advance(2000);
  bridge.onSidebandEvent({ type: 'session.output_transcript.delta', event_id: 'a-r2', start_ms: 18000, end_ms: 18200, delta: 'Sent to orch.' });
  bridge.onSidebandEvent({ type: 'session.output_transcript.done' });

  bridge.enqueueReply({ id: 'update_clean_1', requestId: req2.requestId, spokenText: 'CI is green.', replyKind: 'update', late: true });
  clock.advance(2000);
  bridge.onAudioActivity({ role: 'user', active: true });
  bridge.onAudioActivity({ role: 'user', active: false });
  clock.advance(2000);
  bridge.onSidebandEvent({ type: 'session.output_transcript.delta', event_id: 'a-c1', start_ms: 22500, end_ms: 22800, delta: 'CI is green.' });
  bridge.onSidebandEvent({ type: 'session.output_transcript.done' });

  await telemetry.flush();

  const selfAnswerHits = runAlertSql('voice_speaker_self_answer', receiver.logs);
  assert.equal(selfAnswerHits.length, 1);
  assert.equal(selfAnswerHits[0].self_answers, 1);

  const dupHits = runAlertSql('voice_duplicate_spoken_reply', receiver.logs);
  assert.equal(dupHits.length, 1);
  assert.equal(dupHits[0].voice_request_id, req1.requestId);
  assert.equal(dupHits[0].substantive_spoken_count, 3);

  const userTranscript = receiver.logs.find(row => row.event_name === 'voice.transcript' && row.voice_turn_role === 'user');
  assert.ok(userTranscript?.body.includes('[redacted]'));
  assertPrivacyAndCardinality(receiver, [syntheticSecret]);
});

test('Incident #2: orch prompts not voiced (misconfig without poll flap, silent unannounced long block, and B2 announced-long-block negative)', async t => {
  const receiver = await startOtlpReceiver(t);
  const dir = mkdtempSync(path.join(os.tmpdir(), 'console-replay-inc2-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, 'hook-token'), fakeHookToken, { mode: 0o600 });

  const voiceTelemetry1 = createTelemetry({
    env: { OTEL_EXPORTER_OTLP_ENDPOINT: receiver.endpoint },
    spanScheduleDelayMs: 50,
    logScheduleDelayMs: 50,
  });
  const voiceTelemetry2 = createTelemetry({
    env: { OTEL_EXPORTER_OTLP_ENDPOINT: receiver.endpoint },
    spanScheduleDelayMs: 50,
    logScheduleDelayMs: 50,
  });
  const orchTelemetry = createWatcherTelemetry({
    env: { OTEL_EXPORTER_OTLP_ENDPOINT: receiver.endpoint },
    spanScheduleDelayMs: 50,
    logScheduleDelayMs: 50,
  });
  t.after(async () => { await voiceTelemetry1.close(); await voiceTelemetry2.close(); await orchTelemetry.close(); });

  const badServer = createAppServer({
    config: loadConfig({
      PORT: '0', VOICE_MODE: 'client', VOICE_STATE_DIR: dir,
      VOICE_SETTINGS_PATH: path.join(dir, 'settings.json'),
      VOICE_ORCH_TERMINAL: 'secretary', VOICE_BLOCKED_TERMINAL: 'secretary',
    }),
    apiKey: fakeApiKey, hookToken: fakeHookToken, telemetry: voiceTelemetry1,
    log: () => {}, readManagedTerminalsImpl: async () => [],
  });
  badServer.listen(0, '127.0.0.1');
  await once(badServer, 'listening');
  await voiceTelemetry1.flush();
  await badServer.shutdown();
  badServer.closeAllConnections?.();
  await new Promise(resolve => badServer.close(resolve));

  const badPollAlerts = new BlockedAlerts({
    telemetry: voiceTelemetry2,
    sessionId: 'live_inc2_poll',
    target: 'secretary',
    readStatus: async () => ({ state: 'idle' }),
    speak: () => true,
  });
  badPollAlerts.start();
  await Promise.resolve();
  badPollAlerts.stop();
  await voiceTelemetry2.flush();
  assert.equal(runAlertSql('voice_announcer_target_wrong', receiver.logs).length, 1);

  const inc2bRowsStart = receiver.logs.length;
  let orchNow = 1_700_000_000_000;
  const tracker = new WatcherLifecycle({
    store: { dir },
    telemetry: orchTelemetry,
    now: () => orchNow,
  });
  const orchRow = { address: 't1', name: 'orch', state: 'live', status: { app: 'claude-code', state: 'blocked', kind: 'permission' }, labels: {} };
  const fakeWatcher = {
    connected: true,
    rows: new Map([['t1', orchRow]]),
    workers: new Map(),
    orch: () => orchRow,
    taskFor: () => null,
  };
  tracker.observeActors(fakeWatcher);
  orchNow += 65_000;
  tracker.observeActors(fakeWatcher, { periodic: true });
  tracker.save();

  voiceTelemetry2.log('session.open', { 'voice.session_id': 'live_inc2', correlation_id: 'live_inc2', input_mode: 'ptt' });
  voiceTelemetry2.log('session.heartbeat', { 'voice.session_id': 'live_inc2', correlation_id: 'live_inc2', duration_ms: 60_000, 'session.close_confirmed': false });

  const workerOnlyAlerts = new BlockedAlerts({
    telemetry: voiceTelemetry2,
    sessionId: 'live_inc2',
    target: 'secretary',
    readStatus: async () => ({ state: 'idle' }),
    speak: () => true,
    speakWorker: () => true,
    excludeWorkers: () => ['orch', 'secretary'],
  });
  workerOnlyAlerts.start();
  await Promise.resolve();
  workerOnlyAlerts.observeWorkers([
    { address: 'orch', name: 'orch', state: 'live', labels: { role: 'implementation' }, status: { state: 'blocked' } },
    { address: 'w1', name: 'Build', state: 'live', labels: { role: 'implementation' }, status: { state: 'blocked' } },
  ]);
  workerOnlyAlerts.stop();

  await Promise.all([voiceTelemetry2.flush(), orchTelemetry.flush()]);
  const inc2bRows = receiver.logs.slice(inc2bRowsStart);

  const openLog = inc2bRows.find(r => r.service_name === 'console-orch-watcher' && r.event_name === 'orch.dialog.open');
  assert.ok(openLog);
  assert.equal(openLog.console_role, 'orchestrator');
  assert.equal(openLog.orch_state, undefined);
  assert.ok(inc2bRows.some(r => r.service_name === 'console-orch-watcher' && r.event_name === 'orch.dialog.heartbeat'));
  assert.ok(inc2bRows.some(r => r.event_name === 'voice.alert.decision' && r.voice_alert_target_kind === 'worker' && r.voice_alert_decision === 'sent'));
  assert.equal(runAlertSql('voice_announcer_silent_while_orch_blocked', inc2bRows).length, 1);

  const unannouncedLongWindow = inc2bRows.filter(r => r.event_name !== 'orch.dialog.open' && r.event_name !== 'orch.state.transition');
  assert.equal(runAlertSql('voice_announcer_silent_while_orch_blocked', unannouncedLongWindow).length, 1);
  assert.equal(runAlertSql('voice_announcer_notice_dropped', inc2bRows).length, 0);

  const inc2cRowsStart = receiver.logs.length;
  const alertClock = makeFakeClock(1_700_000_000_000);
  const goodAlerts = new BlockedAlerts({
    telemetry: voiceTelemetry2,
    sessionId: 'live_inc2_ok',
    target: 'orch',
    now: alertClock.now,
    setTimer: alertClock.setTimer,
    clearTimer: alertClock.clearTimer,
    readStatus: async () => ({ state: 'blocked', kind: 'permission' }),
    speak: () => true,
    speakWorker: () => true,
  });
  goodAlerts.start();
  await Promise.resolve();
  await Promise.resolve();
  alertClock.advance(60_000);
  await Promise.resolve();
  await Promise.resolve();
  goodAlerts.stop();
  await voiceTelemetry2.flush();
  const inc2cNew = receiver.logs.slice(inc2cRowsStart);
  assert.ok(inc2cNew.some(r => r.event_name === 'voice.alert.decision' && r.voice_alert_target_kind === 'primary' && r.voice_alert_decision === 'sent'));
  assert.ok(inc2cNew.some(r => r.event_name === 'voice.alert.decision' && r.voice_alert_target_kind === 'primary' && r.voice_alert_decision === 'deduped' && r.error_class === 'already_announced'));

  const announcedWindow1 = [...inc2bRows, ...inc2cNew];
  assert.equal(runAlertSql('voice_announcer_silent_while_orch_blocked', announcedWindow1).length, 0);

  const announcedWindow2 = [
    ...unannouncedLongWindow,
    ...inc2cNew.filter(r => !(r.event_name === 'voice.alert.decision' && r.voice_alert_decision === 'sent')),
  ];
  assert.equal(runAlertSql('voice_announcer_silent_while_orch_blocked', announcedWindow2).length, 0);

  const inc2dRowsStart = receiver.logs.length;
  const droppedClock = makeFakeClock(1_700_000_100_000);
  const droppedAlerts = new BlockedAlerts({
    telemetry: voiceTelemetry2,
    sessionId: 'live_inc2_drop',
    target: 'orch',
    now: droppedClock.now,
    setTimer: droppedClock.setTimer,
    clearTimer: droppedClock.clearTimer,
    readStatus: async () => ({ state: 'blocked', kind: 'permission' }),
    speak: () => false,
  });
  droppedAlerts.start();
  await Promise.resolve();
  await Promise.resolve();
  droppedClock.advance(60_000);
  await Promise.resolve();
  await Promise.resolve();
  droppedAlerts.stop();
  await voiceTelemetry2.flush();
  const droppedWindow = [...unannouncedLongWindow, ...receiver.logs.slice(inc2dRowsStart)];
  assert.equal(runAlertSql('voice_announcer_silent_while_orch_blocked', droppedWindow).length, 1);
  assert.equal(runAlertSql('voice_announcer_notice_dropped', droppedWindow).length, 1);
  assertPrivacyAndCardinality(receiver);
});

test('Incident #3 & #4: secretary routing drift/misconfig and telemetry export gap + clean stop negative', async t => {
  const receiver = await startOtlpReceiver(t);
  const dir = mkdtempSync(path.join(os.tmpdir(), 'console-replay-inc34-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, 'hook-token'), fakeHookToken, { mode: 0o600 });

  let clockMs = 1_700_000_000_000;
  const telemetry1 = createTelemetry({
    env: { OTEL_EXPORTER_OTLP_ENDPOINT: receiver.endpoint },
    now: () => clockMs,
    spanScheduleDelayMs: 50,
    logScheduleDelayMs: 50,
  });
  const telemetry2 = createTelemetry({
    env: { OTEL_EXPORTER_OTLP_ENDPOINT: receiver.endpoint },
    now: () => clockMs,
    spanScheduleDelayMs: 50,
    logScheduleDelayMs: 50,
  });
  t.after(async () => { await telemetry1.close(); await telemetry2.close(); });

  const srv1 = createAppServer({
    config: loadConfig({
      PORT: '0', VOICE_MODE: 'client', VOICE_STATE_DIR: dir,
      VOICE_SETTINGS_PATH: path.join(dir, 'settings.json'),
      VOICE_ORCH_TERMINAL: 'orch', VOICE_BLOCKED_TERMINAL: 'orch',
    }),
    apiKey: fakeApiKey, hookToken: fakeHookToken, telemetry: telemetry1,
    log: () => {}, now: () => clockMs, readManagedTerminalsImpl: async () => [],
  });
  srv1.listen(0, '127.0.0.1');
  await once(srv1, 'listening');
  await telemetry1.flush();
  assert.equal(runAlertSql('voice_routing_target_wrong', receiver.logs).length, 1);
  assert.equal(runAlertSql('voice_routing_target_changed', receiver.logs).length, 0);
  await srv1.shutdown();
  srv1.closeAllConnections?.();
  await new Promise(resolve => srv1.close(resolve));

  clockMs += 10_000;
  const srv2 = createAppServer({
    config: loadConfig({
      PORT: '0', VOICE_MODE: 'client', VOICE_STATE_DIR: dir,
      VOICE_SETTINGS_PATH: path.join(dir, 'settings.json'),
      VOICE_ORCH_TERMINAL: 'secretary', VOICE_BLOCKED_TERMINAL: 'orch',
    }),
    apiKey: fakeApiKey, hookToken: fakeHookToken, telemetry: telemetry2,
    log: () => {}, now: () => clockMs, serverHeartbeatMs: 30, readManagedTerminalsImpl: async () => [],
  });
  srv2.listen(0, '127.0.0.1');
  await once(srv2, 'listening');
  const port = serverPort(srv2);
  const res = await fetch(`http://127.0.0.1:${port}/api/settings`);
  assert.equal(res.status, 200);
  await new Promise(resolve => setTimeout(resolve, 60));
  await telemetry2.flush();

  const latestStartRows = receiver.logs.filter(r => r.event_name === 'server.start' || r.event_name === 'server.heartbeat');
  assert.ok(latestStartRows.some(r => r.event_name === 'server.heartbeat'));
  assert.ok(receiver.logs.some(r => r.event_name === 'http.request' && r.http_route === '/api/settings'));
  assert.equal(runAlertSql('voice_routing_target_changed', receiver.logs).length, 1);
  assert.equal(runAlertSql('voice_routing_target_wrong', receiver.logs).length, 0);

  const newestHeartbeat = receiver.logs.filter(r => r.event_name === 'server.heartbeat').at(-1);
  assert.ok(newestHeartbeat);
  const gapRows = receiver.logs.filter(r => r._timestamp >= newestHeartbeat._timestamp - 10_000_000 && r.event_name !== 'server.stop');
  assert.equal(runAlertSql('voice_telemetry_export_gap', gapRows, newestHeartbeat._timestamp + 301_000_000).length, 1);

  await srv2.shutdown();
  srv2.closeAllConnections?.();
  await new Promise(resolve => srv2.close(resolve));
  await telemetry2.flush();
  const stopRow = receiver.logs.filter(r => r.event_name === 'server.stop').at(-1);
  assert.ok(stopRow);
  assert.equal(runAlertSql('voice_telemetry_export_gap', receiver.logs, stopRow._timestamp + 600_000_000).length, 0);
  assertPrivacyAndCardinality(receiver);
});

test('Incident #5: AirPods / CoreAudio client errors correlate with zero_input_audio empty_transcript on one voice_session_id', async t => {
  const receiver = await startOtlpReceiver(t);
  const dir = mkdtempSync(path.join(os.tmpdir(), 'console-replay-inc5-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, 'hook-token'), fakeHookToken, { mode: 0o600 });

  const telemetry = createTelemetry({
    env: { OTEL_EXPORTER_OTLP_ENDPOINT: receiver.endpoint },
    spanScheduleDelayMs: 50,
    logScheduleDelayMs: 50,
  });
  t.after(() => telemetry.close());

  const srv = createAppServer({
    config: loadConfig({
      PORT: '0', VOICE_MODE: 'client', VOICE_STATE_DIR: dir,
      VOICE_SETTINGS_PATH: path.join(dir, 'settings.json'),
    }),
    apiKey: fakeApiKey, hookToken: fakeHookToken, telemetry,
    log: () => {}, readManagedTerminalsImpl: async () => [],
  });
  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  t.after(async () => {
    await srv.shutdown();
    srv.closeAllConnections?.();
    await new Promise(resolve => srv.close(resolve));
  });

  const origin = `http://127.0.0.1:${serverPort(srv)}`;
  const sid = 'live_airpods_incident5';
  const client = createTelemetryClient({ origin, fetchImpl: fetch });
  assert.equal(await client.report('audio_service_gone', sid), true);
  assert.equal(await client.report('mic_os_permission_denied', sid), true);
  assert.equal(await client.reportFromRenderer({ errorClass: 'audio_device_not_readable', sessionId: sid }), true);
  assert.equal(await client.reportFromRenderer({ errorClass: 'audio_track_muted', sessionId: sid }), true);

  const clock = makeFakeClock(0);
  const bridge = new VoiceBridge({
    sessionId: sid,
    sendSideband: () => {},
    sendToOrchestrator: async () => ({ status: 'sent' }),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    telemetry,
  });
  bridge.onSidebandEvent({ type: 'session.started' });
  bridge.onAudioActivity({ role: 'user', rms: 0 });
  bridge.onSidebandEvent({ type: 'session.delegation.created', event_id: 'e-airpods', offset_ms: 1000, delegation: { target: 'client', id: 'del-airpods' } });
  clock.advance(400);

  await telemetry.flush();
  const correlated = receiver.logs.filter(r => r.voice_session_id === sid);
  assert.ok(correlated.some(r => r.event_name === 'client.error' && r.client_source === 'desktop_main' && r.error_class === 'audio_service_gone'));
  assert.ok(correlated.some(r => r.event_name === 'client.error' && r.client_source === 'desktop_main' && r.error_class === 'mic_os_permission_denied'));
  assert.ok(correlated.some(r => r.event_name === 'client.error' && r.client_source === 'desktop_renderer' && r.error_class === 'audio_device_not_readable'));
  assert.ok(correlated.some(r => r.event_name === 'client.error' && r.client_source === 'desktop_renderer' && r.error_class === 'audio_track_muted'));
  assert.ok(correlated.some(r => r.event_name === 'empty_transcript' && r.error_class === 'zero_input_audio'));
  assertPrivacyAndCardinality(receiver);
});

test('Incident #6: escalation waterfall shares one trace_id without alerting on healthy orch work', async t => {
  const receiver = await startOtlpReceiver(t);
  const dir = mkdtempSync(path.join(os.tmpdir(), 'console-replay-inc6-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, 'hook-token'), fakeHookToken, { mode: 0o600 });

  let clockMs = 1_700_000_000_000;
  const telemetry = createTelemetry({
    env: { OTEL_EXPORTER_OTLP_ENDPOINT: receiver.endpoint },
    now: () => clockMs,
    spanScheduleDelayMs: 50,
    logScheduleDelayMs: 50,
  });
  t.after(() => telemetry.close());

  const sideband = createFakeSideband();
  const sentToOrch: VoiceRequest[] = [];
  const bridgeClock = makeFakeClock(0);
  const srv = createAppServer({
    config: loadConfig({
      PORT: '0', VOICE_MODE: 'client', VOICE_STATE_DIR: dir,
      VOICE_SETTINGS_PATH: path.join(dir, 'settings.json'),
      VOICE_ORCH_TERMINAL: 'secretary', VOICE_BLOCKED_TERMINAL: 'orch',
    }),
    apiKey: fakeApiKey,
    hookToken: fakeHookToken,
    telemetry,
    now: () => clockMs,
    closeTimeoutMs: 50,
    closeRetryMs: 20,
    bridgeSetTimer: bridgeClock.setTimer,
    bridgeClearTimer: bridgeClock.clearTimer,
    WebSocketImpl: sideband.WebSocketImpl as unknown as typeof WebSocket,
    fetchImpl: async () => new Response(JSON.stringify({ session: { id: 'live_inc6' }, transport: { type: 'webrtc', sdp: fakeAnswer } }), { status: 201 }),
    transport: { send: async (req: VoiceRequest) => { sentToOrch.push(req); return { status: 'sent' }; }, close: () => {} },
    readTargetImpl: async () => ({ address: 't-sec', state: 'live', status: { app: 'claude-code', state: 'idle' } }),
    readManagedTerminalsImpl: async () => [],
    log: () => {},
  });
  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  t.after(async () => {
    await srv.shutdown();
    srv.closeAllConnections?.();
    await new Promise(resolve => srv.close(resolve));
  });

  const url = `http://127.0.0.1:${serverPort(srv)}`;
  assert.equal((await fetch(`${url}/api/session`, {
    method: 'POST', headers: { Origin: url, 'Content-Type': 'application/json' },
    body: JSON.stringify({ sdp: fakeOffer, inputMode: 'hands_free' }),
  })).status, 201);

  sideband.deliver({ type: 'session.started' });
  sideband.deliver({ type: 'session.input_transcript.delta', event_id: 'u-inc6', start_ms: 1000, end_ms: 1200, delta: 'Run the full release verification.' });
  sideband.deliver({ type: 'session.input_transcript.done' });
  sideband.deliver({ type: 'session.delegation.created', event_id: 'd-inc6', offset_ms: 1200, delegation: { target: 'client', id: 'del-inc6' } });
  bridgeClock.advance(400);
  await new Promise(resolve => setTimeout(resolve, 20));
  const req = sentToOrch[0];
  assert.ok(req);
  const entry = readInbox(dir).get(req.requestId);
  const rootCtx = parseTraceparent(entry.traceparent);

  const secIdentity = { sessionId: 'sec-session-inc6', terminalId: 't-sec', interactivePid: process.pid };
  assert.equal((await fetch(`${url}/internal/hook/ack`, {
    method: 'POST', headers: { Authorization: `Bearer ${fakeHookToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...secIdentity, id: req.requestId, hookEvent: 'UserPromptSubmit' }),
  })).status, 200);

  clockMs += 2500;
  const gateInput = {
    session_id: secIdentity.sessionId,
    hook_event_name: 'PreToolUse',
    tool_name: 'SendMessage',
    tool_use_id: 'tu-inc6-esc',
    tool_input: { to: 'orch', message: `[voice-escalation:${req.requestId}] Run full release verification.` },
  };
  const gateRes = await gateSecretarySendMessage({
    input: gateInput,
    env: { VOICE_STATE_DIR: dir },
    now: () => clockMs,
    telemetry,
  });
  assert.equal(gateRes.hookSpecificOutput.permissionDecision, 'allow');
  assert.equal(await recordSecretarySendMessage({
    input: { ...gateInput, hook_event_name: 'PostToolUse' },
    env: { VOICE_STATE_DIR: dir },
    now: () => clockMs,
    telemetry,
  }), true);
  clockMs += 500;

  assert.equal((await fetch(`${url}/internal/hook/stop`, {
    method: 'POST', headers: { Authorization: `Bearer ${fakeHookToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...secIdentity, hookEvent: 'Stop', id: req.requestId, message: 'Sent to orch.', escalationIntended: true }),
  })).status, 200);
  bridgeClock.advance(2000);
  sideband.deliver({ type: 'session.output_transcript.delta', event_id: 'out-r-inc6', start_ms: 3500, end_ms: 3800, delta: 'Sent to orch.' });
  sideband.deliver({ type: 'session.output_transcript.done' });

  clockMs += 125_000;
  assert.equal(recordHandback({
    input: {
      session_id: 'orch-session-inc6',
      hook_event_name: 'PostToolUse',
      tool_name: 'SendMessage',
      tool_input: { to: 'secretary', message: `[voice-escalation-result:${req.requestId}] Release checks passed.` },
    },
    env: { VOICE_STATE_DIR: dir },
    now: () => clockMs,
  }), true);

  clockMs += 3000;
  assert.equal((await fetch(`${url}/internal/hook/stop`, {
    method: 'POST', headers: { Authorization: `Bearer ${fakeHookToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...secIdentity, hookEvent: 'Stop', id: req.requestId, message: 'Release verification passed.', update: true }),
  })).status, 200);
  bridgeClock.advance(2000);
  clockMs += 1000;
  sideband.deliver({ type: 'session.output_transcript.delta', event_id: 'out-u-inc6', start_ms: 132_000, end_ms: 132_500, delta: 'Release verification passed.' });
  sideband.deliver({ type: 'session.output_transcript.done' });
  await telemetry.flush();

  const orchSpan = receiver.spans.find(s => s.name === 'voice.escalation.orch');
  const escSpan = receiver.spans.find(s => s.name === 'voice.escalation');
  const updSpan = receiver.spans.find(s => s.name === 'voice.reply.update');
  assert.ok(orchSpan && escSpan && updSpan);
  assert.equal(orchSpan.traceId, rootCtx!.traceId);
  assert.equal(escSpan.traceId, rootCtx!.traceId);
  assert.equal(updSpan.parentSpanId, escSpan.spanId);

  const completed = receiver.logs.find(r => r.event_name === 'escalation.completed' && r.voice_request_id === req.requestId);
  assert.ok(completed);
  assert.equal(completed.escalation_dispatch_ms, 2500);
  assert.equal(completed.orch_work_ms, 125_500);
  assert.equal(completed.secretary_return_ms, 3000);
  assert.equal(completed.escalation_e2e_ms, 132_000);

  const latencyHits = runAlertSql('voice_escalation_latency_high', receiver.logs);
  assert.equal(latencyHits.length, 0);
  assertPrivacyAndCardinality(receiver);
});

test('daily voice spend counts cumulative snapshots once and applies final usage corrections', () => {
  const dashboard = JSON.parse(readFileSync(path.join(obsDir, 'definitions/voice-latency-spend.json'), 'utf8'));
  const query = dashboard.tabs[0].panels.find((panel: { id: string; queries: { query: string }[] }) => panel.id === 'Panel_console_4').queries[0].query;
  const day = 86400000000, base = 20000 * day;
  const row = (id: string, at: number, seconds: number, idle: number, event = 'session.heartbeat') => ({ _timestamp: at, service_name: 'console-voice', event_name: event, voice_session_id: id, usage_seconds: seconds, idle_seconds: idle, cost_usd: seconds / 60 * 0.05 });
  const result = runSql(query, [
    row('a', base + 1, 30, 20), row('a', base + 2, 25, 15, 'session.usage'),
    row('b', base + 3, 40, 10), row('b', base + day + 1, 50, 15), row('b', base + day + 2, 60, 20, 'session.usage'),
  ]);
  assert.equal(result.length, 2);
  assert.ok(Math.abs(Number(result[0].billed_minutes) - 65 / 60) < 1e-10);
  assert.ok(Math.abs(Number(result[0].estimated_usd) - 65 / 60 * 0.05) < 1e-10);
  assert.ok(Math.abs(Number(result[0].idle_share_pct) - 100 * 25 / 65) < 1e-10);
  assert.ok(Math.abs(Number(result[1].billed_minutes) - 20 / 60) < 1e-10);
  assert.ok(Math.abs(Number(result[1].estimated_usd) - 20 / 60 * 0.05) < 1e-10);
  assert.ok(Math.abs(Number(result[1].idle_share_pct) - 50) < 1e-10);
});

test('escalation latency excludes orch work while retaining missing-work, return and dispatch thresholds', () => {
  const row = { service_name: 'console-voice', event_name: 'escalation.completed', voice_request_id: 'v-latency',
    escalation_e2e_ms: 200_000, secretary_return_ms: 0, escalation_dispatch_ms: 0 };
  for (const [orch_work_ms, expected] of [[150_000, 0], [10_000, 1], [null, 1], [80_000, 0]] as const) {
    assert.equal(runAlertSql('voice_escalation_latency_high', [{ ...row, orch_work_ms }]).length, expected);
  }
  for (const patch of [{ secretary_return_ms: 15_001 }, { escalation_dispatch_ms: 20_001 }]) {
    assert.equal(runAlertSql('voice_escalation_latency_high', [{ ...row, orch_work_ms: 150_000, ...patch }]).length, 1);
  }
});
