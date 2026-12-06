import type { HookInput, HookRecordInput, HookRecord } from './types.ts';
import { safeAttributes, parseTraceparent } from '../../observability/telemetry-core.ts';
import { ORCH_SAFE_ATTRIBUTE_KEYS } from '../../observability/safe-attributes.ts';
import { HOOK_EVENTS, safeTool, opaqueId, terminalId, classifierRule, failedSendTarget } from './classifier.ts';

const hookAttributeKeys = new Set(['console.role', 'worker.harness', 'orch.session_id', 'worker.session_id', 'task.role', 'hc.terminal',
  'tool_name_safe', 'tool_use_id', 'orch.classifier_rule', 'orch.compact_trigger', 'error_class', 'failure.count']);
const hookEvents = new Set(HOOK_EVENTS);
const parent = (value: unknown): string | undefined => parseTraceparent(value) ? value as string : undefined;
export function makeHookRecord(input: HookInput | null | undefined, env = process.env) {
  if (!input || !hookEvents.has(input.hook_event_name as string)) return null;
  const event = input.hook_event_name as string, agent = opaqueId(input.agent_id), session = opaqueId(input.session_id);
  const attributes: Record<string, unknown> = { 'console.role': agent ? 'subagent' : 'orchestrator', 'worker.harness': agent ? 'subagent' : 'claude',
    ...(session ? { 'orch.session_id': session } : {}), ...(agent ? { 'worker.session_id': agent, 'task.role': 'subagent' } : {}),
    ...(terminalId(env.HC_TERMINAL_ID) ? { 'hc.terminal': terminalId(env.HC_TERMINAL_ID) } : {}) };
  if (event === 'PermissionDenied') Object.assign(attributes, { 'orch.classifier_rule': classifierRule(input.reason),
    tool_name_safe: safeTool(input.tool_name), tool_use_id: input.tool_use_id, error_class: 'permission_denied' });
  if (['PreCompact', 'PostCompact'].includes(event)) attributes['orch.compact_trigger'] = input.trigger === 'manual' ? 'manual' : 'auto';
  if (event === 'PostToolUseFailure') Object.assign(attributes, { tool_use_id: input.tool_use_id, tool_name_safe: safeTool(input.tool_name), error_class: 'tool_failed', 'failure.count': 1 });
  if (event === 'ProcessExit') attributes.error_class = input.exit_code === 0 ? 'exit_success' : 'exit_error';
  return sanitizeHookRecord({ kind: 'telemetry_hook', event, attributes,
    ...(failedSendTarget(input) ? { sendTarget: failedSendTarget(input) } : {}),
    ...(opaqueId(env.ORCH_PROCESS_INSTANCE_ID) ? { processId: opaqueId(env.ORCH_PROCESS_INSTANCE_ID) } : {}),
    ...(parent(env.TRACEPARENT) ? { traceparent: parent(env.TRACEPARENT) } : {}) });
}

export function sanitizeHookRecord(value: unknown): HookRecord | null {
  const input = value as HookRecordInput | null;
  if (!input || input.kind !== 'telemetry_hook' || !hookEvents.has(input.event as string)) return null;
  const projected = Object.fromEntries(Object.entries(input.attributes && typeof input.attributes === 'object' ? input.attributes : {}).filter(([key]) => hookAttributeKeys.has(key)));
  const attributes = safeAttributes(projected, ORCH_SAFE_ATTRIBUTE_KEYS);
  for (const key of ['orch.session_id', 'worker.session_id']) {
    if (attributes[key] !== undefined && !opaqueId(attributes[key])) delete attributes[key];
  }
  if (attributes['hc.terminal'] !== undefined && !terminalId(attributes['hc.terminal'])) delete attributes['hc.terminal'];
  if (attributes.tool_name_safe !== undefined) attributes.tool_name_safe = safeTool(attributes.tool_name_safe);
  if (input.event === 'PermissionDenied') attributes.error_class = 'permission_denied';
  else if (input.event === 'PostToolUseFailure') { attributes.error_class = 'tool_failed'; attributes['failure.count'] = 1; }
  else if (input.event === 'ProcessExit') attributes.error_class = attributes.error_class === 'exit_success' ? 'exit_success' : 'exit_error';
  else delete attributes.error_class;
  return { kind: 'telemetry_hook', event: input.event as string, attributes,
    ...(opaqueId(input.processId) ? { processId: opaqueId(input.processId) } : {}),
    ...(typeof input.sendTarget === 'string' && /^(?:[A-Za-z0-9_.-]+\/)?[A-Za-z0-9_-]{1,64}$/.test(input.sendTarget) ? { sendTarget: input.sendTarget } : {}),
    ...(parent(input.traceparent) ? { traceparent: input.traceparent as string } : {}) };
}
