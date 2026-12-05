import { z } from 'zod';

const notSubagent = (input: Record<string, unknown>): boolean => !Object.hasOwn(input, 'agent_id');

export const TopLevelHookInputSchema = z.looseObject({
  session_id: z.string().min(1),
}).refine(notSubagent, { message: 'subagent_hook' });

export type TopLevelHookInput = z.infer<typeof TopLevelHookInputSchema>;

export const INJECT_HOOK_EVENTS = ['UserPromptSubmit', 'PostToolUse', 'PostToolUseFailure', 'Stop'] as const;
export const InjectHookEventSchema = z.enum(INJECT_HOOK_EVENTS);
export type InjectHookEvent = z.infer<typeof InjectHookEventSchema>;

export const InjectHookInputSchema = z.looseObject({
  session_id: z.string().min(1),
  hook_event_name: InjectHookEventSchema,
}).refine(notSubagent, { message: 'subagent_hook' });

export type InjectHookInput = z.infer<typeof InjectHookInputSchema>;

export const STOP_HOOK_EVENTS = ['Stop', 'StopFailure'] as const;
export const StopHookEventSchema = z.enum(STOP_HOOK_EVENTS);
export type StopHookEvent = z.infer<typeof StopHookEventSchema>;

export const StopHookInputSchema = z.looseObject({
  session_id: z.string().min(1),
  hook_event_name: StopHookEventSchema,
}).refine(notSubagent, { message: 'subagent_hook' });

export type StopHookInput = z.infer<typeof StopHookInputSchema>;

export const HcTargetSchema = z.looseObject({
  address: z.string().min(1),
  state: z.string(),
  status: z.looseObject({ app: z.string() }).optional(),
});

export type HcTarget = z.infer<typeof HcTargetSchema>;

export const AckedHookEntrySchema = z.looseObject({
  id: z.string().min(1),
  state: z.literal('acked'),
  transcript: z.string(),
  kind: z.enum(['voice', 'typed']).optional(),
});

export type AckedHookEntry = z.infer<typeof AckedHookEntrySchema>;

export type HookValidationReason =
  | 'subagent_hook'
  | 'invalid_hook_event'
  | 'invalid_session_id'
  | 'invalid_hook_input';

export function hookValidationReason(input: unknown, error: z.ZodError): HookValidationReason {
  if (input && typeof input === 'object' && Object.hasOwn(input, 'agent_id')) return 'subagent_hook';
  for (const issue of error.issues) {
    if (issue.path[0] === 'hook_event_name') return 'invalid_hook_event';
    if (issue.path[0] === 'session_id') return 'invalid_session_id';
  }
  return 'invalid_hook_input';
}
