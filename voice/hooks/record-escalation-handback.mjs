import { pathToFileURL } from 'node:url';
import { voiceEnv, voiceStateDir } from '../src/config.mjs';
import { recordEscalationHandback } from '../src/secretary-escalations.mjs';
import { isTopLevelHook, readHookInput } from './hook-client.mjs';

// Install on orch PostToolUse/SendMessage. Reads only the leading ID, never stores message text.
export function recordHandback({ input, env = process.env, now = Date.now }) {
  try {
    env = voiceEnv(env);
    if (!isTopLevelHook(input) || input.hook_event_name !== 'PostToolUse' || input.tool_name !== 'SendMessage'
        || !['secretary', '@secretary'].includes(input.tool_input?.to)) return false;
    const message = input.tool_input?.message;
    const id = typeof message === 'string' ? message.match(/^\[voice-escalation-result:(v-[A-Za-z0-9_-]+)\](?:\s|$)/)?.[1] : null;
    if (!id) return false;
    return recordEscalationHandback(voiceStateDir(env), id, now(), Number(env.VOICE_ESCALATION_UPDATE_TTL_MS || 14_400_000));
  } catch { return false; }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { recordHandback({ input: await readHookInput() }); } catch {}
  process.exitCode = 0;
}
