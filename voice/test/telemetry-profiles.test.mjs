import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { once } from 'node:events';
import http from 'node:http';
import { createTelemetry as voiceTelemetry, safeAttributes as voiceAttributes, SAFE_ATTRIBUTE_KEYS } from '../src/telemetry.mjs';
import { createTelemetry, safeAttributes } from '../../observability/telemetry-core.mjs';
import { COMMON_SAFE_ATTRIBUTE_KEYS, VOICE_SAFE_ATTRIBUTE_KEYS, ORCH_SAFE_ATTRIBUTE_KEYS, CLAUDE_SAFE_ATTRIBUTE_KEYS, METRIC_IDENTIFIER_KEYS } from '../../observability/safe-attributes.mjs';

async function receiver(t) {
  const received = [], server = http.createServer((req, res) => {
    let body = ''; req.on('data', chunk => { body += chunk; }); req.on('end', () => { received.push({ url: req.url, body: JSON.parse(body) }); res.end('{}'); });
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { received, endpoint: `http://127.0.0.1:${server.address().port}` };
}
const decode = list => Object.fromEntries((list ?? []).map(({ key, value }) => [key, value.stringValue ?? value.intValue ?? value.doubleValue ?? value.boolValue]));
function attrKeys(value, keys = []) {
  if (!value || typeof value !== 'object') return keys;
  if (Array.isArray(value.attributes)) keys.push(...value.attributes.map(item => item.key));
  for (const [key, child] of Object.entries(value)) if (key !== 'attributes') {
    if (Array.isArray(child)) child.forEach(item => attrKeys(item, keys)); else attrKeys(child, keys);
  }
  return keys;
}

test('voice allowlist matches its pre-extraction contract exactly and rejects new profiles', () => {
  const previous = JSON.parse(readFileSync(new URL('./fixtures/voice-safe-attributes.json', import.meta.url), 'utf8'));
  assert.deepEqual(VOICE_SAFE_ATTRIBUTE_KEYS, previous); assert.deepEqual(SAFE_ATTRIBUTE_KEYS, previous);
  const newKeys = [...ORCH_SAFE_ATTRIBUTE_KEYS, ...CLAUDE_SAFE_ATTRIBUTE_KEYS].filter(key => !previous.includes(key));
  assert.deepEqual(voiceAttributes(Object.fromEntries(newKeys.map(key => [key, 'fixture_value']))), {});
  assert.deepEqual(voiceAttributes({ 'failure.count': 2, 'orch.session_id': 'session-opaque' }), { 'failure.count': 2, 'orch.session_id': 'session-opaque' });
  for (const key of COMMON_SAFE_ATTRIBUTE_KEYS) assert.ok(VOICE_SAFE_ATTRIBUTE_KEYS.includes(key) && ORCH_SAFE_ATTRIBUTE_KEYS.includes(key));
});

test('voice callers cannot override the service, scope, or allowed keys', async t => {
  const sink = await receiver(t), telemetry = voiceTelemetry({ env: { OTEL_EXPORTER_OTLP_ENDPOINT: sink.endpoint },
    serviceName: 'console-orch-watcher', scopeName: 'console.orch', allowedKeys: ORCH_SAFE_ATTRIBUTE_KEYS,
    resource: { 'console.role': 'orchestrator', 'task.id': 'tsk_1234abcd' } });
  t.after(() => telemetry.close());
  telemetry.log('voice.profile.probe', { 'task.id': 'tsk_1234abcd', 'orch.state': 'working', 'claude.decision': 'allow', 'failure.count': 1 });
  await telemetry.flush();
  const body = sink.received.find(item => item.url === '/v1/logs').body.resourceLogs[0];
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
  const work = byUrl['/v1/traces'].resourceSpans[0].scopeSpans[0].spans[0];
  assert.equal(BigInt(work.startTimeUnixNano), BigInt(startTimeMs) * 1_000_000n);
  assert.equal(BigInt(work.endTimeUnixNano), BigInt(startTimeMs + 8) * 1_000_000n);
  const logs = byUrl['/v1/logs'].resourceLogs[0], row = logs.scopeLogs[0].logRecords[0], out = decode(row.attributes);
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
  let loads = 0; const loadSdk = () => { loads++; throw new Error('must not load'); };
  for (const options of [{ allowedKeys: ['prompt'] }, { allowedKeys: ['claude.decision'] }, { serviceName: 'free text service' }, { scopeName: 'free text scope' }]) {
    assert.throws(() => createTelemetry({ ...options, env: {}, loadSdk }), TypeError);
  }
  const disabled = createTelemetry({ env: {}, allowedKeys: ORCH_SAFE_ATTRIBUTE_KEYS, serviceName: 'console-orch-watcher', loadSdk });
  assert.equal(disabled.startSpan('task.work').end(), false); await disabled.close(); assert.equal(loads, 0);
});


test('transcript bodies require the canonical voice profile rather than a caller-selected voice scope', async t => {
  const sink = await receiver(t), env = { OTEL_EXPORTER_OTLP_ENDPOINT: sink.endpoint };
  const metadata = { 'voice.session_id': 'profile_fixture', 'voice.turn.role': 'user' };
  const profiles = [VOICE_SAFE_ATTRIBUTE_KEYS, ORCH_SAFE_ATTRIBUTE_KEYS, [...VOICE_SAFE_ATTRIBUTE_KEYS], [...new Set([...VOICE_SAFE_ATTRIBUTE_KEYS, ...ORCH_SAFE_ATTRIBUTE_KEYS])]];
  for (const allowedKeys of profiles) {
    const telemetry = createTelemetry({ env, serviceName: 'console-voice', scopeName: 'console.voice', allowedKeys });
    telemetry.log('voice.transcript', metadata, { body: 'PRIVATE_NONVOICE_BODY' }); await telemetry.close();
  }
  const native = createTelemetry({ env, serviceName: 'claude-code', scopeName: 'console.voice', allowedKeys: VOICE_SAFE_ATTRIBUTE_KEYS });
  native.log('voice.transcript', metadata, { body: 'PRIVATE_NATIVE_BODY' }); await native.close();
  const defaultProfile = createTelemetry({ env, serviceName: 'console-voice', scopeName: 'console.voice' });
  defaultProfile.log('voice.transcript', metadata, { body: 'PRIVATE_DEFAULT_PROFILE_BODY' }); await defaultProfile.close();
  const forged = createTelemetry({ env, serviceName: 'console-voice', scopeName: 'console.voice', allowedKeys: VOICE_SAFE_ATTRIBUTE_KEYS,
    voiceWrapperToken: Symbol('voice-wrapper'), allowTranscriptBodies: true });
  forged.log('voice.transcript', metadata, { body: 'PRIVATE_FORGED_CAPABILITY' }); await forged.close();
  const voice = voiceTelemetry({ env, serviceName: 'custom-service', scopeName: 'custom.scope', allowedKeys: ORCH_SAFE_ATTRIBUTE_KEYS });
  assert.equal(voice.log('voice.transcript', metadata, { body: 'Synthetic approved voice words.' }), true); await voice.close();
  const records = sink.received.filter(item => item.url === '/v1/logs').flatMap(item => item.body.resourceLogs)
    .flatMap(group => group.scopeLogs).flatMap(group => group.logRecords);
  assert.equal(records.length, 8);
  assert.deepEqual(records.map(record => record.body.stringValue), ['', '', '', '', '', '', '', 'Synthetic approved voice words.']);
  assert.ok(!JSON.stringify(sink.received).includes('PRIVATE_'));
});
