import type { GateOptions, GateOutput, GateDependencies, ToolHookInput } from './types.d.ts';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const DEFAULT_DENY_REASON = 'Voice secretary requires an active voice escalation to its configured orchestrator.';
const DEPENDENCY_DENY_REASON = 'Voice message policy dependency failed to load.';
const FAILURE_DENY_REASON = 'Voice message policy check failed.';

class DependencyLoadError extends Error {}

const deny = (reason = DEFAULT_DENY_REASON): GateOutput => ({
  hookSpecificOutput: {
    hookEventName: 'PreToolUse',
    permissionDecision: 'deny',
    permissionDecisionReason: reason,
  },
});

let depsPromise: Promise<GateDependencies> | null = null;

async function loadDeps() {
  if (!depsPromise) {
    depsPromise = (async () => {
      const [
        { z },
        { voiceEnv, voiceStateDir },
        { readInbox, effectiveState },
        { reserveEscalation, finishEscalation },
        { closeHookTelemetry },
        { createTelemetry },
        { isTopLevelHook, readHookInput },
      ] = await Promise.all([
        import('zod'),
        import('../src/config.ts'),
        import('../src/inbox.mjs'),
        import('../src/secretary-escalations.mjs'),
        import('../src/hook-telemetry.ts'),
        import('../src/telemetry.ts'),
        import('./hook-client.ts'),
      ]);
      const sendInput = z.object({
        to: z.string(), message: z.string().min(1).max(64 * 1024), summary: z.string().optional(),
        notify_when_idle: z.boolean().optional(),
        options: z.object({ priority: z.enum(['now', 'next', 'later']).optional() }).strict().optional(),
        type: z.literal('message').optional(), recipient_kind: z.literal('name').optional(),
        recipient: z.string().optional(), content: z.string().max(64 * 1024).optional(),
      }).strict();
      return {
        sendInput,
        voiceEnv,
        voiceStateDir,
        readInbox,
        effectiveState,
        reserveEscalation,
        finishEscalation,
        closeHookTelemetry,
        createTelemetry,
        isTopLevelHook,
        readHookInput,
      };
    })().catch(error => {
      depsPromise = null;
      throw new DependencyLoadError(DEPENDENCY_DENY_REASON, { cause: error });
    });
  }
  return depsPromise;
}

function escalationInput(deps: GateDependencies, input: ToolHookInput, env: NodeJS.ProcessEnv, event: string) {
  const parsed = deps.sendInput.safeParse(input?.tool_input), target = env.VOICE_ESCALATION_TARGET || 'orch';
  if (!deps.isTopLevelHook(input) || input.hook_event_name !== event || input.tool_name !== 'SendMessage'
      || !/^[a-z][a-z0-9_-]{0,31}$/.test(target) || !parsed.success
      || ![target, `@${target}`].includes(parsed.data.to)
      || (parsed.data.recipient !== undefined && ![target, `@${target}`].includes(parsed.data.recipient))
      || typeof input.tool_use_id !== 'string' || !input.tool_use_id || input.tool_use_id.length > 256) return null;
  return parsed.data.message.match(/^\[voice-escalation:(v-[A-Za-z0-9_-]+)\](?:\s|$)/)?.[1] ?? null;
}

function escalationLogMeta(id: string | null, entry: { createdAtMs?: number; traceparent?: string } | null, ts: number) {
  if (!id) return { attrs: {}, context: undefined };
  const dispatchMs = Number.isFinite(entry?.createdAtMs) ? Math.max(0, ts - entry!.createdAtMs!) : undefined;
  return {
    attrs: {
      'voice.request_id': id,
      correlation_id: id,
      ...(dispatchMs !== undefined ? { escalation_dispatch_ms: dispatchMs, duration_ms: dispatchMs } : {}),
    },
    context: entry?.traceparent ? { traceparent: entry.traceparent } : undefined,
  };
}

export async function gateSecretarySendMessage({ input: rawInput, env = process.env, now = Date.now, telemetry }: GateOptions) {
  const input = rawInput as ToolHookInput;
  let deps;
  try { deps = await loadDeps(); }
  catch { return deny(DEPENDENCY_DENY_REASON); }
  const ownsTelemetry = !telemetry;
  let output = deny();
  let reqId: string | null = null;
  let reqEntry = null;
  const ts = now();
  try {
    env = deps.voiceEnv(env);
    telemetry ??= deps.createTelemetry({ env });
    const id = escalationInput(deps, input, env, 'PreToolUse');
    if (id) {
      reqId = id;
      const dir = deps.voiceStateDir(env), entry = deps.readInbox(dir).get(id);
      reqEntry = entry ?? null;
      const valid = entry?.targetName === 'secretary' && (deps.effectiveState(entry, ts) === 'acked'
        || (entry.state === 'answered' && Number.isFinite(entry.answeredAtMs) && ts >= entry.answeredAtMs && ts - entry.answeredAtMs < 300_000));
      if (valid && deps.reserveEscalation(dir, id, input.tool_use_id, ts, { telemetry })) {
        const { type: _type, recipient_kind: _kind, recipient: _recipient, content: _content, ...canonical } = deps.sendInput.parse(input.tool_input);
        output = { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', permissionDecisionReason: 'Validated voice escalation reservation.', updatedInput: canonical } };
      }
    }
  } catch {}
  telemetry ??= deps.createTelemetry({ env });
  const meta = escalationLogMeta(reqId, reqEntry, ts);
  telemetry.log('secretary.message_policy', { ...meta.attrs, 'error_class': output.hookSpecificOutput.permissionDecision === 'deny' ? 'denied' : 'allowed' }, meta.context);
  if (ownsTelemetry) await deps.closeHookTelemetry(telemetry);
  return output;
}

async function complete({ input: rawInput, env = process.env, now = Date.now, telemetry }: GateOptions, sent: boolean) {
  const input = rawInput as ToolHookInput;
  let deps;
  try { deps = await loadDeps(); }
  catch { return false; }
  const ownsTelemetry = !telemetry;
  try {
    env = deps.voiceEnv(env);
    telemetry ??= deps.createTelemetry({ env });
    const id = escalationInput(deps, input, env, sent ? 'PostToolUse' : 'PostToolUseFailure');
    const ts = now();
    const dir = deps.voiceStateDir(env);
    if (!id || !deps.finishEscalation(dir, id, input.tool_use_id, sent, ts, { telemetry })) return false;
    let entry = null;
    try { entry = deps.readInbox(dir).get(id) ?? null; } catch {}
    const meta = escalationLogMeta(id, entry, ts);
    telemetry.log(sent ? 'secretary.message_recorded' : 'secretary.message_cleared', meta.attrs, meta.context);
    return true;
  } catch { return false; }
  finally { if (ownsTelemetry && telemetry) await deps.closeHookTelemetry(telemetry); }
}

export async function recordSecretarySendMessage(options: GateOptions) { return complete(options, true); }
export async function clearSecretarySendMessage(options: GateOptions) { return complete(options, false); }

if (process.argv[1] && [import.meta.url, new URL('./gate-secretary-send-message.mjs', import.meta.url).href].includes(pathToFileURL(path.resolve(process.argv[1])).href)) {
  const mode = process.argv[2];
  let wroteStdout = false;
  const emitFailClosed = (reason: string, immediate = false) => {
    if (!mode && !wroteStdout) {
      wroteStdout = true;
      process.stdout.write(`${JSON.stringify(deny(reason))}\n`);
    }
    process.stderr.write(`${reason}\n`);
    process.exitCode = 2;
    if (immediate) {
      process.stdout.write('', () => process.exit(2));
      setTimeout(() => process.exit(2), 100).unref();
    }
  };
  process.on('uncaughtException', () => emitFailClosed(FAILURE_DENY_REASON, true));
  process.on('unhandledRejection', () => emitFailClosed(FAILURE_DENY_REASON, true));
  try {
    if (mode && mode !== '--record-sent' && mode !== '--clear-reserved') {
      emitFailClosed(FAILURE_DENY_REASON);
    } else {
      const deps = await loadDeps();
      const input = await deps.readHookInput();
      if (mode === '--record-sent') await recordSecretarySendMessage({ input });
      else if (mode === '--clear-reserved') await clearSecretarySendMessage({ input });
      else {
        const output = await gateSecretarySendMessage({ input });
        wroteStdout = true;
        process.stdout.write(`${JSON.stringify(output)}\n`);
        process.exitCode = output.hookSpecificOutput.permissionDecision === 'deny' ? 2 : 0;
      }
    }
  } catch (error) {
    emitFailClosed(error instanceof DependencyLoadError ? DEPENDENCY_DENY_REASON : FAILURE_DENY_REASON);
  }
}
