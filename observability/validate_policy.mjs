import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { test } from 'node:test';
import { SAFE_ATTRIBUTE_KEYS } from '../voice/src/telemetry.mjs';

const dir = path.dirname(fileURLToPath(import.meta.url));

function loadYaml(name) {
  const out = execFileSync(
    'ruby',
    ['-ryaml', '-rjson', '-e', 'puts JSON.generate(YAML.safe_load(File.read(ARGV[0])))', path.join(dir, name)],
    { encoding: 'utf8' },
  );
  return JSON.parse(out);
}

// Convert Go RE2 patterns (with optional (?i) / (?i:...)) into JS matchers for offline checks.
function compileRe2(pattern) {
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
      return { test: value => ci.test(value) || cs.test(value) };
    }
  }
  return new RegExp(pattern);
}

function unescapeOttlString(raw) {
  return raw.replace(/\\\\/g, '\\').replace(/\\"/g, '"');
}

function extractIsMatchPatterns(statement) {
  const patterns = [];
  for (const match of statement.matchAll(/IsMatch\([^,]+,\s*"((?:\\.|[^"\\])*)"\)/g)) {
    patterns.push(unescapeOttlString(match[1]));
  }
  return patterns;
}

const base = loadYaml('otelcol.yaml');
const tailnet = loadYaml('otelcol-tailnet.yaml');

test('collector pipelines, schema bounds, allowlist parity, and tailnet auth match policy', () => {
  assert.equal(base.receivers.otlp.protocols.http.endpoint, '127.0.0.1:4318');
  assert.equal(base.extensions.file_storage.max_size, 67108864);
  assert.equal(base.processors.redaction.allow_all_keys, false);
  assert.equal(base.processors.redaction.summary, 'silent');
  assert.deepEqual(base.processors.redaction.allowed_keys, [...SAFE_ATTRIBUTE_KEYS]);
  assert.equal(base.processors['transform/sanitize_surfaces'].error_mode, 'propagate');

  const expectedProcessors = ['memory_limiter', 'transform/sanitize_surfaces', 'redaction', 'batch'];
  for (const signal of ['logs', 'traces', 'metrics']) {
    assert.deepEqual(base.service.pipelines[signal].processors, expectedProcessors);
    assert.deepEqual(tailnet.service.pipelines[signal].processors, expectedProcessors);
    assert.deepEqual(tailnet.service.pipelines[signal].receivers, ['otlp', 'otlp/tailnet']);
    const exporter = base.exporters[`otlp_http/${signal}`];
    assert.equal(exporter.endpoint, 'http://127.0.0.1:5080/api/default');
    assert.equal(exporter.sending_queue.storage, 'file_storage');
    assert.equal(exporter.sending_queue.sizer, 'requests');
    assert.equal(exporter.sending_queue.queue_size, 256);
    assert.equal(exporter.sending_queue.block_on_overflow, false);
    assert.equal(exporter.retry_on_failure.max_elapsed_time, 0);
  }
  assert.equal(tailnet.receivers['otlp/tailnet'].protocols.http.auth.authenticator, 'bearertokenauth/tailnet');
  assert.ok(tailnet.service.extensions.includes('bearertokenauth/tailnet'));
});

test('collector blocked_values catches fake secrets including Slack and 40-char AWS-secret shapes without blocking safe IDs', () => {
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
    '12345678-1234-4123-8123-123456789012',
    'v-fake-1',
    'claude-sonnet-4-5-20250929',
    'console-voice',
    'voice.request',
    'empty_transcript',
    'session.close',
  ];
  for (const value of safeValues) {
    assert.equal(regexes.some(re => re.test(value)), false, `blocked_values falsely matched safe value: ${value}`);
  }
});

test('transform/sanitize_surfaces covers scope attributes, log bodies, span links, exemplars, and signal names', () => {
  const transform = base.processors['transform/sanitize_surfaces'];
  const byContext = list => Object.fromEntries(list.map(group => [group.context, group.statements]));
  const logs = byContext(transform.log_statements);
  const traces = byContext(transform.trace_statements);
  const metrics = byContext(transform.metric_statements);

  for (const group of [logs, traces, metrics]) {
    assert.ok(group.scope.includes('set(scope.attributes, nil)'));
  }
  assert.ok(logs.log.includes('set(log.body, "")'));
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
    const [allowRe, secretRe] = extractIsMatchPatterns(stmt).map(compileRe2);
    const shouldRedact = value => !allowRe.test(value) || secretRe.test(value);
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
    for (const good of ['voice.request', 'empty_transcript', 'claude_code.interaction', 'claude_code.token.usage']) {
      assert.equal(shouldRedact(good), false, `surface rule rejected safe name: ${good}`);
    }
  }

  const scopeStmt = traces.scope.find(s => s.includes('scope.name'));
  const [scopeAllowRe, scopeSecretRe] = extractIsMatchPatterns(scopeStmt).map(compileRe2);
  const shouldRedactScope = value => !scopeAllowRe.test(value) || scopeSecretRe.test(value);
  for (const good of ['console.voice', 'com.anthropic.claude_code', '@opentelemetry/instrumentation-http']) {
    assert.equal(shouldRedactScope(good), false, `scope rule rejected safe scope name: ${good}`);
  }
  for (const bad of ['xoxb-1234567890-FAKESECRET', 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYFAKEKEY123', 'free text prompt']) {
    assert.equal(shouldRedactScope(bad), true, `scope rule missed sensitive scope name: ${bad}`);
  }

  const sevStmt = logs.log.find(s => s.includes('log.severity_text'));
  const [sevRe] = extractIsMatchPatterns(sevStmt).map(compileRe2);
  for (const good of ['INFO', 'error', 'WARN2']) assert.equal(sevRe.test(good), true, good);
  for (const bad of ['Bearer fake-token', 'INFO extra text']) assert.equal(sevRe.test(bad), false, bad);
});
