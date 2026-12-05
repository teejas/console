import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { voiceEnv, voiceStateDir } from '../src/config.mjs';
import { readInbox, effectiveState } from '../src/inbox.mjs';
import { reserveEscalation, finishEscalation } from '../src/secretary-escalations.mjs';
import { closeHookTelemetry } from '../src/hook-telemetry.ts';
import { createTelemetry } from '../src/telemetry.mjs';
import { isTopLevelHook, readHookInput } from './hook-client.mjs';

/** @typedef {{ input: any, env?: NodeJS.ProcessEnv, now?: () => number, telemetry?: ReturnType<typeof createTelemetry> }} HookOptions */
const sendInput = z.object({
  to: z.string(), message: z.string().min(1).max(64 * 1024), summary: z.string().optional(),
  notify_when_idle: z.boolean().optional(),
  options: z.object({ priority: z.enum(['now', 'next', 'later']).optional() }).strict().optional(),
  // Route-check redundant legacy fields, then remove them with updatedInput.
  type: z.literal('message').optional(), recipient_kind: z.literal('name').optional(),
  recipient: z.string().optional(), content: z.string().max(64 * 1024).optional(),
}).strict();
const deny = () => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny',
  permissionDecisionReason: 'Voice secretary requires an active voice escalation to its configured orchestrator.' } });

function escalationInput(input, env, event) {
  const parsed = sendInput.safeParse(input?.tool_input), target = env.VOICE_ESCALATION_TARGET || 'orch';
  if (!isTopLevelHook(input) || input.hook_event_name !== event || input.tool_name !== 'SendMessage'
      || !/^[a-z][a-z0-9_-]{0,31}$/.test(target) || !parsed.success
      || ![target, `@${target}`].includes(parsed.data.to)
      || (parsed.data.recipient !== undefined && ![target, `@${target}`].includes(parsed.data.recipient))
      || typeof input.tool_use_id !== 'string' || !input.tool_use_id || input.tool_use_id.length > 256) return null;
  return parsed.data.message.match(/^\[voice-escalation:(v-[A-Za-z0-9_-]+)\](?:\s|$)/)?.[1] ?? null;
}
function escalationLogMeta(id, entry, ts) {
  if (!id) return { attrs: {}, context: undefined };
  const dispatchMs = Number.isFinite(entry?.createdAtMs) ? Math.max(0, ts - entry.createdAtMs) : undefined;
  return {
    attrs: {
      'voice.request_id': id,
      correlation_id: id,
      ...(dispatchMs !== undefined ? { escalation_dispatch_ms: dispatchMs, duration_ms: dispatchMs } : {}),
    },
    context: entry?.traceparent ? { traceparent: entry.traceparent } : undefined,
  };
}

/** @param {HookOptions} options */
export async function gateSecretarySendMessage({ input, env = process.env, now = Date.now, telemetry }) {
  const ownsTelemetry = !telemetry;
  let output = deny();
  let reqId = null;
  let reqEntry = null;
  const ts = now();
  try {
    env = voiceEnv(env);
    telemetry ??= createTelemetry({ env });
    const id = escalationInput(input, env, 'PreToolUse');
    if (id) {
      reqId = id;
      const dir = voiceStateDir(env), entry = readInbox(dir).get(id);
      reqEntry = entry ?? null;
      const valid = entry?.targetName === 'secretary' && (effectiveState(entry, ts) === 'acked'
        || (entry.state === 'answered' && Number.isFinite(entry.answeredAtMs) && ts >= entry.answeredAtMs && ts - entry.answeredAtMs < 300_000));
      if (valid && reserveEscalation(dir, id, input.tool_use_id, ts, { telemetry })) {
        const { type: _type, recipient_kind: _kind, recipient: _recipient, content: _content, ...canonical } = sendInput.parse(input.tool_input);
        output = { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', permissionDecisionReason: 'Validated voice escalation reservation.', updatedInput: canonical } };
      }
    }
  } catch {}
  telemetry ??= createTelemetry({ env });
  const meta = escalationLogMeta(reqId, reqEntry, ts);
  telemetry.log('secretary.message_policy', { ...meta.attrs, 'error_class': output.hookSpecificOutput.permissionDecision === 'deny' ? 'denied' : 'allowed' }, meta.context);
  if (ownsTelemetry) await closeHookTelemetry(telemetry);
  return output;
}
/** @param {HookOptions} options @param {boolean} sent */
async function complete({ input, env = process.env, now = Date.now, telemetry }, sent) {
  const ownsTelemetry = !telemetry;
  try {
    env = voiceEnv(env);
    telemetry ??= createTelemetry({ env });
    const id = escalationInput(input, env, sent ? 'PostToolUse' : 'PostToolUseFailure');
    const ts = now();
    const dir = voiceStateDir(env);
    if (!id || !finishEscalation(dir, id, input.tool_use_id, sent, ts, { telemetry })) return false;
    let entry = null;
    try { entry = readInbox(dir).get(id) ?? null; } catch {}
    const meta = escalationLogMeta(id, entry, ts);
    telemetry.log(sent ? 'secretary.message_recorded' : 'secretary.message_cleared', meta.attrs, meta.context);
    return true;
  } catch { return false; }
  finally { if (ownsTelemetry && telemetry) await closeHookTelemetry(telemetry); }
}
export async function recordSecretarySendMessage(options) { return complete(options, true); }
export async function clearSecretarySendMessage(options) { return complete(options, false); }

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const mode = process.argv[2];
  const fail = () => { process.stderr.write('Voice message policy check failed.\n'); process.exit(2); };
  process.on('uncaughtException', fail); process.on('unhandledRejection', fail);
  try {
    const input = await readHookInput();
    if (mode === '--record-sent') await recordSecretarySendMessage({ input });
    else if (mode === '--clear-reserved') await clearSecretarySendMessage({ input });
    else {
      if (mode) fail();
      const output = await gateSecretarySendMessage({ input });
      process.stdout.write(`${JSON.stringify(output)}\n`);
      process.exitCode = output.hookSpecificOutput.permissionDecision === 'deny' ? 2 : 0;
    }
  } catch { fail(); }
}
