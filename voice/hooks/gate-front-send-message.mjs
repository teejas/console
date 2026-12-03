import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { createTelemetry } from '../src/telemetry.mjs';
import { readHookInput } from './hook-client.mjs';

const sendInput = z.object({
  to: z.string(), message: z.string().min(1).max(64 * 1024), summary: z.string().optional(),
  notify_when_idle: z.boolean().optional(),
  options: z.object({ priority: z.enum(['now', 'next', 'later']).optional() }).strict().optional(),
}).strict();
const deny = () => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny',
  permissionDecisionReason: 'Voice front may send messages only to its configured orchestrator.' } });
export async function gateFrontSendMessage({ input, env = process.env, telemetry = createTelemetry({ env }) }) {
  const finish = output => {
    telemetry.log('front.message_policy', { 'error_class': output.hookSpecificOutput.permissionDecision === 'deny' ? 'denied' : 'allowed' });
    return output;
  };
  try {
    const target = env.VOICE_ESCALATION_TARGET || 'orch';
    const parsed = sendInput.safeParse(input?.tool_input);
    if (input?.hook_event_name !== 'PreToolUse' || input?.tool_name !== 'SendMessage'
        || Object.hasOwn(input, 'agent_id') || !/^[a-z][a-z0-9_-]{0,31}$/.test(target) || !parsed.success
        || ![target, `@${target}`].includes(parsed.data.to)) return finish(deny());
    return finish({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' } });
  } catch { return finish(deny()); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const fail = () => { process.stderr.write('Voice message policy check failed.\n'); process.exit(2); };
  process.on('uncaughtException', fail); process.on('unhandledRejection', fail);
  try {
    const output = await gateFrontSendMessage({ input: await readHookInput() });
    process.stdout.write(`${JSON.stringify(output)}\n`);
    process.exitCode = output.hookSpecificOutput.permissionDecision === 'deny' ? 2 : 0;
  } catch { fail(); }
}
