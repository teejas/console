import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createTelemetry as voiceTelemetry, safeAttributes as voiceAttributes } from '../src/telemetry.ts';
import { createTelemetry, safeAttributes } from '../../observability/telemetry-core.ts';
import { COMMON_SAFE_ATTRIBUTE_KEYS, VOICE_SAFE_ATTRIBUTE_KEYS, ORCH_SAFE_ATTRIBUTE_KEYS, CLAUDE_SAFE_ATTRIBUTE_KEYS, METRIC_IDENTIFIER_KEYS } from '../../observability/safe-attributes.ts';

interface OtlpAttr {
  key: string;
  value: { stringValue?: string; intValue?: number | string; doubleValue?: number; boolValue?: boolean };
}

interface OtlpBody {
  resourceLogs?: Array<{ resource: { attributes: OtlpAttr[] }; scopeLogs: Array<{ scope: { name: string }; logRecords: Array<{ attributes: OtlpAttr[]; body: { stringValue: string } }> }> }>;
  resourceSpans?: Array<{ scopeSpans: Array<{ spans: Array<{ startTimeUnixNano: string; endTimeUnixNano: string }> }> }>;
  resourceMetrics?: unknown[];
}

async function receiver(t: TestContext) {
  const received: Array<{ url: string; body: OtlpBody }> = [];
  const server = http.createServer((req, res) => {
    let body = ''; req.on('data', chunk => { body += chunk; }); req.on('end', () => { received.push({ url: req.url ?? '', body: JSON.parse(body) as OtlpBody }); res.end('{}'); });
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { received, endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}
const decode = (list: OtlpAttr[] | undefined): Record<string, string | number | boolean | undefined> =>
  Object.fromEntries((list ?? []).map(({ key, value }) => [key, value.stringValue ?? value.intValue ?? value.doubleValue ?? value.boolValue]));
function attrKeys(value: unknown, keys: string[] = []): string[] {
  if (!value || typeof value !== 'object') return keys;
  const record = value as Record<string, unknown>;
  if (Array.isArray(record.attributes)) keys.push(...(record.attributes as OtlpAttr[]).map(item => item.key));
  for (const [key, child] of Object.entries(record)) if (key !== 'attributes') {
    if (Array.isArray(child)) child.forEach(item => attrKeys(item, keys)); else attrKeys(child, keys);
  }
  return keys;
}

test('voice allowlist matches approved fixture, excludes orch and claude keys, and rejects unknown profiles', () => {
  const approvedVoiceKeys = JSON.parse(readFileSync(new URL('./fixtures/voice-safe-attributes.json', import.meta.url), 'utf8')) as string[];
  assert.deepEqual([...VOICE_SAFE_ATTRIBUTE_KEYS].sort(), [...approvedVoiceKeys].sort());
  for (const key of COMMON_SAFE_ATTRIBUTE_KEYS) {
    assert.ok(VOICE_SAFE_ATTRIBUTE_KEYS.includes(key), `missing common key in voice: ${key}`);
    assert.ok(ORCH_SAFE_ATTRIBUTE_KEYS.includes(key), `missing common key in orch: ${key}`);
  }
  const orchOnly = ORCH_SAFE_ATTRIBUTE_KEYS.filter(key => !COMMON_SAFE_ATTRIBUTE_KEYS.includes(key));
  const claudeOnly = CLAUDE_SAFE_ATTRIBUTE_KEYS.filter(key => !COMMON_SAFE_ATTRIBUTE_KEYS.includes(key));
  assert.ok(orchOnly.length > 0 && claudeOnly.length > 0);
  for (const key of [...orchOnly, ...claudeOnly]) {
    assert.equal(VOICE_SAFE_ATTRIBUTE_KEYS.includes(key), false, `leaked key into voice: ${key}`);
  }
  assert.deepEqual(voiceAttributes({
    ...Object.fromEntries([...orchOnly, ...claudeOnly].map(key => [key, 'fixture_value'])),
    'task.id': 'tsk_1234abcd',
    'parent_task.id': 'tsk_abcdef12',
    'branch.hash': 'br_123456abcdef',
    'hc.terminal': 't1',
    'worker.harness': 'codex',
    'claude.decision': 'allow',
    tool_use_id: 'tool-1',
  }), {});
  assert.deepEqual(voiceAttributes({ 'failure.count': 2, 'orch.session_id': 'session-opaque' }), { 'failure.count': 2, 'orch.session_id': 'session-opaque' });
  for (const badProfile of [
    { allowedKeys: ['unknown.profile.key'] },
    { allowedKeys: CLAUDE_SAFE_ATTRIBUTE_KEYS },
    { serviceName: 'unknown profile' },
    { scopeName: 'unknown scope' },
  ]) {
    assert.throws(() => createTelemetry({ ...badProfile, env: {} }), TypeError);
  }
});

test('voice callers cannot override the service, scope, or allowed keys', async t => {
  const sink = await receiver(t), telemetry = voiceTelemetry({ env: { OTEL_EXPORTER_OTLP_ENDPOINT: sink.endpoint },
    serviceName: 'console-orch-watcher', scopeName: 'console.orch', allowedKeys: ORCH_SAFE_ATTRIBUTE_KEYS,
    resource: { 'console.role': 'orchestrator', 'task.id': 'tsk_1234abcd' } });
  t.after(() => telemetry.close());
  telemetry.log('voice.profile.probe', { 'task.id': 'tsk_1234abcd', 'orch.state': 'working', 'claude.decision': 'allow', 'failure.count': 1 });
  await telemetry.flush();
  const body = sink.received.find(item => item.url === '/v1/logs')!.body.resourceLogs![0];
  assert.equal(decode(body.resource.attributes)['service.name'], 'console-voice');
  assert.equal(body.scopeLogs[0].scope.name, 'console.voice');
  assert.ok(attrKeys(body).every(key => VOICE_SAFE_ATTRIBUTE_KEYS.includes(key)));
  assert.equal(decode(body.scopeLogs[0].logRecords[0].attributes)['failure.count'], 1);
});

test('orch profile exports common/task metadata on spans/logs and strips metric identifiers', async t => {
  const sink = await receiver(t), keys = [...ORCH_SAFE_ATTRIBUTE_KEYS];
  const telemetry = createTelemetry({ env: { OTEL_EXPORTER_OTLP_ENDPOINT: sink.endpoint }, serviceName: 'console-orch-watcher',
    scopeName: 'console.orch', allowedKeys: keys, resource: { 'hc.terminal': 't1', 'console.role': 'orchestrator',
      'task.id': 'tsk_1234abcd', 'workspace.host_paths': '/tmp/PRIVATE_RESOURCE' } });
  keys.push('prompt'); t.after(() => telemetry.close());
  const attrs = { 'task.id': 'tsk_1234abcd', 'parent_task.id': 'tsk_abcdef12', 'branch.hash': 'br_123456abcdef',
    'worker.session_id': 'session-worker', 'worker.harness': 'codex', 'orch.state': 'unknown',
    'orch.dialog_kind': 'trust_prompt', 'orch.session_id': 'session-orch', 'failure.count': 3,
    'task.work_ms': 5, 'task.blocked_ms': 2, 'task.handoff_wait_ms': 1, duration_ms: 8,
    prompt: 'PRIVATE_PROMPT', prompt_text: 'PRIVATE_TEXT', 'user.email': 'private@example.invalid',
    tool_input: 'PRIVATE_TOOL_INPUT', tool_name: 'mcp__custom__foo', 'claude.decision': 'allow' };
  const startTimeMs = 1_700_000_000_000;
  const span = telemetry.startSpan('task.work', { attributes: attrs, startTimeMs }); span.end({}, { endTimeMs: startTimeMs + 8 });
  telemetry.log('task.finished', attrs, span); telemetry.counter('orch.state.seconds', 1, attrs); await telemetry.flush();
  const byUrl = Object.fromEntries(sink.received.map(item => [item.url, item.body]));
  assert.ok(byUrl['/v1/logs'] && byUrl['/v1/traces'] && byUrl['/v1/metrics']);
  const work = byUrl['/v1/traces'].resourceSpans![0].scopeSpans[0].spans[0];
  assert.equal(BigInt(work.startTimeUnixNano), BigInt(startTimeMs) * 1_000_000n);
  assert.equal(BigInt(work.endTimeUnixNano), BigInt(startTimeMs + 8) * 1_000_000n);
  const logs = byUrl['/v1/logs'].resourceLogs![0], row = logs.scopeLogs[0].logRecords[0], out = decode(row.attributes);
  assert.equal(decode(logs.resource.attributes)['service.name'], 'console-orch-watcher');
  assert.equal(decode(logs.resource.attributes)['hc.terminal'], 't1');
  assert.equal(out['task.id'], 'tsk_1234abcd'); assert.equal(out['failure.count'], 3); assert.equal(out['orch.session_id'], 'session-orch');
  assert.equal(out['orch.dialog_kind'], 'trust_prompt'); assert.equal(row.body.stringValue, '');
  assert.ok(attrKeys(byUrl['/v1/metrics']).every(key => !METRIC_IDENTIFIER_KEYS.includes(key)));
  assert.ok(attrKeys(byUrl).every(key => ORCH_SAFE_ATTRIBUTE_KEYS.includes(key)));
  const wire = JSON.stringify(byUrl); for (const bad of ['PRIVATE_', 'private@', 'mcp__custom__foo', 'claude.decision']) assert.ok(!wire.includes(bad));
});

test('orch enum, opaque-id, and duration constraints reject content even on allowed keys', () => {
  const valid = { 'console.role': 'orchestrator', 'task.role': 'planning', 'worker.harness': 'codex', 'orch.state': 'unknown',
    'orch.dialog_kind': 'trust_prompt', 'orch.classifier_rule': 'other', 'orch.compact_trigger': 'auto',
    'orch.alert_kind': 'worker_blocked', 'task.outcome': 'shipped', 'task.ack_source': 'hook_read',
    'task.id': 'tsk_1234abcd', 'parent_task.id': 'tsk_abcdef12', 'branch.hash': 'br_123456abcdef', 'worker.session_id': 'session-worker',
    'worker.turn_index': 2, 'worker.review_round': 1, 'task.work_ms': 4, 'task.blocked_ms': 2, 'task.handoff_wait_ms': 1 };
  assert.deepEqual(safeAttributes(valid, ORCH_SAFE_ATTRIBUTE_KEYS), valid);
  for (const [key, value] of Object.entries(valid)) {
    const bad = typeof value === 'number' ? ['2', -1, Infinity]
      : ['private text', '/tmp/private', key === 'worker.session_id' ? 'x'.repeat(129) : 'unsupported'];
    for (const invalid of bad) assert.deepEqual(safeAttributes({ [key]: invalid }, ORCH_SAFE_ATTRIBUTE_KEYS), {}, key);
  }
  assert.deepEqual(safeAttributes({ 'branch.hash': 'a'.repeat(40), 'task.id': 'not-an-opaque-task' }, ORCH_SAFE_ATTRIBUTE_KEYS), {});
});

test('shared core refuses arbitrary content allowlists and invalid service profiles before SDK loading', async () => {
  let loads = 0; const loadSdk = (): never => { loads++; throw new Error('must not load'); };
  for (const options of [{ allowedKeys: ['prompt'] }, { allowedKeys: ['claude.decision'] }, { serviceName: 'free text service' }, { scopeName: 'free text scope' }]) {
    assert.throws(() => createTelemetry({ ...options, env: {}, loadSdk }), TypeError);
  }
  const disabled = createTelemetry({ env: {}, allowedKeys: ORCH_SAFE_ATTRIBUTE_KEYS, serviceName: 'console-orch-watcher', loadSdk });
  assert.equal(disabled.startSpan('task.work').end(), false); await disabled.close(); assert.equal(loads, 0);
});


test('all producer profiles export string bodies without widening attribute profiles', async t => {
  const sink = await receiver(t), env = { OTEL_EXPORTER_OTLP_ENDPOINT: sink.endpoint };
  const secretToken = 'sk-fakeSecret12345678';
  const metadata = {
    'voice.session_id': 'profile_fixture',
    'voice.turn.role': 'user',
    'task.id': 'tsk_1234abcd',
    prompt: 'PRIVATE_ATTRIBUTE',
  };

  const voice = voiceTelemetry({ env, serviceName: 'custom-service', scopeName: 'custom.scope', allowedKeys: ORCH_SAFE_ATTRIBUTE_KEYS });
  assert.equal(voice.log('voice.transcript', { 'voice.session_id': 'profile_fixture' }, { body: 'Missing role.' }), false);
  assert.equal(voice.log('voice.transcript', { 'voice.turn.role': 'user' }, { body: 'Missing session.' }), false);
  assert.equal(voice.log('voice.transcript', metadata, { body: '   ' }), false);
  assert.equal(voice.log('voice.transcript', metadata, { body: `Synthetic ${secretToken} voice words.` }), true);
  await voice.close();

  const directVoice = createTelemetry({ env, serviceName: 'console-voice', scopeName: 'console.voice', allowedKeys: VOICE_SAFE_ATTRIBUTE_KEYS });
  assert.equal(directVoice.log('voice.transcript', { 'voice.session_id': 'profile_fixture', 'task.id': 'tsk_1234abcd', prompt: 'PRIVATE_ATTRIBUTE' }, { body: `Direct ${secretToken} body.` }), true);
  await directVoice.close();

  const orch = createTelemetry({ env, serviceName: 'console-orch-watcher', scopeName: 'console.orch', allowedKeys: ORCH_SAFE_ATTRIBUTE_KEYS });
  assert.equal(orch.log('task.note', metadata, { body: 'Orch string body.' }), true);
  await orch.close();

  const common = createTelemetry({ env, serviceName: 'console-common', scopeName: 'console.common' });
  assert.equal(common.log('common.note', metadata, { body: 'Common string body.' }), true);
  await common.close();

  const records = sink.received.filter(item => item.url === '/v1/logs').flatMap(item => item.body.resourceLogs ?? [])
    .flatMap(group => group.scopeLogs).flatMap(group => group.logRecords);
  assert.equal(records.length, 4);

  const [voiceRec, directRec, orchRec, commonRec] = records;
  assert.equal(voiceRec.body.stringValue, 'Synthetic [redacted] voice words.');
  assert.equal(decode(voiceRec.attributes)['voice.session_id'], 'profile_fixture');
  assert.equal(decode(voiceRec.attributes)['voice.turn.role'], 'user');
  assert.equal(decode(voiceRec.attributes)['task.id'], undefined);

  assert.equal(directRec.body.stringValue, `Direct ${secretToken} body.`);
  assert.equal(decode(directRec.attributes)['voice.session_id'], 'profile_fixture');
  assert.equal(decode(directRec.attributes)['task.id'], undefined);

  assert.equal(orchRec.body.stringValue, 'Orch string body.');
  assert.equal(decode(orchRec.attributes)['task.id'], 'tsk_1234abcd');
  assert.equal(decode(orchRec.attributes)['voice.session_id'], undefined);
  assert.equal(decode(orchRec.attributes)['voice.turn.role'], undefined);

  assert.equal(commonRec.body.stringValue, 'Common string body.');
  assert.equal(decode(commonRec.attributes)['task.id'], undefined);
  assert.equal(decode(commonRec.attributes)['voice.session_id'], undefined);

  assert.ok(!JSON.stringify(sink.received).includes('PRIVATE_ATTRIBUTE'));
});

test('new voice allowlist attributes enforce enums, booleans, integer bounds, and target privacy', () => {
  const valid = {
    'console.role': 'secretary',
    'orch.state': 'blocked',
    'orch.dialog_kind': 'permission',
    'voice.mode': 'client',
    'voice.delivery_target': 'secretary',
    'voice.announcer_target': 'orch',
    'voice.max_session_ms': 10_800_000,
    'voice.telemetry_enabled': true,
    'voice.tailnet_tls_enabled': false,
    'voice.session_active': true,
    'voice.alert_target_kind': 'primary',
    'voice.alert_decision': 'sent',
    'voice.reply_kind': 'receipt',
    'reply.attempt': 2,
    escalation_dispatch_ms: 420,
    escalation_e2e_ms: 15_000,
    'client.source': 'desktop_main',
  };
  assert.deepEqual(voiceAttributes(valid), valid);
  for (const role of ['secretary', 'manager', 'other']) {
    assert.deepEqual(voiceAttributes({ 'console.role': role }), { 'console.role': role });
  }
  const invalidCases: Array<[string, unknown]> = [
    ['voice.mode', 'invalid'],
    ['voice.delivery_target', 'laptop/t3'],
    ['voice.delivery_target', 'x'.repeat(65)],
    ['voice.delivery_target', 'sk-fakeSecret12345678'],
    ['voice.announcer_target', 'host/t1'],
    ['voice.max_session_ms', -1],
    ['voice.max_session_ms', 1.5],
    ['voice.max_session_ms', '100'],
    ['voice.telemetry_enabled', 'true'],
    ['voice.tailnet_tls_enabled', 1],
    ['voice.session_active', 'yes'],
    ['voice.alert_target_kind', 'other'],
    ['voice.alert_decision', 'ignored'],
    ['voice.reply_kind', 'status'],
    ['reply.attempt', 0],
    ['reply.attempt', 11],
    ['reply.attempt', 1.5],
    ['escalation_dispatch_ms', -5],
    ['escalation_e2e_ms', '100'],
    ['client.source', 'mobile'],
  ];
  for (const [key, value] of invalidCases) {
    assert.deepEqual(voiceAttributes({ [key]: value }), {}, `${key}=${JSON.stringify(value)}`);
  }
});

test('voice metrics strip high-cardinality identifiers while logs and spans retain them, and enabled reflects OTLP state', async t => {
  const disabled = voiceTelemetry({ env: {} });
  assert.equal(disabled.enabled, false);
  await disabled.close();
  const unavailable = voiceTelemetry({
    env: { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4318' },
    loadSdk: () => { throw new Error('missing sdk'); },
  });
  assert.equal(unavailable.enabled, false);
  await unavailable.close();

  const sink = await receiver(t);
  const telemetry = voiceTelemetry({ env: { OTEL_EXPORTER_OTLP_ENDPOINT: sink.endpoint } });
  t.after(() => telemetry.close());
  assert.equal(telemetry.enabled, true);
  const attrs = {
    'voice.request_id': 'v-card-1',
    correlation_id: 'v-card-1',
    'voice.session_id': 'live_card_1',
    'voice.delivery_target': 'secretary',
    'voice.announcer_target': 'orch',
    'voice.mode': 'client',
    error_class: 'withdrawn',
  };
  const span = telemetry.startSpan('voice.request', { attributes: attrs });
  span.end();
  telemetry.log('server.start', attrs, span);
  telemetry.counter('reply_outbox_enqueued', 1, attrs);
  await telemetry.flush();

  const byUrl = Object.fromEntries(sink.received.map(item => [item.url, item.body]));
  const metricKeys = attrKeys(byUrl['/v1/metrics']);
  for (const idKey of ['voice.request_id', 'correlation_id', 'voice.session_id', 'voice.delivery_target', 'voice.announcer_target']) {
    assert.ok(METRIC_IDENTIFIER_KEYS.includes(idKey), idKey);
    assert.equal(metricKeys.includes(idKey), false, `metric leaked ${idKey}`);
  }
  assert.ok(metricKeys.includes('voice.mode'));
  assert.ok(metricKeys.includes('error_class'));
  const logOut = decode(byUrl['/v1/logs'].resourceLogs![0].scopeLogs[0].logRecords[0].attributes);
  assert.equal(logOut['voice.request_id'], 'v-card-1');
  assert.equal(logOut['voice.delivery_target'], 'secretary');
  assert.equal(logOut['voice.announcer_target'], 'orch');
});
