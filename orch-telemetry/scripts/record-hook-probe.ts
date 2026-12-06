#!/usr/bin/env node
import type { HookInput } from '../src/types.ts';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { writePrivateJson } from '../../voice/src/private-state.ts';
import { readHookInput } from '../../voice/hooks/hook-client.mjs';

export function recordHookProbe(input: HookInput | null | undefined, file: string | undefined, now = Date.now()) {
  if (input?.hook_event_name !== 'PostToolUse' || input.tool_name !== 'AskUserQuestion'
      || typeof input.session_id !== 'string' || !input.session_id || Object.hasOwn(input, 'agent_id')
      || !path.isAbsolute(file || '')) return false;
  writePrivateJson(file!, { hook_event_name: 'PostToolUse', tool_name: 'AskUserQuestion', verified: true, checkedAtMs: now });
  return true;
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    recordHookProbe(await readHookInput({ signal: AbortSignal.timeout(500) }), process.env.ORCH_HOOK_PROBE_FILE);
  } catch {}
  process.exitCode = 0;
}
