// Best-effort, local OTLP/HTTP JSON via the lean OpenTelemetry JS SDK.
// Lazy-loaded only when a valid loopback endpoint is configured; fail-open if absent.
import { containsSecret, redactSecrets, SECRET_TOKEN_PATTERNS } from './secret-redaction.mjs';
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { createRequire } from 'node:module';

export const SAFE_ATTRIBUTE_KEYS = Object.freeze([
  'service.name', 'service.version', 'service.namespace', 'deployment.environment',
  'telemetry.sdk.name', 'telemetry.sdk.language', 'telemetry.sdk.version', 'host.arch', 'os.type',
  'correlation_id', 'orch.session_id', 'voice.request_id', 'executor.run_id',
  'voice.session_id', 'voice.turn.role',
  'executor.transport', 'executor.harness', 'executor.status', 'model', 'tool_name_safe',
  'bash_command_class', 'error_class', 'http.status_code', 'event.name',
  'input_tokens', 'output_tokens', 'cache_read_tokens', 'total_tokens',
  'input_bytes', 'output_bytes', 'duration_ms', 'usage_seconds', 'cost_usd', 'queue.depth',
  'failure.count', 'spool.oldest_age_s', 'session.close_confirmed',
  'http.route', 'http.request.method',
  'notice.key', 'notice.priority', 'notice.outcome',
  'speech_to_dispatch_ms', 'speech_to_first_audio_ms', 'speech_to_spoken_ms',
  'floor_blocked_reason', 'input_mode', 'outbox_depth', 'ms_since_draining',
  'orch_handback_ms', 'orch_work_ms', 'secretary_return_ms',
]);
const allowed = new Set(SAFE_ATTRIBUTE_KEYS);
const attributionEnums = {
  'voice.turn.role': new Set(['user', 'assistant']),
  floor_blocked_reason: new Set(['pending_delegation', 'user_audio', 'user_transcript', 'assistant_audio', 'assistant_transcript', 'idle']),
  input_mode: new Set(['ptt', 'hands_free']),
};
const attributionNumbers = new Set(['outbox_depth', 'ms_since_draining', 'orch_handback_ms', 'orch_work_ms', 'secretary_return_ms']);
const identifier = /^[a-zA-Z0-9_.:/+-]{1,128}(?![\s\S])/;
const signalName = /^[a-zA-Z][a-zA-Z0-9_.-]{0,63}(?![\s\S])/;
export const TRANSCRIPT_BODY_MAX_BYTES = 8192;
// A whole JWT must be removed before the base64-secret rule can match a component.
const transcriptJwtPattern = new RegExp(SECRET_TOKEN_PATTERNS[7], 'g');
function transcriptBody(text) {
  const redacted = redactSecrets(text.replace(transcriptJwtPattern, '[redacted]'));
  const bytes = Buffer.from(redacted, 'utf8');
  if (bytes.length <= TRANSCRIPT_BODY_MAX_BYTES) return redacted;
  let end = TRANSCRIPT_BODY_MAX_BYTES;
  while ((bytes[end] & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString('utf8');
}
const EXPORT_RESULT_SUCCESS = 0;
const MAX_COUNTERS = 256;
const SCOPE_NAME = 'console.voice';
const SCOPE_VERSION = '1';
const DROP_CLASSES = new Set([
  'span_queue_full', 'log_queue_full',
  'span_export_failed', 'log_export_failed', 'metric_export_failed',
]);

/** @param {Record<string, any>} [attributes] @returns {Record<string, string | number | boolean>} */
export function safeAttributes(attributes = {}) {
  return Object.fromEntries(Object.entries(attributes).filter(([key, value]) => allowed.has(key)
    && (!Object.hasOwn(attributionEnums, key) || attributionEnums[key].has(value))
    && (!attributionNumbers.has(key) || typeof value === 'number') && (
    typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value) && value >= 0)
    || (typeof value === 'string' && identifier.test(value) && !containsSecret(value))
  )));
}

// Version 00 only; reject zero IDs, whitespace, uppercase and future extensions.
/** @param {unknown} value */
export function parseTraceparent(value) {
  if (typeof value !== 'string' || value.length !== 55) return null;
  const match = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/.exec(value);
  if (!match || /^0+$/.test(match[1]) || /^0+$/.test(match[2])) return null;
  return { traceId: match[1], spanId: match[2], traceFlags: Number.parseInt(match[3], 16) };
}

/** @param {{ traceId: string, spanId: string, traceFlags?: number }} context */
export function formatTraceparent({ traceId, spanId, traceFlags = 1 }) {
  if (!Number.isInteger(traceFlags) || traceFlags < 0 || traceFlags > 255) throw new TypeError('Invalid trace flags');
  const value = `00-${traceId}-${spanId}-${traceFlags.toString(16).padStart(2, '0')}`;
  if (!parseTraceparent(value)) throw new TypeError('Invalid trace context');
  return value;
}

/** @param {unknown} raw */
function parseLoopbackEndpoint(raw) {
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

function loadOtelSdk() {
  const require = createRequire(import.meta.url);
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

/** @param {any} resourceMetrics */
function countMetricPoints(resourceMetrics) {
  let count = 0;
  for (const scope of resourceMetrics?.scopeMetrics ?? []) {
    for (const metric of scope?.metrics ?? []) {
      count += Array.isArray(metric?.dataPoints) ? metric.dataPoints.length : 1;
    }
  }
  return Math.max(1, count);
}

/** @param {Promise<unknown>} promise @param {number} timeoutMs */
function raceTimeout(promise, timeoutMs) {
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  const settled = Promise.resolve(promise).catch(() => {});
  return Promise.race([
    settled,
    new Promise(resolve => { timer = setTimeout(resolve, timeoutMs); }),
  ]).finally(() => { clearTimeout(timer); });
}

/**
 * @param {{
 *   env?: NodeJS.ProcessEnv,
 *   resource?: Record<string, any>,
 *   spanScheduleDelayMs?: number,
 *   logScheduleDelayMs?: number,
 *   metricExportIntervalMs?: number,
 *   exportTimeoutMs?: number,
 *   maxQueueSize?: number,
 *   maxExportBatchSize?: number,
 *   onDrop?: ((drop: { error_class: string, count: number, total: number }) => void) | null,
 *   dropLogIntervalMs?: number,
 *   now?: () => number,
 *   loadSdk?: () => any,
 * }} [options]
 */
export function createTelemetry({
  env = process.env,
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
} = {}) {
  const baseUrl = parseLoopbackEndpoint(env.OTEL_EXPORTER_OTLP_ENDPOINT);
  const dropTotals = new Map();
  const lastDropLogAt = new Map();
  let closed = false;
  /** @type {Promise<void> | null} */
  let closePromise = null;

  /** @param {string} errorClass @param {number} count @param {number} total */
  function notifyDrop(errorClass, count, total) {
    if (typeof onDrop !== 'function') return;
    const ts = now();
    const last = lastDropLogAt.get(errorClass);
    if (last !== undefined && ts - last < dropLogIntervalMs) return;
    lastDropLogAt.set(errorClass, ts);
    try { onDrop({ error_class: errorClass, count, total }); } catch {}
  }

  /** @param {string} errorClass @param {number} count */
  function recordDrop(errorClass, count) {
    if (!DROP_CLASSES.has(errorClass) || !Number.isFinite(count) || count <= 0) return;
    const total = (dropTotals.get(errorClass) ?? 0) + count;
    dropTotals.set(errorClass, total);
    notifyDrop(errorClass, count, total);
  }

  /** @param {string} name @param {{ parent?: string }} [options] */
  function noopSpan(name, { parent } = {}) {
    if (!signalName.test(name) || containsSecret(name)) throw new TypeError('Use a static span name');
    const parentContext = parseTraceparent(parent);
    const context = {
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

  let sdk = null;
  if (baseUrl) {
    try {
      sdk = loadSdk();
    } catch {
      notifyDrop('sdk_unavailable', 1, 1);
    }
  }

  if (!baseUrl || !sdk) {
    return Object.freeze({
      startSpan(name, options = {}) { return noopSpan(name, options); },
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

  const agents = new Set();
  /** @param {string} protocol */
  const httpAgentOptions = async protocol => {
    const Base = protocol === 'https:' ? https.Agent : http.Agent;
    const agent = new Base({ keepAlive: true, maxSockets: 1 });
    const createConnection = agent.createConnection.bind(agent);
    agent.createConnection = /** @type {any} */ ((/** @type {any[]} */ ...args) => {
      const socket = createConnection(.../** @type {[any, any]} */ (args));
      socket?.unref?.();
      return socket;
    });
    agents.add(agent);
    return agent;
  };

  /**
   * @param {any} inner
   * @param {string} errorClass
   * @param {(items: any) => number} countItems
   */
  function wrapExporter(inner, errorClass, countItems) {
    return {
      /** @param {any} items @param {(result: any) => void} resultCallback */
      export(items, resultCallback) {
        inner.export(items, (/** @type {any} */ result) => {
          if (result?.code !== EXPORT_RESULT_SUCCESS) {
            recordDrop(errorClass, Math.max(1, countItems(items)));
          }
          resultCallback(result);
        });
      },
      forceFlush: () => inner.forceFlush(),
      shutdown: () => inner.shutdown(),
      ...(typeof inner.selectAggregation === 'function'
        ? { selectAggregation: (/** @type {any} */ t) => inner.selectAggregation(t) }
        : {}),
      ...(typeof inner.selectAggregationTemporality === 'function'
        ? { selectAggregationTemporality: (/** @type {any} */ t) => inner.selectAggregationTemporality(t) }
        : {}),
    };
  }

  /** @param {string} errorClass */
  function queueFullMeterProvider(errorClass) {
    return {
      getMeter() {
        return Object.assign(Object.create(createNoopMeter()), {
          createCounter() {
            return {
              /** @param {number} count @param {Record<string, any>} [attrs] */
              add(count, attrs) {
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
  const sdkResource = resourceFromAttributes(safeAttributes({ ...resource, 'service.name': 'console-voice' }));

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
  const tracer = tracerProvider.getTracer(SCOPE_NAME, SCOPE_VERSION);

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
  const logger = loggerProvider.getLogger(SCOPE_NAME, SCOPE_VERSION);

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
  const meterProvider = new MeterProvider({ resource: sdkResource, readers: [metricReader] });
  const meter = meterProvider.getMeter(SCOPE_NAME, SCOPE_VERSION);
  const droppedCounter = meter.createObservableCounter('telemetry.dropped');
  droppedCounter.addCallback((/** @type {any} */ observableResult) => {
    for (const [error_class, total] of dropTotals) {
      if (total > 0) observableResult.observe(total, { error_class });
    }
  });
  const counters = new Map();

  return Object.freeze({
    /** @param {string} name @param {{ parent?: string, attributes?: Record<string, any> }} [options] */
    startSpan(name, { parent, attributes: initial = {} } = {}) {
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
        { kind: SpanKind.INTERNAL, attributes: safeAttributes(initial) },
        parentCtx,
      );
      const { traceId, spanId, traceFlags } = sdkSpan.spanContext();
      let ended = false;
      return Object.freeze({
        traceId,
        spanId,
        traceFlags,
        traceparent: formatTraceparent({ traceId, spanId, traceFlags }),
        end(extra = {}) {
          if (ended || closed) return false;
          ended = true;
          const safeExtra = safeAttributes(extra);
          if (Object.keys(safeExtra).length) sdkSpan.setAttributes(safeExtra);
          sdkSpan.end();
          return true;
        },
      });
    },
    /** @param {string} name @param {number} [value] @param {Record<string, any>} [attrs] */
    counter(name, value = 1, attrs = {}) {
      if (!signalName.test(name) || containsSecret(name) || !Number.isFinite(value) || value < 0) return false;
      if (closed) return false;
      let instrument = counters.get(name);
      if (!instrument) {
        if (counters.size >= MAX_COUNTERS) return false;
        instrument = meter.createCounter(name);
        counters.set(name, instrument);
      }
      instrument.add(value, safeAttributes(attrs));
      return true;
    },
    /** @param {string} name @param {Record<string, any>} [attrs] @param {{ traceparent?: string, body?: string }} [context] */
    log(name, attrs = {}, context = {}) {
      if (!signalName.test(name) || containsSecret(name)) return false;
      if (closed) return false;
      const parsed = parseTraceparent(context?.traceparent);
      const logCtx = parsed
        ? trace.setSpanContext(ROOT_CONTEXT, { ...parsed, isRemote: true })
        : ROOT_CONTEXT;
      const attributes = safeAttributes({ ...attrs, 'event.name': name });
      const transcript = name === 'voice.transcript';
      if (transcript && (typeof context?.body !== 'string' || !context.body.trim()
          || typeof attrs?.['voice.session_id'] !== 'string' || !attributes['voice.session_id']
          || !attributes['voice.turn.role'])) return false;
      logger.emit({
        body: transcript ? transcriptBody(context.body) : '',
        attributes,
        context: logCtx,
      });
      return true;
    },
    /** @param {{ timeoutMs?: number }} [options] */
    flush({ timeoutMs = 2000 } = {}) {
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
    /** @param {{ timeoutMs?: number }} [options] */
    close({ timeoutMs = 2000 } = {}) {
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
