import type { ExecFileOptions } from 'node:child_process';
import type { Readable } from 'node:stream';
import type { AckedHookEntry, InjectHookInput, StopHookInput } from '../src/hook-schemas.ts';
import type { HookTelemetryClient } from '../src/hook-telemetry.ts';
import type { TelemetryClient } from '../src/telemetry.ts';
import type { QuestionItem } from '../src/question-session.ts';
export type ExecImpl = (file: string, args: readonly string[], options: ExecFileOptions) => Promise<{
  stdout: string;
  stderr?: string;
}>;
export interface HookIdentity {
  terminalId: string;
  interactivePid: number;
  sessionId: string;
}
export interface HookContext {
  hookSpecificOutput: {
    hookEventName: string;
    additionalContext: string;
  };
}
export interface HookBlock {
  decision: string;
  reason: string;
}
export interface HookPostOptions {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: FetchImpl;
  signal?: AbortSignal;
  basePath?: string;
  timeoutMs?: number;
}
export interface HookResponse {
  ok: boolean;
  valid?: boolean;
  state?: string;
  reason?: string;
  entry?: AckedHookEntry | null;
  qid?: string;
  toolUseId?: string;
  questionsHash?: string;
  outcome?: string;
  answers?: Record<string, string> | null;
}
export interface IdentityOptions {
  input?: unknown;
  env?: NodeJS.ProcessEnv;
  execImpl?: ExecImpl;
  interactiveImpl?: (options: {
    execImpl?: ExecImpl;
    signal?: AbortSignal;
  }) => Promise<number | null>;
  signal?: AbortSignal;
  allowOrchFallback?: boolean;
}
export interface HookOptions extends IdentityOptions, HookPostOptions {
  input: unknown;
  identityImpl?: (options: IdentityOptions) => Promise<HookIdentity | null>;
  now?: () => number;
  telemetry?: HookTelemetryClient | null;
  log?: ((entry: Record<string, unknown>) => void) | null;
  stderr?: {
    write: (text: string) => unknown;
  } | null;
}
export interface InjectOptions extends Omit<HookOptions, 'input'> {
  input: InjectHookInput;
}
export interface StopOptions extends Omit<HookOptions, 'input'> {
  input: StopHookInput;
}
export interface RegisterOptions extends Omit<HookOptions, 'telemetry'> {
  telemetry?: TelemetryClient;
  sleep?: (ms: number, value: undefined, options: {
    signal: AbortSignal;
  }) => Promise<unknown>;
}
export interface ToolHookInput {
  session_id: string;
  hook_event_name?: string;
  tool_name?: string;
  tool_use_id: string;
  source?: string;
  tool_input?: {
    to?: string;
    message?: string;
    questions?: QuestionItem[];
    answers?: unknown;
    [key: string]: unknown;
  };
}
export interface GateOptions {
  input: unknown;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  telemetry?: TelemetryClient;
}
export interface GateOutput {
  hookSpecificOutput: {
    hookEventName: string;
    permissionDecision: string;
    permissionDecisionReason: string;
    updatedInput?: Record<string, unknown>;
  };
}
export interface ReadHookOptions {
  stream?: Readable;
  signal?: AbortSignal;
}
export interface SendMessageInput {
  to: string;
  message: string;
  summary?: string;
  notify_when_idle?: boolean;
  options?: {
    priority?: 'now' | 'next' | 'later';
  };
  type?: 'message';
  recipient_kind?: 'name';
  recipient?: string;
  content?: string;
}
export interface GateDependencies {
  sendInput: import('zod').ZodType<SendMessageInput>;
  voiceEnv: typeof import('../src/config.ts').voiceEnv;
  voiceStateDir: typeof import('../src/config.ts').voiceStateDir;
  readInbox: typeof import('../src/inbox.mjs').readInbox;
  effectiveState: typeof import('../src/inbox.mjs').effectiveState;
  reserveEscalation: typeof import('../src/secretary-escalations.mjs').reserveEscalation;
  finishEscalation: typeof import('../src/secretary-escalations.mjs').finishEscalation;
  closeHookTelemetry: typeof import('../src/hook-telemetry.ts').closeHookTelemetry;
  createTelemetry: typeof import('../src/telemetry.ts').createTelemetry;
  isTopLevelHook: typeof import('./hook-client.ts').isTopLevelHook;
  readHookInput: typeof import('./hook-client.ts').readHookInput;
}
export interface HookRequestInit extends RequestInit {
  headers: Record<string, string>;
  body: string;
  signal: AbortSignal;
  redirect: 'error';
}
export type FetchImpl = (url: string, init: HookRequestInit) => Promise<Response>;
