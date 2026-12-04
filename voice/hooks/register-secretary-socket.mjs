import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { closeHookTelemetry } from '../src/hook-telemetry.mjs';
import { createTelemetry } from '../src/telemetry.mjs';
import { voiceEnv } from '../src/config.mjs';
import { hookIdentity, hookPost, isTopLevelHook, readHookInput, withinDeadline } from './hook-client.mjs';
const exec = promisify(execFile);
/** @param {any} options */
export async function registerSecretarySocket({ input, env = process.env, identityImpl = hookIdentity,
  execImpl = exec, sleep = delay, now = Date.now, signal = AbortSignal.timeout(8500), log, telemetry, ...options }) {
  const ownsTelemetry = !telemetry;
  const logEvent = entry => {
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
    return input.source === 'compact' ? { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext:
      'Post-compaction: query fresh state via secretary-tool.mjs on demand; use inbox-check.mjs --recent 5 for recent voice turns.' } } : null;
  } catch { return null; }
  finally { if (ownsTelemetry && telemetry) await closeHookTelemetry(telemetry); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const signal = AbortSignal.timeout(8500);
    const output = await registerSecretarySocket({ input: await readHookInput({ signal }), signal });
    if (output) process.stdout.write(`${JSON.stringify(output)}\n`);
  } catch {}
}
