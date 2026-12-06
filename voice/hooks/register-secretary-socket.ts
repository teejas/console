import type { RegisterOptions } from './types.d.ts';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { closeHookTelemetry } from '../src/hook-telemetry.ts';
import { createTelemetry } from '../src/telemetry.ts';
import { voiceEnv } from '../src/config.ts';
import { hookIdentity, hookPost, isTopLevelHook, readHookInput, withinDeadline } from './hook-client.ts';
const exec = promisify(execFile);
export async function registerSecretarySocket({ input, env = process.env, identityImpl = hookIdentity,
  execImpl = exec, sleep = delay, now = Date.now, signal = AbortSignal.timeout(8500), log, telemetry, ...options }: RegisterOptions) {
  const ownsTelemetry = !telemetry;
  const logEvent = (entry: { event: string }) => {
    if (log) log(entry);
    else { telemetry ??= createTelemetry({ env }); telemetry.log(entry.event); }
  };
  try {
    env = voiceEnv(env);
    if (!isTopLevelHook(input) || (env.VOICE_ORCH_TERMINAL || 'orch') !== 'secretary' || !env.CLAUDE_CODE_MESSAGING_SOCKET) return null;
    const deadline = now() + 6000;
    let identity, attempt = 0;
    while (!signal.aborted && now() < deadline) {
      try { identity = await withinDeadline(() => identityImpl({ input, env, signal, ...options }), signal); } catch {}
      if (identity) break;
      await sleep(Math.min(250 * 2 ** Math.min(attempt++, 2), Math.max(0, deadline - now())), undefined, { signal });
    }
    if (!identity) { logEvent({ event: 'secretary.socket_register_skipped' }); return null; }
    let claudeVersion;
    try {
      const result = await withinDeadline(() => execImpl('claude', ['--version'], { timeout: 300, maxBuffer: 1024, signal }), signal);
      claudeVersion = result.stdout.match(/^\d+\.\d+\.\d+/)?.[0];
    } catch {}
    await hookPost('register', { ...identity, socketPath: env.CLAUDE_CODE_MESSAGING_SOCKET,
      ...(claudeVersion ? { claudeVersion } : {}) }, { env, signal, ...options });
    return (input as { source?: string }).source === 'compact' ? { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext:
      'Post-compaction: query fresh state via secretary-tool.ts on demand; use inbox-check.ts --recent 5 for recent voice turns.' } } : null;
  } catch { return null; }
  finally { if (ownsTelemetry && telemetry) await closeHookTelemetry(telemetry); }
}
if (process.argv[1] && [import.meta.url, new URL('./register-secretary-socket.mjs', import.meta.url).href].includes(pathToFileURL(path.resolve(process.argv[1])).href)) {
  try {
    const signal = AbortSignal.timeout(8500);
    const output = await registerSecretarySocket({ input: await readHookInput({ signal }), signal });
    if (output) process.stdout.write(`${JSON.stringify(output)}\n`);
  } catch {}
}
