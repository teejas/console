#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { writePrivateJson } from '../../voice/src/private-state.mjs';
import { readHookInput } from '../../voice/hooks/hook-client.mjs';

export function recordHookProbe(input, file, now = Date.now()) {
  if (input?.hook_event_name !== 'PostToolUse' || input.tool_name !== 'AskUserQuestion'
      || typeof input.session_id !== 'string' || !input.session_id || Object.hasOwn(input, 'agent_id')
      || !path.isAbsolute(file || '')) return false;
  // Do not save the question, answer, tool input, transcript, or session identity.
  writePrivateJson(file, { hook_event_name: 'PostToolUse', tool_name: 'AskUserQuestion', verified: true, checkedAtMs: now });
  return true;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    recordHookProbe(await readHookInput({ signal: AbortSignal.timeout(500) }), process.env.ORCH_HOOK_PROBE_FILE);
  } catch { /* Diagnostic hook must not interfere with its scratch session. */ }
  process.exitCode = 0;
}
