import type { ToolHookInput } from './types.d.ts';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { voiceEnv, voiceStateDir } from '../src/config.ts';
import { recordEscalationHandback } from '../src/secretary-escalations.mjs';
import { isTopLevelHook, readHookInput } from './hook-client.ts';

export function recordHandback({ input: rawInput, env = process.env, now = Date.now }: { input: unknown; env?: NodeJS.ProcessEnv; now?: () => number }) {
  const input = rawInput as ToolHookInput;
  try {
    env = voiceEnv(env);
    if (!isTopLevelHook(input) || input.hook_event_name !== 'PostToolUse' || input.tool_name !== 'SendMessage'
        || !['secretary', '@secretary'].includes(input.tool_input?.to as string)) return false;
    const message = input.tool_input?.message;
    const id = typeof message === 'string' ? message.match(/^\[voice-escalation-result:(v-[A-Za-z0-9_-]+)\](?:\s|$)/)?.[1] : null;
    if (!id) return false;
    return recordEscalationHandback(voiceStateDir(env), id, now(), Number(env.VOICE_ESCALATION_UPDATE_TTL_MS || 14_400_000));
  } catch { return false; }
}

if (process.argv[1] && [import.meta.url, new URL('./record-escalation-handback.mjs', import.meta.url).href].includes(pathToFileURL(path.resolve(process.argv[1])).href)) {
  try { recordHandback({ input: await readHookInput() }); } catch {}
  process.exitCode = 0;
}
