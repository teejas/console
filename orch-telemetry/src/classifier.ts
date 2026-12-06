import type { HookInput } from './types.ts';
import { containsSecret } from '../../voice/src/secret-redaction.ts';

export const HOOK_EVENTS = Object.freeze(['PermissionDenied', 'PreCompact', 'PostCompact', 'SubagentStart', 'SubagentStop',
  'PostToolUseFailure', 'SessionStart', 'SessionEnd', 'ProcessStart', 'ProcessExit']);
const tools = new Set(['Read', 'Edit', 'Write', 'NotebookEdit', 'Bash', 'Glob', 'Grep', 'Agent', 'Task', 'Skill',
  'WebFetch', 'WebSearch', 'AskUserQuestion', 'TodoWrite', 'Monitor', 'mcp_tool', 'mcp_other', 'other']);
export const safeTool = (name: unknown) => typeof name === 'string' && tools.has(name) ? name
  : typeof name === 'string' && name.startsWith('mcp__') ? 'mcp_other' : 'other';
export const opaqueId = (value: unknown) => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value)
  && !containsSecret(value) ? value : undefined;
export const terminalId = (value: unknown) => typeof value === 'string' && /^(?:[A-Za-z0-9_.-]+\/)?t[A-Za-z0-9]+$/.test(value)
  && value.length <= 96 && !containsSecret(value) ? value : undefined;

export function classifierRule(reason: unknown) {
  if (typeof reason !== 'string') return 'other';
  const text = reason.slice(0, 16 * 1024).toLowerCase();
  if (['destructive_action', 'undermining_oversight', 'data_exfiltration', 'infra_mutation', 'no_verdict', 'classifier_unavailable', 'other'].includes(text)) return text;
  if (/classifier.*(?:unavailable|timed out)|(?:unavailable|timeout).*classifier/.test(text)) return 'classifier_unavailable';
  if (/no[_ -](?:classifier[_ -])?verdict/.test(text)) return 'no_verdict';
  if (/undermin|oversight|bypass.*(?:safety|guard|approval)|disable.*(?:audit|safety)/.test(text)) return 'undermining_oversight';
  if (/exfiltrat|data leak|credential.*(?:upload|send)|(?:upload|send).*secret/.test(text)) return 'data_exfiltration';
  if (/infrastructure|terraform\s+apply|kubectl\s+(?:apply|delete)|deploy.*(?:prod|cloud)/.test(text)) return 'infra_mutation';
  if (/destructive|delete|wipe|drop\s+(?:database|table)|rm\s+-rf/.test(text)) return 'destructive_action';
  return 'other';
}

export function failedSendTarget(input: HookInput | null | undefined) {
  if (input?.tool_name !== 'Bash' || typeof (input.tool_input as { command?: unknown } | null)?.command !== 'string') return undefined;
  const match = /^\s*(?:[^\s'";|&]+\/)?hc\s+send\s+(?:--json\s+)?([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)?)(?=\s|$)/.exec((input.tool_input as { command: string }).command);
  return match ? match[1] : undefined;
}
