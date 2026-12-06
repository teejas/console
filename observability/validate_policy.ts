import assert from 'node:assert/strict';
import { ALERT_ROUTING_POLICY } from './alert-policy.ts';
import type { Alert } from './monitoring-coverage.ts';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { test } from 'node:test';
import { parse } from 'yaml';
import { SECRET_TOKEN_PATTERNS, SECRET_ALLOWED_VALUES } from '../voice/src/secret-redaction.ts';
import { TRANSCRIPT_BODY_MAX_BYTES } from '../voice/src/telemetry.ts';
import { COLLECTOR_ALLOWED_KEYS, METRIC_IDENTIFIER_KEYS } from './safe-attributes.ts';
import { ALLOWED_SQL_COLUMNS, extractSqlColumns } from './monitoring-coverage.ts';

interface TransformGroup {
  context: string;
  statements: string[];
  conditions?: string[];
}

interface TransformProcessor {
  error_mode: string;
  log_statements: TransformGroup[];
  trace_statements: TransformGroup[];
  metric_statements: TransformGroup[];
}

interface CollectorConfig {
  receivers: Record<string, { protocols: { http: { endpoint: string; auth: { authenticator: string } } } }>;
  extensions: { file_storage: { max_size: number } };
  processors: {
    redaction: { allow_all_keys: boolean; summary: string; allowed_keys: string[]; blocked_values: string[]; allowed_values: string[] };
    'transform/sanitize_surfaces': TransformProcessor;
    batch?: unknown;
  };
  exporters: Record<string, {
    endpoint: string;
    sending_queue: { storage: string; sizer: string; queue_size: number; block_on_overflow: boolean; batch: unknown };
    retry_on_failure: { max_elapsed_time: number };
  }>;
  service: { pipelines: Record<string, { processors: string[]; receivers: string[] }>; extensions: string[] };
}

interface ComposeConfig {
  services: Record<string, {
    image: string;
    restart: string;
    read_only: boolean;
    cap_drop: string[];
    security_opt: string[];
    ports: string[];
    volumes: string[];
    environment: Record<string, string>;
    command: string[];
  }>;
  volumes: Record<string, unknown>;
}

const dir = path.dirname(fileURLToPath(import.meta.url));

function loadYaml<T>(name: string): T {
  return parse(readFileSync(path.join(dir, name), 'utf8'), { version: '1.2' });
}

function compileRe2(pattern: string) {
  assert.doesNotMatch(pattern, /\(\?[<!=]|\\[1-9]/, `RE2-incompatible regex: ${pattern}`);
  if (pattern.startsWith('(?i)')) return new RegExp(pattern.slice(4), 'i');
  if (pattern.includes('(?i:')) {
    if (/^\^\(\?i:[^()]+\)\[0-9\]\?\$$/.test(pattern)) {
      return new RegExp(pattern.replace('(?i:', '(?:'), 'i');
    }
    const alt = /^\(\?i:([^()]+)\)\|(.*)$/.exec(pattern);
    if (alt) {
      const ci = new RegExp(alt[1], 'i');
      const cs = new RegExp(alt[2]);
      return { test: (value: string) => ci.test(value) || cs.test(value) };
    }
  }
  return new RegExp(pattern);
}

function unescapeOttlString(raw: string) {
  return raw.replace(/\\\\/g, '\\').replace(/\\"/g, '"');
}

function extractIsMatchPatterns(statement: string) {
  const patterns = [];
  for (const match of statement.matchAll(/IsMatch\([^,]+,\s*"((?:\\.|[^"\\])*)"\)/g)) {
    patterns.push(unescapeOttlString(match[1]));
  }
  return patterns;
}

const base = loadYaml<CollectorConfig>('otelcol.yaml');
const tailnet = loadYaml<CollectorConfig>('otelcol-tailnet.yaml');
const compose = loadYaml<ComposeConfig>('compose.yaml');
const composeTailnet = loadYaml<ComposeConfig>('compose.tailnet.yaml');

test('Docker Compose stack pins official images by digest, binds 127.0.0.1 only, hardens OpenObserve, and uses named volumes', () => {
  const { openobserve, otelcol } = compose.services;
  assert.match(openobserve.image, /^public\.ecr\.aws\/zinclabs\/openobserve(?::[^@\s]+)?@sha256:[0-9a-f]{64}$/);
  assert.match(otelcol.image, /^otel\/opentelemetry-collector-contrib(?::[^@\s]+)?@sha256:[0-9a-f]{64}$/);

  const declaredVolumes = new Set(Object.keys(compose.volumes ?? {}));
  assert.ok(declaredVolumes.size >= 2);
  for (const svc of [openobserve, otelcol]) {
    assert.equal(svc.read_only, true);
    assert.deepEqual(svc.cap_drop, ['ALL']);
    assert.ok(svc.security_opt.includes('no-new-privileges:true'));
    assert.ok(svc.ports.length > 0);
    for (const port of svc.ports) {
      assert.ok(String(port).startsWith('127.0.0.1:'), `non-loopback port publish in compose.yaml: ${port}`);
    }
    for (const mount of svc.volumes ?? []) {
      const [source] = String(mount).split(':');
      if (source.startsWith('.') || source.startsWith('/')) {
        assert.ok(String(mount).endsWith(':ro'), `writable host bind mount in compose.yaml: ${mount}`);
      } else {
        assert.ok(declaredVolumes.has(source), `undeclared volume in compose.yaml: ${mount}`);
      }
    }
  }

  for (const [key, expected] of Object.entries({
    ZO_GRPC_ADDR: '127.0.0.1',
    ZO_TELEMETRY: 'false',
    ZO_MODEL_PRICING_ENABLED: 'false',
    ZO_MMDB_DISABLE_DOWNLOAD: 'true',
    ZO_KEYEVENT_TELEMETRY_URL: '',
    ZO_USAGE_REPORTING_ENABLED: 'false',
    ZO_USAGE_REPORTING_ERRORS_ENABLED: 'false',
    ZO_SYNTHETICS_ENABLED: 'false',
    ZO_FEATURE_PROFILING_ENABLED: 'false',
    ZO_SELF_PROFILES_ENABLED: 'false',
    ZO_RUM_ENABLED: 'false',
    ZO_TRACING_ENABLED: 'false',
    ZO_TRACING_SEARCH_ENABLED: 'false',
    ZO_PRINT_KEY_EVENT: 'false',
  })) {
    assert.equal(openobserve.environment[key], expected, `openobserve.environment.${key}`);
  }

  const tailnetSvc = composeTailnet.services.otelcol;
  assert.deepEqual(tailnetSvc.command, ['--config=/etc/otelcol/otelcol.yaml', '--config=/etc/otelcol/otelcol-tailnet.yaml']);
  assert.equal(tailnetSvc.ports.length, 1);
  assert.match(tailnetSvc.ports[0], /^\$\{CONSOLE_OTLP_TAILNET_IP:\?[^}]+\}:4318:4319$/);
  const tokenPath = tailnetSvc.environment.CONSOLE_OTLP_TOKEN_FILE;
  assert.ok(typeof tokenPath === 'string' && tokenPath.startsWith('/'));
  assert.ok(tailnetSvc.volumes.every(v => String(v).endsWith(':ro')));
  assert.ok(tailnetSvc.volumes.some(v => /^\$\{CONSOLE_OTLP_TOKEN_FILE:\?[^}]+\}:/.test(v) && String(v).endsWith(`:${tokenPath}:ro`)));
});

test('collector pipelines, container endpoints, queue bounds, allowlist parity, and tailnet auth match policy', () => {
  assert.equal(base.receivers.otlp.protocols.http.endpoint, '0.0.0.0:4318');
  assert.equal(tailnet.receivers['otlp/tailnet'].protocols.http.endpoint, '0.0.0.0:4319');
  assert.equal(base.extensions.file_storage.max_size, 67108864);
  assert.equal(base.processors.redaction.allow_all_keys, false);
  assert.equal(base.processors.redaction.summary, 'silent');
  assert.deepEqual(base.processors.redaction.allowed_keys, [...COLLECTOR_ALLOWED_KEYS]);
  assert.equal(base.processors['transform/sanitize_surfaces'].error_mode, 'propagate');
  assert.equal(base.processors.batch, undefined);

  const expectedProcessors = ['memory_limiter', 'transform/sanitize_surfaces', 'redaction'];
  for (const signal of ['logs', 'traces', 'metrics']) {
    assert.deepEqual(base.service.pipelines[signal].processors, expectedProcessors);
    assert.deepEqual(tailnet.service.pipelines[signal].processors, expectedProcessors);
    assert.deepEqual(tailnet.service.pipelines[signal].receivers, ['otlp', 'otlp/tailnet']);
    const exporter = base.exporters[`otlp_http/${signal}`];
    assert.equal(exporter.endpoint, 'http://openobserve:5080/api/default');
    assert.equal(exporter.sending_queue.storage, 'file_storage');
    assert.equal(exporter.sending_queue.sizer, 'requests');
    assert.equal(exporter.sending_queue.queue_size, 256);
    assert.equal(exporter.sending_queue.block_on_overflow, false);
    assert.deepEqual(exporter.sending_queue.batch, {
      sizer: 'items',
      flush_timeout: '1s',
      min_size: 128,
      max_size: 128,
    });
    assert.equal(exporter.retry_on_failure.max_elapsed_time, 0);
  }
  assert.equal(tailnet.receivers['otlp/tailnet'].protocols.http.auth.authenticator, 'bearertokenauth/tailnet');
  assert.ok(tailnet.service.extensions.includes('bearertokenauth/tailnet'));
});

test('collector blocked_values catches fake secrets including Slack and 40-char AWS-secret shapes without blocking safe IDs', () => {
  assert.deepEqual(base.processors.redaction.blocked_values, SECRET_TOKEN_PATTERNS);
  assert.deepEqual(base.processors.redaction.allowed_values, SECRET_ALLOWED_VALUES);
  const allowed = base.processors.redaction.allowed_values.map(compileRe2);
  const regexes = base.processors.redaction.blocked_values.map(compileRe2);
  const fakeSecrets = [
    'Bearer fake-token',
    'bearer fake-token',
    'sk-fakeSecret12345678',
    'ghp_FAKESECRET123456',
    'gho_FAKESECRET123456',
    'ghu_FAKESECRET123456',
    'ghs_FAKESECRET123456',
    'ghr_FAKESECRET123456',
    'github_pat_FAKESECRET123456',
    'xoxa-1234567890-FAKESECRET',
    'xoxb-1234567890-FAKESECRET',
    'xoxp-1234567890-FAKESECRET',
    'xoxr-1234567890-FAKESECRET',
    'xoxs-1234567890-FAKESECRET',
    'ASIA' + 'A'.repeat(16),
    'AKIA1234567890123456', // trufflehog:ignore
    'wJalrXUtnFEMI/K7MDENG/bPxRfiCYFAKEKEY123',
    'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789+abc',
    'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcd',
    'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789/+==',
    'secret=wJalrXUtnFEMI/K7MDENG/bPxRfiCYFAKEKEY123',
    'eyJmYWtl.eyJmYWtl.c2lnbmF0dXJl',
  ];
  for (const secret of fakeSecrets) {
    assert.ok(regexes.some(re => re.test(secret)), `blocked_values missed fake secret: ${secret}`);
  }
  const safeValues = [
    'a'.repeat(32),
    '0123456789abcdef'.repeat(2) + '01234567',
    '12345678-1234-4123-8123-123456789012',
    'v-fake-1',
    'claude-sonnet-4-5-20250929',
    'console-voice',
    'voice.request',
    'empty_transcript',
    'session.close',
  ];
  for (const value of safeValues) {
    assert.equal(!allowed.some(re => re.test(value)) && regexes.some(re => re.test(value)), false, `blocked_values falsely matched safe value: ${value}`);
  }
});

test('transform/sanitize_surfaces covers scope attributes, log bodies, span links, exemplars, and signal names', () => {
  const transform: TransformProcessor = base.processors['transform/sanitize_surfaces'];
  const byContext = (list: TransformGroup[]): Record<string, string[]> => Object.fromEntries(list.map(group => [group.context, group.statements]));
  const logs = byContext(transform.log_statements);
  const traces = byContext(transform.trace_statements);
  const metrics = byContext(transform.metric_statements);

  for (const group of [logs, traces, metrics]) {
    assert.ok(group.scope.includes('set(scope.attributes, nil)'));
  }
  assert.ok(logs.log.includes('set(log.body, "") where not IsString(log.body)'));
  assert.ok(!logs.log.includes('set(log.body, "")'));
  assert.ok(traces.span.includes('set(span.links, nil)'));
  assert.ok(traces.span.includes('set(span.status.message, "")'));
  assert.ok(traces.span.includes('set(span.trace_state, "")'));
  assert.ok(metrics.metric.includes('set(metric.description, "")'));
  assert.ok(metrics.metric.includes('set(metric.metadata, nil)'));
  assert.ok(metrics.datapoint.includes('set(datapoint.exemplars, nil) where metric.type != METRIC_DATA_TYPE_SUMMARY'));

  const nameStatements = [
    logs.log.find(s => s.includes('log.event_name')),
    traces.span.find(s => s.includes('span.name')),
    traces.spanevent.find(s => s.includes('spanevent.name')),
    metrics.metric.find(s => s.includes('metric.name')),
  ];
  for (const stmt of nameStatements) {
    assert.ok(stmt, 'missing signal-name normalization statement');
    const [allowRe, secretRe, shaRe] = extractIsMatchPatterns(stmt).map(compileRe2);
    const shouldRedact = (value: string) => !allowRe.test(value) || (secretRe.test(value) && !shaRe.test(value));
    for (const bad of [
      'xoxb-1234567890-FAKESECRET',
      'sk-fakeSecret12345678',
      'AKIA1234567890123456', // trufflehog:ignore
      'wJalrXUtnFEMI/K7MDENG/bPxRfiCYFAKEKEY123',
      'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcd',
      'GET /users/123?token=abc',
      'prompt text\nline2',
    ]) {
      assert.equal(shouldRedact(bad), true, `surface rule missed sensitive name: ${bad}`);
    }
    for (const good of ['voice.request', 'empty_transcript', 'claude_code.interaction', 'claude_code.token.usage', 'a' + 'f'.repeat(39)]) {
      assert.equal(shouldRedact(good), false, `surface rule rejected safe name: ${good}`);
    }
  }

  const scopeStmt = traces.scope.find(s => s.includes('scope.name'));
  const [scopeAllowRe, scopeSecretRe, scopeShaRe] = extractIsMatchPatterns(scopeStmt!).map(compileRe2);
  const shouldRedactScope = (value: string) => !scopeAllowRe.test(value) || (scopeSecretRe.test(value) && !scopeShaRe.test(value));
  for (const good of ['console.voice', 'com.anthropic.claude_code', '@opentelemetry/instrumentation-http']) {
    assert.equal(shouldRedactScope(good), false, `scope rule rejected safe scope name: ${good}`);
  }
  for (const bad of ['xoxb-1234567890-FAKESECRET', 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYFAKEKEY123', 'free text prompt']) {
    assert.equal(shouldRedactScope(bad), true, `scope rule missed sensitive scope name: ${bad}`);
  }

  const sevStmt = logs.log.find(s => s.includes('log.severity_text'));
  const [sevRe] = extractIsMatchPatterns(sevStmt!).map(compileRe2);
  for (const good of ['INFO', 'error', 'WARN2']) assert.equal(sevRe.test(good), true, good);
  for (const bad of ['Bearer fake-token', 'INFO extra text']) assert.equal(sevRe.test(bad), false, bad);
});

test('all string log bodies survive with secret redaction before an 8 KiB UTF-8-safe cap', () => {
  const statements = base.processors['transform/sanitize_surfaces'].log_statements.find(g => g.context === 'log' && g.statements.some(s => s.includes('log.body')))!.statements;
  const blank = 'set(log.body, "") where not IsString(log.body)';
  const cap = `set(log.body, Substring(log.body, 0, ${TRANSCRIPT_BODY_MAX_BYTES}, true)) where Len(log.body) > ${TRANSCRIPT_BODY_MAX_BYTES}`;
  const bodyStatements = statements.filter(s => s.includes('log.body'));
  assert.equal(bodyStatements[0], blank);
  assert.equal(bodyStatements.at(-1), cap);
  const replacements = bodyStatements.slice(1, -1).map(s => {
    const match = s.match(/^replace_pattern\(log\.body, "((?:\\.|[^"\\])*)", "( ?\[redacted\] ?)"\)$/);
    assert.ok(match, 'body redaction must use replace_pattern with a fixed replacement');
    return { source: unescapeOttlString(match[1]), replacement: match[2] };
  });
  assert.deepEqual(replacements, [7, 0, 1, 2, 3, 4, 5, 6, 6].map(i => ({ source: SECRET_TOKEN_PATTERNS[i], replacement: i === 6 ? ' [redacted] ' : '[redacted]' })));
  const compiled = replacements.map(({ source, replacement }) => {
    const regex = compileRe2(source);
    assert.ok(regex instanceof RegExp);
    return { regex: new RegExp(regex.source, `${regex.flags}g`), replacement };
  });
  const scrub = (text: string) => compiled.reduce((current, { regex, replacement }) => current.replace(regex, replacement), text);
  const jwtWith40CharPayload = `eyJmYWtl.${'X'.repeat(40)}.c2lnbmF0dXJl`;
  assert.equal(scrub(`before ${jwtWith40CharPayload} after`), 'before [redacted] after');
  const tokenA = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcd';
  const tokenB = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789/+==';
  const scrubbedAdjacent = scrub(`${tokenA} ${tokenB} ${tokenA}`);
  assert.ok(!scrubbedAdjacent.includes(tokenA) && !scrubbedAdjacent.includes(tokenB));
  assert.equal(scrubbedAdjacent.match(/\[redacted\]/g)!.length, 3);
});

test('scoped profiles preserve the shared core without allowing bare generic or content keys', () => {
  for (const key of ['type', 'source', 'outcome', 'decision', 'trigger', 'tool_name', 'prompt', 'tool_input', 'user.email', 'host.name', 'workspace.host_paths']) {
    assert.ok(!COLLECTOR_ALLOWED_KEYS.includes(key), key);
  }
  const transform: TransformProcessor = base.processors['transform/sanitize_surfaces'];
  for (const [signal, context] of [['log', 'log'], ['trace', 'span'], ['trace', 'spanevent'], ['metric', 'datapoint']] as const) {
    const group = transform[`${signal}_statements`].find(group => group.context === context && group.conditions);
    assert.deepEqual(group!.conditions, ['resource.attributes["service.name"] == "claude-code"', 'scope.name == "com.anthropic.claude_code"']);
    const attrs = `${context}.attributes`;
    for (const [raw, safe] of Object.entries({ source:'claude.decision_source', decision:'claude.decision', trigger:'claude.compact_trigger',
      effort:'claude.effort', speed:'claude.speed', stop_reason:'claude.stop_reason', success:'claude.success', attempt:'claude.attempt',
      start_type:'claude.start_type', status_code:'http.status_code', ...(signal === 'metric' ? { type:'claude.metric_type' } : {}) })) {
      assert.ok(group!.statements.includes(`set(${attrs}["${safe}"], ${attrs}["${raw}"]) where ${attrs}["${raw}"] != nil`));
      assert.ok(group!.statements.includes(`delete_key(${attrs}, "${raw}")`));
    }
    assert.ok(group!.statements.includes(`delete_key(${attrs}, "tool_name")`));
    for (const statement of group!.statements) extractIsMatchPatterns(statement).forEach(compileRe2);
  }
  for (const context of ['resource', 'datapoint']) {
    const groups = transform.metric_statements.filter(group => group.context === context);
    for (const key of METRIC_IDENTIFIER_KEYS) assert.ok(groups.some(group => group.statements.includes(`delete_key(${context}.attributes, "${key}")`)));
  }
});

test('OpenObserve dashboards and alerts use only allowlisted flattened columns, zero SELECT *, and zero UNION ALL in alerts.json', () => {
  const dashboards = [
    'voice-debug-console.json',
    'voice-latency-spend.json',
    'orchestrator-queue-health.json',
    'executor-runs-outcomes.json',
  ];
  for (const file of dashboards) {
    const def = JSON.parse(readFileSync(path.join(dir, 'definitions', file), 'utf8'));
    assert.equal(def.version, 5, `${file} must be OpenObserve v5`);
    assert.ok(Array.isArray(def.tabs) && def.tabs.length > 0, `${file} must have tabs`);
    for (const tab of def.tabs) {
      for (const panel of tab.panels) {
        for (const q of panel.queries) {
          assert.equal(/\bSELECT\s+\*/i.test(q.query), false, `${file} ${panel.id} uses forbidden SELECT *`);
          for (const col of extractSqlColumns(q.query)) {
            assert.ok(ALLOWED_SQL_COLUMNS.has(col), `${file} ${panel.id} references un-allowlisted column "${col}"`);
          }
        }
      }
    }
  }
  const debugDash = JSON.parse(readFileSync(path.join(dir, 'definitions', 'voice-debug-console.json'), 'utf8'));
  assert.equal(debugDash.tabs[0].panels.length, 6);

  const alerts: Alert[] = JSON.parse(readFileSync(path.join(dir, 'definitions', 'alerts.json'), 'utf8'));
  assert.equal(alerts.length, 12);
  const enabledNames = ['voice_session_unconfirmed_or_long', 'voice_routing_target_changed', 'voice_routing_target_wrong', 'voice_announcer_target_wrong', 'voice_announcer_poll_unavailable', 'voice_announcer_notice_dropped', 'voice_telemetry_export_gap', 'voice_escalation_latency_high'];
  assert.deepEqual(alerts.filter(alert => alert.enabled).map(alert => alert.name).sort(), [...enabledNames].sort());
  for (const alert of alerts) {
    assert.equal(alert.enabled, enabledNames.includes(alert.name));
    assert.deepEqual(alert.destinations, []);
    assert.equal(/\bUNION\b/i.test(alert.query_condition.sql), false, `${alert.name} must not use UNION`);
    assert.equal(/\bSELECT\s+\*/i.test(alert.query_condition.sql), false, `${alert.name} must not use SELECT *`);
    for (const col of extractSqlColumns(alert.query_condition.sql)) {
      assert.ok(ALLOWED_SQL_COLUMNS.has(col), `${alert.name} references un-allowlisted column "${col}"`);
    }
  }
  const planned = JSON.parse(readFileSync(path.join(dir, 'definitions', 'alerts.planned.json'), 'utf8'));
  assert.ok(Array.isArray(planned) && planned.length >= 2);
});

test('every alert has exactly one explicit routing policy and only urgent classes are spoken', () => {
  const alerts: Alert[] = JSON.parse(readFileSync(path.join(dir, 'definitions', 'alerts.json'), 'utf8'));
  assert.deepEqual(ALERT_ROUTING_POLICY.map(policy => policy.name).sort(), alerts.map(alert => alert.name).sort());
  for (const policy of ALERT_ROUTING_POLICY) {
    assert.equal(policy.route, policy.class === 'routine' ? 'orch' : 'spoken');
    assert.ok(policy.reason.trim());
  }
});
