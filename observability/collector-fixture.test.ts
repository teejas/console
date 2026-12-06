import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { parse, stringify } from 'yaml';
import { COLLECTOR_ALLOWED_KEYS, METRIC_IDENTIFIER_KEYS } from './safe-attributes.ts';

interface Attribute {
  key: string;
  value: { stringValue?: string; intValue?: string; boolValue?: boolean };
}

interface LogRecord {
  body: { stringValue: string };
  attributes: Attribute[];
}

interface LogGroup {
  resource: { attributes: Attribute[] };
  scopeLogs: { logRecords: LogRecord[] }[];
}

interface SpanRecord {
  attributes: Attribute[];
  events: { attributes: Attribute[] }[];
  links?: unknown[];
  status?: { message?: string };
  traceState?: string;
}

interface OtlpEnvelope {
  resourceLogs?: { scopeLogs?: { logRecords?: unknown[] }[] }[];
  resourceSpans?: { scopeSpans?: { spans?: unknown[] }[] }[];
  resourceMetrics?: { scopeMetrics?: { metrics?: { sum?: { dataPoints?: unknown[] } }[] }[] }[];
}

interface FixtureOutput {
  logs: { resourceLogs?: LogGroup[] }[];
  traces: { resourceSpans: { scopeSpans: { spans: SpanRecord[] }[] }[] }[];
  metrics: unknown[];
}

const obs = path.dirname(fileURLToPath(import.meta.url)), root = path.dirname(obs);
const yaml = <T>(file: string): T => parse(readFileSync(path.join(obs, file), 'utf8'), { version: '1.2' });
const image = yaml<{ services: { otelcol: { image: string } } }>('compose.yaml').services.otelcol.image;
function docker(args: string[], timeout = 30_000) {
  return execFileSync('docker', args, { encoding: 'utf8', timeout, maxBuffer: 4 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
}
const attributes = (values: Record<string, unknown>) => Object.entries(values).map(([key, value]) => ({ key, value: typeof value === 'boolean'
  ? { boolValue: value } : typeof value === 'number' ? { intValue: String(value) } : { stringValue: value } }));
const fromAttributes = (values: Attribute[] | undefined) => Object.fromEntries((values ?? []).map(({ key, value }) => [key, value.stringValue ?? value.intValue ?? value.boolValue]));
function allAttributes(value: unknown, result: Attribute[] = []): Attribute[] {
  if (!value || typeof value !== 'object') return result;
  if (Array.isArray((value as { attributes?: unknown }).attributes)) result.push(...(value as { attributes: Attribute[] }).attributes);
  for (const [key, child] of Object.entries(value)) if (key !== 'attributes') {
    if (Array.isArray(child)) child.forEach(item => allAttributes(item, result)); else allAttributes(child, result);
  }
  return result;
}

const native = {
  source: 'user', decision: 'allow', trigger: 'auto', effort: 'high', speed: 'standard',
  stop_reason: 'end_turn', success: true, attempt: 1, start_type: 'startup', status_code: 200,
  tool_name: 'mcp__custom__foo', 'event.name': 'tool_result', 'session.id': '00000000-0000-4000-8000-000000000001',
  'prompt.id': '00000000-0000-4000-8000-000000000002', tool_use_id: 'tool_1234', input_tokens: 20,
  output_tokens: 10, cache_creation_tokens: 5, cost_usd_micros: 7, model: 'example-model',
  'user.email': 'private@example.invalid', prompt: 'PRIVATE_PROMPT', prompt_text: 'PRIVATE_PROMPT_TEXT',
  tool_input: 'PRIVATE_TOOL_INPUT', reason: 'PRIVATE_REASON', 'workspace.host_paths': '/tmp/PRIVATE_WORKTREE',
  'vcs.revision': 'PRIVATE_REVISION', 'vcs.repository.url': 'https://example.invalid/PRIVATE_REPO',
};
const resource = (service: string) => ({ attributes: attributes({ 'service.name': service, 'service.version': '2.1.336',
  'console.role': 'orchestrator', 'hc.terminal': 't1', 'session.id': native['session.id'],
  'user.email': 'private@example.invalid', 'workspace.host_paths': '/tmp/PRIVATE_RESOURCE_PATH', 'vcs.revision': 'PRIVATE_REVISION' }) });
const scope = (name: string) => ({ name, version: '2.1.336', attributes: attributes({ private_scope: 'PRIVATE_SCOPE' }) });
const log = (attrs: Record<string, unknown>) => ({ timeUnixNano: '1700000000000000000', severityNumber: 9, severityText: 'INFO',
  body: { stringValue: 'Ordinary collector log.' }, attributes: attributes(attrs) });

function fixturePayloads() {
  const voiceMetadata = { 'event.name': 'voice.transcript', 'voice.session_id': 'transcript_fixture', 'voice.turn.role': 'user' };
  const nativeLogs = [native, { ...native, tool_name: 'Read' }, { ...native, tool_name: 'custom_tool' },
    { ...native, tool_name: 42 }, { ...native, tool_name: undefined, tool_name_safe: 'PRIVATE_TOOL_NAME' }, { ...native, ...voiceMetadata }];
  return {
    logs: { resourceLogs: [
      { resource: resource('claude-code'), scopeLogs: [{ scope: scope('com.anthropic.claude_code'), logRecords: nativeLogs.map(value => log(Object.fromEntries(Object.entries(value).filter(([, value]) => value !== undefined)))) }] },
      { resource: resource('claude-code'), scopeLogs: [{ scope: scope('console.voice'), logRecords: [log({ ...native, ...voiceMetadata })] }] },
      { resource: resource('example-service'), scopeLogs: [{ scope: scope('com.anthropic.claude_code'), logRecords: [log(native)] }] },
      { resource: resource('console-voice'), scopeLogs: [{ scope: scope('console.voice'), logRecords: [log({ ...native, tool_name_safe: 'Bash' }), { ...log(voiceMetadata), body: { stringValue: 'Synthetic safe voice words.' } }] }] },
      { resource: resource('body-fixture'), scopeLogs: [{ scope: scope('example.logger'), logRecords: [
        { ...log({ 'event.name': 'body.fixture' }), body: { stringValue: 'Plain collector message.' } },
        { ...log({ 'event.name': 'body.fixture' }), body: { stringValue: 'Before sk-fakeSecret12345678 after' } },
        { ...log({ 'event.name': 'body.fixture' }), body: { intValue: '42' } },
        { ...log({ 'event.name': 'body.fixture' }), body: { stringValue: '界'.repeat(4000) } },
        { ...log({ 'event.name': 'body.fixture' }), body: { stringValue: ' '.repeat(8180) + 'sk-fakeSecret12345678' } },
      ] }] },
    ] },
    traces: { resourceSpans: [{ resource: resource('claude-code'), scopeSpans: [{ scope: scope('com.anthropic.claude_code'), spans: [{
      traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), name: 'claude_code.tool', kind: 1,
      startTimeUnixNano: '1700000000000000000', endTimeUnixNano: '1700000000001000000', attributes: attributes(native),
      status: { code: 2, message: 'PRIVATE_STATUS' }, traceState: 'private=PRIVATE_TRACE_STATE',
      links: [{ traceId: 'c'.repeat(32), spanId: 'd'.repeat(16), attributes: attributes({ private_link: 'PRIVATE_LINK' }) }],
      events: [{ timeUnixNano: '1700000000000500000', name: 'tool_result', attributes: attributes(native) }],
    }] }] }] },
    metrics: { resourceMetrics: [{ resource: resource('claude-code'), scopeMetrics: [{ scope: scope('com.anthropic.claude_code'), metrics: [{
      name: 'claude_code.token.usage', description: 'PRIVATE_DESCRIPTION', unit: '1',
      sum: { aggregationTemporality: 1, isMonotonic: true, dataPoints: [{ startTimeUnixNano: '1700000000000000000', timeUnixNano: '1700000000001000000', asInt: '2',
        attributes: attributes({ ...native, type: 'input', 'task.id': 'tsk_1234abcd', 'branch.hash': 'br_123456abcdef', 'hc.terminal': 't1',
          'voice.request_id': 'v-fixture-1', correlation_id: 'v-fixture-1', 'voice.session_id': 'live_fixture',
          'voice.delivery_target': 'secretary', 'voice.announcer_target': 'orch' }),
        exemplars: [{ timeUnixNano: '1700000000001000000', asInt: '2', filteredAttributes: attributes({ private_exemplar: 'PRIVATE_EXEMPLAR' }) }],
      }] },
    }] }] }] },
  };
}

test('pinned collector validates base/overlay and sanitizes native OTLP fixtures without network access', { timeout: 180_000 }, async t => {
  try { docker(['version', '--format', '{{.Server.Version}}'], 3000); }
  catch { if (process.env.REQUIRE_COLLECTOR_FIXTURE === '1') assert.fail('Docker is required for collector fixtures'); t.skip('Docker unavailable; set REQUIRE_COLLECTOR_FIXTURE=1 to require this gate'); return; }
  try { docker(['image', 'inspect', image], 3000); }
  catch {
    if (process.env.REQUIRE_COLLECTOR_FIXTURE !== '1') {
      t.skip('Collector image not cached locally; pull it or set REQUIRE_COLLECTOR_FIXTURE=1');
      return;
    }
    docker(['pull', image], 120_000);
  }
  const dir = mkdtempSync(path.join(root, '.collector-fixture-')); let container: string | undefined;
  t.after(() => { if (container) { try { docker(['rm', '-f', container], 5000); } catch {} } rmSync(dir, { recursive: true, force: true }); });
  mkdirSync(path.join(dir, 'queue'), { mode: 0o700 });
  writeFileSync(path.join(dir, 'token'), 'VALIDATION_PLACEHOLDER\n', { mode: 0o600 });
  const common = ['--rm', '--pull=never', '--network', 'none', '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    '--user', `${process.getuid!()}:${process.getgid!()}`, '--mount', `type=bind,src=${obs},dst=/config,readonly`,
    '--mount', `type=bind,src=${dir},dst=/fixture`, '-e', 'CONSOLE_OBS_STATE=/fixture',
    '-e', 'OPENOBSERVE_AUTHORIZATION=Basic VALIDATION_PLACEHOLDER', '-e', 'CONSOLE_OTLP_TOKEN_FILE=/fixture/token'];
  docker(['run', ...common, image, 'validate', '--config=/config/otelcol.yaml']);
  docker(['run', ...common, image, 'validate', '--config=/config/otelcol.yaml', '--config=/config/otelcol-tailnet.yaml']);
  const base = yaml<{ processors: unknown; service: { telemetry: unknown; pipelines: Record<string, { processors: string[] }> } }>('otelcol.yaml');
  const signals = ['logs', 'traces', 'metrics'] as const;
  const config = { receivers: { otlp_json_file: { include: ['/fixture/*.input.jsonl'], start_at: 'beginning', poll_interval: '100ms', include_file_name: false } },
    processors: base.processors, exporters: Object.fromEntries(signals.map(signal => [`file/${signal}`, { path: `/fixture/${signal}.output.jsonl`, flush_interval: '100ms' }])),
    service: { telemetry: base.service.telemetry, pipelines: Object.fromEntries(signals.map(signal => [signal, {
      receivers: ['otlp_json_file'], processors: base.service.pipelines[signal].processors, exporters: [`file/${signal}`],
    }])) } };
  const payloads = fixturePayloads();
  const recordCount: Record<typeof signals[number], (items: OtlpEnvelope[]) => number> = {
    logs: items => items.flatMap(p => p.resourceLogs ?? []).flatMap(r => r.scopeLogs ?? []).flatMap(s => s.logRecords ?? []).length,
    traces: items => items.flatMap(p => p.resourceSpans ?? []).flatMap(r => r.scopeSpans ?? []).flatMap(s => s.spans ?? []).length,
    metrics: items => items.flatMap(p => p.resourceMetrics ?? []).flatMap(r => r.scopeMetrics ?? []).flatMap(s => s.metrics ?? []).flatMap(m => m.sum?.dataPoints ?? []).length,
  };
  const expectedCounts = Object.fromEntries(signals.map(signal => [signal, recordCount[signal]([payloads[signal]])]));
  for (const [signal, payload] of Object.entries(payloads)) writeFileSync(path.join(dir, `${signal}.input.jsonl`), `${JSON.stringify(payload)}\n`, { mode: 0o600 });
  writeFileSync(path.join(dir, 'fixture.yaml'), stringify(config, { lineWidth: 0 }), { mode: 0o600 });
  container = docker(['run', '--detach', ...common, image, '--config=/fixture/fixture.yaml']).trim();
  const output: Partial<FixtureOutput> = {};
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    for (const signal of signals) {
      const file = path.join(dir, `${signal}.output.jsonl`);
      if (existsSync(file)) {
        const lines = readFileSync(file, 'utf8').trim().split('\n').filter(Boolean);
        if (lines.length) { try { output[signal] = lines.map(line => JSON.parse(line)); } catch {} }
      }
    }
    if (signals.every(signal => recordCount[signal]((output[signal] ?? []) as OtlpEnvelope[]) >= expectedCounts[signal])) break;
    await delay(100);
  }
  for (const signal of signals) {
    assert.equal(recordCount[signal]((output[signal] ?? []) as OtlpEnvelope[]), expectedCounts[signal], `Collector must export all ${signal} fixture records`);
  }
  const wire = JSON.stringify(output);
  for (const forbidden of ['PRIVATE_', 'private@example.invalid', 'mcp__custom__foo', 'custom_tool']) assert.ok(!wire.includes(forbidden), forbidden);
  for (const entry of allAttributes(output)) assert.ok(COLLECTOR_ALLOWED_KEYS.includes(entry.key), entry.key);
  const logs = output.logs!.flatMap(payload => payload.resourceLogs ?? []);
  const nativeRows = logs.filter(group => fromAttributes(group.resource.attributes)['service.name'] === 'claude-code')
    .flatMap(group => group.scopeLogs.flatMap(scope => scope.logRecords));
  assert.equal(nativeRows.length, 7);
  assert.ok(nativeRows.every(row => row.body.stringValue === 'Ordinary collector log.'), 'All native string bodies survive independently of scope or transcript tags');
  assert.deepEqual(nativeRows.map(row => fromAttributes(row.attributes).tool_name_safe), ['mcp_other', 'Read', 'other', 'other', 'other', 'mcp_other', 'mcp_other']);
  const expected = { 'claude.decision': 'allow', 'claude.decision_source': 'user', 'claude.compact_trigger': 'auto',
    'claude.effort': 'high', 'claude.speed': 'standard', 'claude.stop_reason': 'end_turn', 'claude.success': true,
    'claude.attempt': '1', 'claude.start_type': 'startup', 'http.status_code': '200' };
  for (const [key, value] of Object.entries(expected)) assert.equal(fromAttributes(nativeRows[0].attributes)[key], value, key);
  assert.equal(fromAttributes(nativeRows[0].attributes)['session.id'], native['session.id']);
  const voice = logs.find(group => fromAttributes(group.resource.attributes)['service.name'] === 'console-voice')!.scopeLogs[0].logRecords[0];
  assert.equal(fromAttributes(voice.attributes)['claude.decision'], undefined);
  assert.equal(fromAttributes(voice.attributes).tool_name_safe, 'Bash');
  const voiceTranscript = logs.find(group => fromAttributes(group.resource.attributes)['service.name'] === 'console-voice')!.scopeLogs[0].logRecords[1];
  assert.equal(voiceTranscript.body.stringValue, 'Synthetic safe voice words.');
  const bodyRows = logs.find(group => fromAttributes(group.resource.attributes)['service.name'] === 'body-fixture')!.scopeLogs[0].logRecords;
  assert.deepEqual(bodyRows.map(row => row.body.stringValue), ['Plain collector message.', 'Before [redacted] after', '',
    '界'.repeat(2730), ' '.repeat(8180) + '[redacted]']);
  assert.ok(bodyRows.every(row => Buffer.byteLength(row.body.stringValue) <= 8192));
  assert.ok(!wire.includes('sk-fakeSecret12345678'));
  const scopeFallback = logs.find(group => fromAttributes(group.resource.attributes)['service.name'] === 'example-service')!.scopeLogs[0].logRecords[0];
  assert.equal(fromAttributes(scopeFallback.attributes)['claude.decision'], 'allow');
  const metrics = allAttributes(output.metrics);
  assert.ok(metrics.some(item => item.key === 'claude.metric_type' && item.value.stringValue === 'input'));
  assert.ok(metrics.every(item => !METRIC_IDENTIFIER_KEYS.includes(item.key)));
  const spans = output.traces!.flatMap(payload => payload.resourceSpans).flatMap(group => group.scopeSpans).flatMap(group => group.spans);
  assert.equal(fromAttributes(spans[0].attributes).tool_name_safe, 'mcp_other');
  assert.equal(fromAttributes(spans[0].events[0].attributes).tool_name_safe, 'mcp_other');
  assert.ok(!spans[0].links?.length); assert.ok(!spans[0].status?.message); assert.ok(!spans[0].traceState);
});
