// Best-effort, local OTLP/HTTP JSON. No queue, retries, dependencies, or content.
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';

export const SAFE_ATTRIBUTE_KEYS = Object.freeze([
  'service.name', 'service.version', 'service.namespace', 'deployment.environment',
  'telemetry.sdk.name', 'telemetry.sdk.language', 'telemetry.sdk.version', 'host.arch', 'os.type',
  'correlation_id', 'orch.session_id', 'voice.request_id', 'executor.run_id',
  'executor.transport', 'executor.harness', 'executor.status', 'model', 'tool_name_safe',
  'bash_command_class', 'error_class', 'http.status_code', 'event.name',
  'input_tokens', 'output_tokens', 'cache_read_tokens', 'total_tokens',
  'input_bytes', 'output_bytes', 'duration_ms', 'usage_seconds', 'cost_usd', 'queue.depth',
  'failure.count', 'spool.oldest_age_s', 'session.close_confirmed',
]);
const allowed = new Set(SAFE_ATTRIBUTE_KEYS);
const blocked = /(?:bearer\s+|sk-[a-z0-9_-]{8,}|gh[pousr]_[a-z0-9]{8,}|github_pat_[a-z0-9_]{8,}|xox[abpr]-[a-z0-9-]{8,}|AKIA[A-Z0-9]{16}|(?:^|[^A-Za-z0-9/+])(?:[A-Za-z0-9/+]{40}|[A-Za-z0-9/+]{39}=|[A-Za-z0-9/+]{38}==)(?:$|[^A-Za-z0-9/+=])|eyJ[a-z0-9_-]+\.[a-z0-9_-]+\.[a-z0-9_-]+)/i;
const identifier = /^[a-zA-Z0-9_.:/+-]{1,128}(?![\s\S])/;
const signalName = /^[a-zA-Z][a-zA-Z0-9_.-]{0,63}(?![\s\S])/;

export function safeAttributes(attributes = {}) {
  return Object.fromEntries(Object.entries(attributes).filter(([key, value]) => allowed.has(key) && (
    typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value) && value >= 0)
    || (typeof value === 'string' && identifier.test(value) && !blocked.test(value))
  )));
}

// Version 00 only; reject zero IDs, whitespace, uppercase and future extensions.
export function parseTraceparent(value) {
  if (typeof value !== 'string' || value.length !== 55) return null;
  const match = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/.exec(value);
  if (!match || /^0+$/.test(match[1]) || /^0+$/.test(match[2])) return null;
  return { traceId: match[1], spanId: match[2], traceFlags: Number.parseInt(match[3], 16) };
}

export function formatTraceparent({ traceId, spanId, traceFlags = 1 }) {
  if (!Number.isInteger(traceFlags) || traceFlags < 0 || traceFlags > 255) throw new TypeError('Invalid trace flags');
  const value = `00-${traceId}-${spanId}-${traceFlags.toString(16).padStart(2, '0')}`;
  if (!parseTraceparent(value)) throw new TypeError('Invalid trace context');
  return value;
}

function attributes(value) {
  return Object.entries(safeAttributes(value)).map(([key, item]) => ({ key, value:
    typeof item === 'string' ? { stringValue: item } : typeof item === 'boolean' ? { boolValue: item } : { doubleValue: item },
  }));
}
const unixNano = ms => (BigInt(Math.trunc(ms)) * 1_000_000n).toString();

export function createTelemetry({ env = process.env, timeoutMs = 200, maxInFlight = 2,
  maxPayloadBytes = 32 * 1024, resource = {} } = {}) {
  let endpoint;
  try {
    const url = new URL(env.OTEL_EXPORTER_OTLP_ENDPOINT);
    if (['http:', 'https:'].includes(url.protocol) && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)
      && !url.username && !url.password && !url.search && !url.hash) endpoint = url;
  } catch { /* Unset or invalid configuration is a silent no-op. */ }
  const active = new Set();
  let closed = false;
  const resourceAttrs = attributes({ ...resource, 'service.name': 'console-voice' });
  const scope = { name: 'console.voice', version: '1' };

  function send(signal, items) {
    if (!endpoint || closed || active.size >= maxInFlight) return false;
    const plural = signal === 'traces' ? 'Spans' : signal === 'metrics' ? 'Metrics' : 'Logs';
    const payload = JSON.stringify({ [`resource${plural}`]: [{ resource: { attributes: resourceAttrs },
      [`scope${plural}`]: [{ scope, ...items }] }] });
    if (Buffer.byteLength(payload) > maxPayloadBytes) return false;
    let req;
    try {
      const url = new URL(endpoint);
      url.pathname = `${url.pathname.replace(/\/$/, '')}/v1/${signal}`;
      req = (url.protocol === 'http:' ? http : https).request(url, {
        method: 'POST', agent: false, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
      });
      active.add(req);
      // An absolute deadline also bounds slow responses that keep sending bytes.
      const deadline = setTimeout(() => req.destroy(), timeoutMs);
      deadline.unref();
      req.on('socket', socket => socket.unref());
      req.on('error', () => {});
      req.on('close', () => { clearTimeout(deadline); active.delete(req); });
      req.on('response', response => response.destroy());
      req.end(payload);
      return true;
    } catch { req?.destroy(); return false; }
  }

  return Object.freeze({
    startSpan(name, { parent, attributes: initial = {} } = {}) {
      if (!signalName.test(name) || blocked.test(name)) throw new TypeError('Use a static span name');
      const parentContext = parseTraceparent(parent);
      const context = { traceId: parentContext?.traceId ?? randomBytes(16).toString('hex'),
        spanId: randomBytes(8).toString('hex'), traceFlags: parentContext?.traceFlags ?? 1 };
      const started = Date.now();
      let ended = false;
      return Object.freeze({ ...context, traceparent: formatTraceparent(context),
        end(extra = {}) {
          if (ended) return false;
          ended = true;
          if (!(context.traceFlags & 1)) return false;
          return send('traces', { spans: [{ traceId: context.traceId, spanId: context.spanId, flags: context.traceFlags,
            ...(parentContext ? { parentSpanId: parentContext.spanId } : {}), name, kind: 1,
            startTimeUnixNano: unixNano(started), endTimeUnixNano: unixNano(Date.now()),
            attributes: attributes({ ...initial, ...extra }) }] });
        },
      });
    },
    counter(name, value = 1, attrs = {}) {
      if (!signalName.test(name) || blocked.test(name) || !Number.isFinite(value) || value < 0) return false;
      const now = unixNano(Date.now());
      return send('metrics', { metrics: [{ name, sum: { aggregationTemporality: 1, isMonotonic: true,
        dataPoints: [{ startTimeUnixNano: now, timeUnixNano: now, asDouble: value, attributes: attributes(attrs) }] } }] });
    },
    log(name, attrs = {}, context = {}) {
      if (!signalName.test(name) || blocked.test(name)) return false;
      const trace = parseTraceparent(context.traceparent);
      return send('logs', { logRecords: [{ timeUnixNano: unixNano(Date.now()), body: { stringValue: '' },
        ...(trace ? { traceId: trace.traceId, spanId: trace.spanId, flags: trace.traceFlags } : {}),
        attributes: attributes({ ...attrs, 'event.name': name }) }] });
    },
    close() { closed = true; for (const req of active) req.destroy(); },
  });
}
