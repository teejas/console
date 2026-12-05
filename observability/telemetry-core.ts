// Best-effort, local OTLP/HTTP JSON via the lean OpenTelemetry JS SDK.
// Lazy-loaded only when a valid loopback endpoint is configured; fail-open if absent.
import { containsSecret, redactSecrets, SECRET_TOKEN_PATTERNS } from '../voice/src/secret-redaction.ts';
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { createRequire } from 'node:module';

import { VOICE_SAFE_ATTRIBUTE_KEYS, ORCH_SAFE_ATTRIBUTE_KEYS, COMMON_SAFE_ATTRIBUTE_KEYS, METRIC_IDENTIFIER_KEYS } from './safe-attributes.ts';

export type SafeAttributeValue = string | number | boolean;
export type SafeAttributes = Record<string, SafeAttributeValue>;

export interface TraceContext {
  traceId: string;
  spanId: string;
  traceFlags: number;
}

export interface TelemetryDrop {
  error_class: string;
  count: number;
  total: number;
}

export interface TelemetrySpan {
  readonly traceId: string;
  readonly spanId: string;
  readonly traceFlags: number;
  readonly traceparent: string;
  end: (extra?: Record<string, unknown>, timing?: { endTimeMs?: number }) => boolean;
}

export interface TelemetrySpanOptions {
  parent?: string;
  attributes?: Record<string, unknown>;
  startTimeMs?: number;
}

export interface TelemetryLogContext {
  traceparent?: string;
  body?: unknown;
}

export interface TelemetryTimeoutOptions {
  timeoutMs?: number;
}

export interface TelemetryClient {
  readonly enabled: boolean;
  startSpan: (name: string, options?: TelemetrySpanOptions) => TelemetrySpan;
  counter: (name: string, value?: number, attrs?: Record<string, unknown>) => boolean;
  log: (name: string, attrs?: Record<string, unknown> | null, context?: TelemetryLogContext) => boolean;
  flush: (options?: TelemetryTimeoutOptions) => Promise<unknown>;
  close: (options?: TelemetryTimeoutOptions) => Promise<unknown>;
}

interface OtelExportResult {
  code?: number;
}

interface OtelExporter {
  export: (items: unknown, resultCallback: (result: OtelExportResult) => void) => void;
  forceFlush: () => Promise<void>;
  shutdown: () => Promise<void>;
  selectAggregation?: (instrumentType: unknown) => unknown;
  selectAggregationTemporality?: (instrumentType: unknown) => unknown;
}

interface OtelSdkSpan {
  spanContext: () => TraceContext;
  setAttributes: (attributes: SafeAttributes) => void;
  end: (endTime?: Date) => void;
}

interface OtelCounter {
  add: (value: number, attributes?: SafeAttributes) => void;
}

interface OtelObservableResult {
  observe: (value: number, attributes?: SafeAttributes) => void;
}

interface OtelResourceMetrics {
  scopeMetrics?: Array<{
    metrics?: Array<{
      dataPoints?: unknown[];
    }>;
  }>;
}

interface OtelSdk {
  api: {
    ROOT_CONTEXT: unknown;
    SpanKind: { INTERNAL: number };
    createNoopMeter: () => object;
    trace: {
      setSpanContext: (context: unknown, spanContext: TraceContext & { isRemote: boolean }) => unknown;
    };
  };
  resources: {
    resourceFromAttributes: (attributes: SafeAttributes) => unknown;
  };
  sdkTrace: {
    TracerProvider: new (config: { resource: unknown; spanProcessors: unknown[] }) => {
      getTracer: (name: string, version?: string) => {
        startSpan: (name: string, options: { kind: number; attributes: SafeAttributes; startTime?: Date }, context: unknown) => OtelSdkSpan;
      };
      forceFlush: () => Promise<void>;
      shutdown: () => Promise<void>;
    };
    BatchSpanProcessor: new (config: Record<string, unknown>) => unknown;
  };
  sdkLogs: {
    LoggerProvider: new (config: { resource: unknown; processors: unknown[] }) => {
      getLogger: (name: string, version?: string) => {
        emit: (record: { body: string; attributes: SafeAttributes; context: unknown }) => void;
      };
      forceFlush: () => Promise<void>;
      shutdown: () => Promise<void>;
    };
    BatchLogRecordProcessor: new (config: Record<string, unknown>) => unknown;
  };
  sdkMetrics: {
    MeterProvider: new (config: { resource: unknown; readers: unknown[] }) => {
      getMeter: (name: string, version?: string) => {
        createCounter: (name: string) => OtelCounter;
        createObservableCounter: (name: string) => {
          addCallback: (callback: (observableResult: OtelObservableResult) => void) => void;
        };
      };
      forceFlush: () => Promise<void>;
      shutdown: () => Promise<void>;
    };
    PeriodicExportingMetricReader: new (config: Record<string, unknown>) => unknown;
  };
  traceExporter: {
    OTLPTraceExporter: new (config: Record<string, unknown>) => OtelExporter;
  };
  logExporter: {
    OTLPLogExporter: new (config: Record<string, unknown>) => OtelExporter;
  };
  metricExporter: {
    OTLPMetricExporter: new (config: Record<string, unknown>) => OtelExporter;
    AggregationTemporalityPreference: { LOWMEMORY: unknown };
  };
}

export interface TelemetryOptions {
  env?: NodeJS.ProcessEnv;
  serviceName?: string;
  scopeName?: string;
  allowedKeys?: readonly string[];
  resource?: Record<string, unknown>;
  spanScheduleDelayMs?: number;
  logScheduleDelayMs?: number;
  metricExportIntervalMs?: number;
  exportTimeoutMs?: number;
  maxQueueSize?: number;
  maxExportBatchSize?: number;
  onDrop?: ((drop: TelemetryDrop) => void) | null;
  dropLogIntervalMs?: number;
  now?: () => number;
  loadSdk?: () => OtelSdk;
}

const voiceWrapperToken = Symbol('voice-wrapper');
const producerAllowed = new Set([...VOICE_SAFE_ATTRIBUTE_KEYS, ...ORCH_SAFE_ATTRIBUTE_KEYS]);
const attributionEnums: Record<string, ReadonlySet<string>> = {
  'voice.turn.role': new Set(['user', 'assistant']),
  floor_blocked_reason: new Set(['pending_delegation', 'user_audio', 'user_transcript', 'assistant_audio', 'assistant_transcript', 'idle']),
  input_mode: new Set(['ptt', 'hands_free']),
  'console.role': new Set(['orchestrator', 'planning', 'implementation', 'pr-review', 'pr-watch', 'research', 'subagent', 'secretary', 'manager', 'other']),
  'task.role': new Set(['planning', 'implementation', 'pr-review', 'pr-watch', 'research', 'subagent']),
  'worker.harness': new Set(['claude', 'codex', 'opencode', 'subagent', 'shell']),
  'orch.state': new Set(['working', 'blocked', 'idle', 'done', 'error', 'unknown']),
  'orch.dialog_kind': new Set(['permission', 'question', 'auth', 'trust_prompt', 'confirm_prompt', 'unknown']),
  'orch.compact_trigger': new Set(['manual', 'auto']),
  'orch.classifier_rule': new Set(['destructive_action', 'undermining_oversight', 'data_exfiltration', 'infra_mutation', 'no_verdict', 'classifier_unavailable', 'other']),
  'orch.alert_kind': new Set(['unacked_report', 'worker_blocked', 'orch_blocked_with_pending_work', 'hc_send_refused', 'stalled_run_no_output', 'watcher_stale']),
  'task.outcome': new Set(['shipped', 'merged', 'dropped', 'cancelled', 'done', 'error', 'unknown']),
  'task.ack_source': new Set(['hc_send_delivered', 'orch_turn_advanced', 'hook_read', 'explicit_or_followup', 'terminal_closed']),
  'voice.mode': new Set(['responses', 'client']),
  'voice.alert_target_kind': new Set(['primary', 'worker']),
  'voice.alert_decision': new Set(['sent', 'deduped', 'excluded', 'dropped', 'cleared', 'poll_ok', 'poll_error']),
  'voice.reply_kind': new Set(['answer', 'receipt', 'update', 'notice']),
  'client.source': new Set(['desktop_main', 'desktop_renderer', 'browser']),
  'typed.outcome': new Set(['accepted', 'duplicate', 'tailnet_disabled', 'fetch_metadata_rejected', 'unsupported_media_type', 'invalid_input', 'rate_limited', 'wrong_target', 'wrong_mode', 'shutting_down']),
};
const attributionNumbers = new Set(['outbox_depth', 'ms_since_draining', 'orch_handback_ms', 'orch_work_ms', 'secretary_return_ms', 'worker.turn_index', 'worker.review_round', 'task.work_ms', 'task.blocked_ms', 'task.handoff_wait_ms', 'escalation_dispatch_ms', 'escalation_e2e_ms']);
const attributionBooleans = new Set(['voice.telemetry_enabled', 'voice.tailnet_tls_enabled', 'voice.session_active']);
const attributionIntegers = new Map<string, { min: number; max: number }>([
  ['voice.max_session_ms', { min: 0, max: Number.MAX_SAFE_INTEGER }],
  ['reply.attempt', { min: 1, max: 10 }],
]);
const identifier = /^[a-zA-Z0-9_.:/+-]{1,128}(?![\s\S])/;
const signalName = /^[a-zA-Z][a-zA-Z0-9_.-]{0,63}(?![\s\S])/;
export const TRANSCRIPT_BODY_MAX_BYTES = 8192;
// A whole JWT must be removed before the base64-secret rule can match a component.
const transcriptJwtPattern = new RegExp(SECRET_TOKEN_PATTERNS[7], 'g');
function transcriptBody(text: string): string {
  const redacted = redactSecrets(text.replace(transcriptJwtPattern, '[redacted]'));
  const bytes = Buffer.from(redacted, 'utf8');
  if (bytes.length <= TRANSCRIPT_BODY_MAX_BYTES) return redacted;
  let end = TRANSCRIPT_BODY_MAX_BYTES;
  while ((bytes[end] & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString('utf8');
}
const EXPORT_RESULT_SUCCESS = 0;
const MAX_COUNTERS = 256;
const SCOPE_VERSION = '1';
const DROP_CLASSES = new Set([
  'span_queue_full', 'log_queue_full',
  'span_export_failed', 'log_export_failed', 'metric_export_failed',
]);

const opaquePatterns = new Map<string, RegExp>([['task.id', /^tsk_[a-f0-9]{8}$/], ['parent_task.id', /^tsk_[a-f0-9]{8}$/],
  ['branch.hash', /^br_[a-f0-9]{12}$/], ['worker.session_id', /^[A-Za-z0-9_.:-]{1,128}$/], ['tool_use_id', /^[A-Za-z0-9_-]{1,128}$/],
  ['voice.delivery_target', /^[a-zA-Z0-9_.:-]{1,64}$/], ['voice.announcer_target', /^[a-zA-Z0-9_.:-]{1,64}$/],
  ['typed.request_id', /^t-[a-f0-9-]{8,64}$/]]);

function validInteger(key: string, value: unknown): boolean {
  const bounds = attributionIntegers.get(key);
  return !bounds || (typeof value === 'number' && Number.isInteger(value) && value >= bounds.min && value <= bounds.max);
}

export function safeAttributes(attributes: Record<string, unknown> = {}, allowedKeys: readonly string[] | ReadonlySet<string> = VOICE_SAFE_ATTRIBUTE_KEYS): SafeAttributes {
  const allowed = allowedKeys instanceof Set ? allowedKeys : new Set(allowedKeys);
  return Object.fromEntries(Object.entries(attributes).filter(([key, value]) => allowed.has(key)
    && (!Object.hasOwn(attributionEnums, key) || (typeof value === 'string' && attributionEnums[key].has(value)))
    && (!attributionNumbers.has(key) || typeof value === 'number')
    && (!attributionBooleans.has(key) || typeof value === 'boolean')
    && validInteger(key, value)
    && (!opaquePatterns.has(key) || (typeof value === 'string' && opaquePatterns.get(key)!.test(value))) && (
    typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value) && value >= 0)
    || (typeof value === 'string' && identifier.test(value) && !containsSecret(value))
  ))) as SafeAttributes;
}

// Version 00 only; reject zero IDs, whitespace, uppercase and future extensions.
export function parseTraceparent(value: unknown): TraceContext | null {
  if (typeof value !== 'string' || value.length !== 55) return null;
  const match = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/.exec(value);
  if (!match || /^0+$/.test(match[1]) || /^0+$/.test(match[2])) return null;
  return { traceId: match[1], spanId: match[2], traceFlags: Number.parseInt(match[3], 16) };
}

export function formatTraceparent({ traceId, spanId, traceFlags = 1 }: { traceId: string; spanId: string; traceFlags?: number }): string {
  if (!Number.isInteger(traceFlags) || traceFlags < 0 || traceFlags > 255) throw new TypeError('Invalid trace flags');
  const value = `00-${traceId}-${spanId}-${traceFlags.toString(16).padStart(2, '0')}`;
  if (!parseTraceparent(value)) throw new TypeError('Invalid trace context');
  return value;
}

function parseLoopbackEndpoint(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const url = new URL(raw);
    if (['http:', 'https:'].includes(url.protocol)
      && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)
      && !url.username && !url.password && !url.search && !url.hash) {
      return `${url.origin}${url.pathname.replace(/\/$/, '')}`;
    }
  } catch { /* Unset or invalid configuration is a silent no-op. */ }
  return null;
}

function loadOtelSdk(): OtelSdk {
  const require = createRequire(new URL('../voice/package.json', import.meta.url));
  return {
    api: require('@opentelemetry/api'),
    resources: require('@opentelemetry/resources'),
    sdkTrace: require('@opentelemetry/sdk-trace'),
    sdkLogs: require('@opentelemetry/sdk-logs'),
    sdkMetrics: require('@opentelemetry/sdk-metrics'),
    traceExporter: require('@opentelemetry/exporter-trace-otlp-http'),
    logExporter: require('@opentelemetry/exporter-logs-otlp-http'),
    metricExporter: require('@opentelemetry/exporter-metrics-otlp-http'),
  };
}

function countMetricPoints(resourceMetrics: unknown): number {
  const metrics = resourceMetrics as OtelResourceMetrics | null | undefined;
  let count = 0;
  for (const scope of metrics?.scopeMetrics ?? []) {
    for (const metric of scope?.metrics ?? []) {
      count += Array.isArray(metric?.dataPoints) ? metric.dataPoints.length : 1;
    }
  }
  return Math.max(1, count);
}

function raceTimeout(promise: Promise<unknown>, timeoutMs: number): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const settled = Promise.resolve(promise).catch(() => {});
  return Promise.race([
    settled,
    new Promise<void>(resolve => { timer = setTimeout(resolve, timeoutMs); }),
  ]).finally(() => { clearTimeout(timer); });
}

function buildTelemetry({
  env = process.env,
  serviceName = 'console-telemetry',
  scopeName = serviceName,
  allowedKeys = COMMON_SAFE_ATTRIBUTE_KEYS,
  resource = {},
  spanScheduleDelayMs = 1000,
  logScheduleDelayMs = 1000,
  metricExportIntervalMs = 10_000,
  exportTimeoutMs = 10_000,
  maxQueueSize = 2048,
  maxExportBatchSize = 512,
  onDrop = null,
  dropLogIntervalMs = 60_000,
  now = Date.now,
  loadSdk = loadOtelSdk,
}: TelemetryOptions = {}, wrapperToken?: symbol): TelemetryClient {
  if (!signalName.test(serviceName) || containsSecret(serviceName) || !signalName.test(scopeName) || containsSecret(scopeName)
      || !Array.isArray(allowedKeys) || allowedKeys.some(key => !producerAllowed.has(key))) throw new TypeError('Invalid telemetry profile');
  // Only the clamped voice entrypoint can supply this module-private capability.
  const voiceTranscriptProfile = wrapperToken === voiceWrapperToken && allowedKeys === VOICE_SAFE_ATTRIBUTE_KEYS && serviceName === 'console-voice';
  const profile = Object.freeze([...allowedKeys]);
  const metricProfile = profile.filter(key => !METRIC_IDENTIFIER_KEYS.includes(key));
  const profileSet = new Set(profile), metricSet = new Set(metricProfile);
  const safe = (attrs: Record<string, unknown>): SafeAttributes => safeAttributes(attrs, profileSet);
  const safeMetric = (attrs: Record<string, unknown>): SafeAttributes => safeAttributes(attrs, metricSet);
  const baseUrl = parseLoopbackEndpoint(env.OTEL_EXPORTER_OTLP_ENDPOINT);
  const dropTotals = new Map<string, number>();
  const lastDropLogAt = new Map<string, number>();
  let closed = false;
  let closePromise: Promise<unknown> | null = null;

  function notifyDrop(errorClass: string, count: number, total: number): void {
    if (typeof onDrop !== 'function') return;
    const ts = now();
    const last = lastDropLogAt.get(errorClass);
    if (last !== undefined && ts - last < dropLogIntervalMs) return;
    lastDropLogAt.set(errorClass, ts);
    try { onDrop({ error_class: errorClass, count, total }); } catch {}
  }

  function recordDrop(errorClass: string, count: number): void {
    if (!DROP_CLASSES.has(errorClass) || !Number.isFinite(count) || count <= 0) return;
    const total = (dropTotals.get(errorClass) ?? 0) + count;
    dropTotals.set(errorClass, total);
    notifyDrop(errorClass, count, total);
  }

  function noopSpan(name: string, { parent }: { parent?: string } = {}): TelemetrySpan {
    if (!signalName.test(name) || containsSecret(name)) throw new TypeError('Use a static span name');
    const parentContext = parseTraceparent(parent);
    const context: TraceContext = {
      traceId: parentContext?.traceId ?? randomBytes(16).toString('hex'),
      spanId: randomBytes(8).toString('hex'),
      traceFlags: parentContext?.traceFlags ?? 1,
    };
    return Object.freeze({
      ...context,
      traceparent: formatTraceparent(context),
      end() { return false; },
    });
  }

  let sdk: OtelSdk | null = null;
  if (baseUrl) {
    try {
      sdk = loadSdk();
    } catch {
      notifyDrop('sdk_unavailable', 1, 1);
    }
  }

  if (!baseUrl || !sdk) {
    return Object.freeze({
      enabled: false,
      startSpan(name: string, options: TelemetrySpanOptions = {}) { return noopSpan(name, options); },
      counter() { return false; },
      log() { return false; },
      flush() { return Promise.resolve(); },
      close() { closed = true; return Promise.resolve(); },
    });
  }

  const {
    api: { ROOT_CONTEXT, SpanKind, createNoopMeter, trace },
    resources: { resourceFromAttributes },
    sdkTrace: { TracerProvider, BatchSpanProcessor },
    sdkLogs: { LoggerProvider, BatchLogRecordProcessor },
    sdkMetrics: { MeterProvider, PeriodicExportingMetricReader },
    traceExporter: { OTLPTraceExporter },
    logExporter: { OTLPLogExporter },
    metricExporter: { OTLPMetricExporter, AggregationTemporalityPreference },
  } = sdk;

  const agents = new Set<http.Agent>();
  const httpAgentOptions = async (protocol: string): Promise<http.Agent> => {
    const Base = protocol === 'https:' ? https.Agent : http.Agent;
    const agent = new Base({ keepAlive: true, maxSockets: 1 });
    const createConnection = agent.createConnection.bind(agent);
    agent.createConnection = ((...args: Parameters<typeof createConnection>) => {
      const socket = createConnection(...args);
      (socket as { unref?: () => void } | null)?.unref?.();
      return socket;
    }) as typeof agent.createConnection;
    agents.add(agent);
    return agent;
  };

  function wrapExporter(inner: OtelExporter, errorClass: string, countItems: (items: unknown) => number): OtelExporter {
    return {
      export(items, resultCallback) {
        inner.export(items, result => {
          if (result?.code !== EXPORT_RESULT_SUCCESS) {
            recordDrop(errorClass, Math.max(1, countItems(items)));
          }
          resultCallback(result);
        });
      },
      forceFlush: () => inner.forceFlush(),
      shutdown: () => inner.shutdown(),
      ...(typeof inner.selectAggregation === 'function'
        ? { selectAggregation: (t: unknown) => inner.selectAggregation!(t) }
        : {}),
      ...(typeof inner.selectAggregationTemporality === 'function'
        ? { selectAggregationTemporality: (t: unknown) => inner.selectAggregationTemporality!(t) }
        : {}),
    };
  }

  function queueFullMeterProvider(errorClass: string) {
    return {
      getMeter() {
        return Object.assign(Object.create(createNoopMeter()), {
          createCounter() {
            return {
              add(count: number, attrs?: Record<string, unknown>) {
                if (attrs?.['error.type'] === 'queue_full' && Number.isFinite(count) && count > 0) {
                  recordDrop(errorClass, count);
                }
              },
            };
          },
        });
      },
    };
  }

  const batchSize = Math.min(maxExportBatchSize, maxQueueSize);
  const sdkResource = resourceFromAttributes(safe({ ...resource, 'service.name': serviceName }));

  const spanProcessor = new BatchSpanProcessor({
    exporter: wrapExporter(
      new OTLPTraceExporter({ url: `${baseUrl}/v1/traces`, timeoutMillis: exportTimeoutMs, httpAgentOptions }),
      'span_export_failed',
      items => (Array.isArray(items) ? items.length : 1),
    ),
    maxQueueSize,
    maxExportBatchSize: batchSize,
    scheduledDelayMillis: spanScheduleDelayMs,
    exportTimeoutMillis: exportTimeoutMs,
    selfObsMeterProvider: queueFullMeterProvider('span_queue_full'),
  });
  const tracerProvider = new TracerProvider({ resource: sdkResource, spanProcessors: [spanProcessor] });
  const tracer = tracerProvider.getTracer(scopeName, SCOPE_VERSION);

  const logProcessor = new BatchLogRecordProcessor({
    exporter: wrapExporter(
      new OTLPLogExporter({ url: `${baseUrl}/v1/logs`, timeoutMillis: exportTimeoutMs, httpAgentOptions }),
      'log_export_failed',
      items => (Array.isArray(items) ? items.length : 1),
    ),
    maxQueueSize,
    maxExportBatchSize: batchSize,
    scheduledDelayMillis: logScheduleDelayMs,
    exportTimeoutMillis: exportTimeoutMs,
    selfObsMeterProvider: queueFullMeterProvider('log_queue_full'),
  });
  const loggerProvider = new LoggerProvider({ resource: sdkResource, processors: [logProcessor] });
  const logger = loggerProvider.getLogger(scopeName, SCOPE_VERSION);

  const metricTimeoutMs = Math.min(exportTimeoutMs, metricExportIntervalMs);
  const metricReader = new PeriodicExportingMetricReader({
    exporter: wrapExporter(
      new OTLPMetricExporter({
        url: `${baseUrl}/v1/metrics`,
        timeoutMillis: metricTimeoutMs,
        temporalityPreference: AggregationTemporalityPreference.LOWMEMORY,
        httpAgentOptions,
      }),
      'metric_export_failed',
      countMetricPoints,
    ),
    exportIntervalMillis: metricExportIntervalMs,
    exportTimeoutMillis: metricTimeoutMs,
    cardinalityLimits: { default: 2000 },
  });
  const meterProvider = new MeterProvider({ resource: resourceFromAttributes(safeMetric({ ...resource, 'service.name': serviceName })), readers: [metricReader] });
  const meter = meterProvider.getMeter(scopeName, SCOPE_VERSION);
  const droppedCounter = meter.createObservableCounter('telemetry.dropped');
  droppedCounter.addCallback(observableResult => {
    for (const [error_class, total] of dropTotals) {
      if (total > 0) observableResult.observe(total, { error_class });
    }
  });
  const counters = new Map<string, OtelCounter>();

  return Object.freeze({
    enabled: true,
    startSpan(name: string, { parent, attributes: initial = {}, startTimeMs }: TelemetrySpanOptions = {}): TelemetrySpan {
      if (!signalName.test(name) || containsSecret(name)) throw new TypeError('Use a static span name');
      const parentContext = parseTraceparent(parent);
      if (closed || (parentContext && !(parentContext.traceFlags & 1))) {
        return noopSpan(name, { parent });
      }
      const parentCtx = parentContext
        ? trace.setSpanContext(ROOT_CONTEXT, { ...parentContext, isRemote: true })
        : ROOT_CONTEXT;
      const sdkSpan = tracer.startSpan(
        name,
        { kind: SpanKind.INTERNAL, attributes: safe(initial), ...(typeof startTimeMs === 'number' && Number.isFinite(startTimeMs) && startTimeMs >= 0 ? { startTime: new Date(startTimeMs) } : {}) },
        parentCtx,
      );
      const { traceId, spanId, traceFlags } = sdkSpan.spanContext();
      let ended = false;
      return Object.freeze({
        traceId,
        spanId,
        traceFlags,
        traceparent: formatTraceparent({ traceId, spanId, traceFlags }),
        end(extra: Record<string, unknown> = {}, { endTimeMs }: { endTimeMs?: number } = {}) {
          if (ended || closed) return false;
          ended = true;
          const safeExtra = safe(extra);
          if (Object.keys(safeExtra).length) sdkSpan.setAttributes(safeExtra);
          sdkSpan.end(typeof endTimeMs === 'number' && Number.isFinite(endTimeMs) && endTimeMs >= 0 ? new Date(endTimeMs) : undefined);
          return true;
        },
      });
    },
    counter(name: string, value = 1, attrs: Record<string, unknown> = {}): boolean {
      if (!signalName.test(name) || containsSecret(name) || !Number.isFinite(value) || value < 0) return false;
      if (closed) return false;
      let instrument = counters.get(name);
      if (!instrument) {
        if (counters.size >= MAX_COUNTERS) return false;
        instrument = meter.createCounter(name);
        counters.set(name, instrument);
      }
      instrument.add(value, safeMetric(attrs));
      return true;
    },
    log(name: string, attrs: Record<string, unknown> | null = {}, context: TelemetryLogContext = {}): boolean {
      if (!signalName.test(name) || containsSecret(name)) return false;
      if (closed) return false;
      const parsed = parseTraceparent(context?.traceparent);
      const logCtx = parsed
        ? trace.setSpanContext(ROOT_CONTEXT, { ...parsed, isRemote: true })
        : ROOT_CONTEXT;
      const attributes = safe({ ...(attrs ?? {}), 'event.name': name });
      const transcript = voiceTranscriptProfile && name === 'voice.transcript';
      if (transcript && (typeof context?.body !== 'string' || !context.body.trim()
          || typeof attrs?.['voice.session_id'] !== 'string' || !attributes['voice.session_id']
          || !attributes['voice.turn.role'])) return false;
      logger.emit({
        body: transcript ? transcriptBody(context.body as string) : (typeof context?.body === 'string' ? context.body : ''),
        attributes,
        context: logCtx,
      });
      return true;
    },
    flush({ timeoutMs = 2000 }: TelemetryTimeoutOptions = {}): Promise<unknown> {
      if (closed) return Promise.resolve();
      return raceTimeout(
        Promise.allSettled([
          tracerProvider.forceFlush(),
          loggerProvider.forceFlush(),
          meterProvider.forceFlush(),
        ]),
        timeoutMs,
      );
    },
    close({ timeoutMs = 2000 }: TelemetryTimeoutOptions = {}): Promise<unknown> {
      closed = true;
      if (!closePromise) {
        closePromise = raceTimeout(
          Promise.allSettled([
            tracerProvider.shutdown(),
            loggerProvider.shutdown(),
            meterProvider.shutdown(),
          ]),
          timeoutMs,
        ).finally(() => {
          for (const agent of agents) agent.destroy();
          agents.clear();
        });
      }
      return closePromise;
    },
  });
}


export function createTelemetry(options: TelemetryOptions = {}): TelemetryClient {
  return buildTelemetry(options);
}

// Internal bridge used only by voice/src/telemetry.ts. Importing the deliberate
// voice API remains the producer boundary; generic options cannot forge its token.
export function createVoiceTelemetryForWrapper(options: TelemetryOptions = {}): TelemetryClient {
  return buildTelemetry({ ...options, serviceName: 'console-voice', scopeName: 'console.voice', allowedKeys: VOICE_SAFE_ATTRIBUTE_KEYS }, voiceWrapperToken);
}
