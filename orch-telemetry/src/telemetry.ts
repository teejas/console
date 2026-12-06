import type { TelemetryClient, TelemetryOptions, TelemetryLogContext } from '../../observability/telemetry-core.ts';
import type { Task } from './types.ts';
import { createTelemetry, safeAttributes, formatTraceparent } from '../../observability/telemetry-core.ts';
import { ORCH_SAFE_ATTRIBUTE_KEYS } from '../../observability/safe-attributes.ts';

const logs = ['orch.state.transition', 'orch.dialog.open', 'orch.dialog.heartbeat', 'orch.dialog.closed',
  'task.blocked.heartbeat', 'task.report_unacked.heartbeat', 'task.finished', 'watcher.heartbeat',
  'alert.fired', 'alert.resolved', 'hc.send_refused', 'hc.spool', 'orch.permission_denied',
  'orch.compact.start', 'orch.compact.end', 'orch.subagent.start', 'orch.subagent.end',
  'orch.process.start', 'orch.process.exit', 'orch.session.start', 'orch.session.end', 'orch.tool_failure',
  'watcher.telemetry_failed', 'canvas.callback_failed', 'canvas.replay_state_invalid', 'canvas.spool_item_dropped', 'spool.flag_failed'];
export const ORCH_SIGNALS = Object.freeze([
  ...['task.work', 'task.blocked', 'task.handoff', 'orch.dialog'].map(name => Object.freeze({ type: 'span', name })),
  Object.freeze({ type: 'counter', name: 'orch.state.seconds' }), ...logs.map(name => Object.freeze({ type: 'log', name })),
]);
export function taskParent(task: Partial<Task>) {
  try { return formatTraceparent({ traceId: task.traceId!, spanId: task.rootSpanId!, traceFlags: 1 }); } catch { return undefined; }
}

export function createWatcherTelemetry({ env = process.env, sdk, ...options }: TelemetryOptions & { sdk?: TelemetryClient } = {}) {
  const telemetry = sdk ?? createTelemetry({ ...options, env, serviceName: 'console-orch-watcher', scopeName: 'console.orch', allowedKeys: ORCH_SAFE_ATTRIBUTE_KEYS });
  const safe = (attrs: Record<string, unknown>) => safeAttributes(attrs, ORCH_SAFE_ATTRIBUTE_KEYS);
  const attempt = <T>(work: () => T): T | false => { try { return work(); } catch { return false; } };
  return {
    log: (name: string, attrs: Record<string, unknown> = {}, context: TelemetryLogContext = {}) => attempt(() => telemetry.log(name, safe(attrs), context)),
    count: (name: string, value: number, attrs: Record<string, unknown> = {}) => attempt(() => telemetry.counter(name, value,
      safe(Object.fromEntries(Object.entries(attrs).filter(([key]) => ['orch.state', 'worker.harness', 'console.role'].includes(key)))))),
    span: (name: string, startMs: number, endMs: number, attrs: Record<string, unknown>, parent?: string) => attempt(() => {
      const startTimeMs = Math.max(0, startMs), endTimeMs = Math.max(startTimeMs, endMs);
      const span = telemetry.startSpan(name, { parent, startTimeMs, attributes: safe({ ...attrs, duration_ms: endTimeMs - startTimeMs }) });
      span.end({}, { endTimeMs }); return span.traceparent;
    }),
    flush: () => telemetry.flush(), close: () => telemetry.close({ timeoutMs: 2000 }),
  };
}
