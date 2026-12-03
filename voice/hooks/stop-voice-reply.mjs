import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadHookToken, loadPrivateFile, voiceEnv, voiceReplyTimeoutMs, voiceStateDir } from '../src/config.mjs';

const failureTypes = new Set(['rate_limit', 'authentication_failed', 'oauth_org_not_allowed',
  'account_on_hold', 'billing_error', 'invalid_request', 'model_not_found', 'server_error',
  'max_output_tokens', 'cloud_credential_error', 'unknown']);

export async function stopVoiceReply({ input, env = process.env, fetchImpl = fetch, now = Date.now }) {
  try {
    env = voiceEnv(env);
    const hookEvent = input?.hook_event_name;
    let id, message, matchedBy;
    const failed = hookEvent === 'StopFailure';
    const stateDir = voiceStateDir(env);
    if (hookEvent === 'Stop') {
      if (typeof input.last_assistant_message !== 'string') return false;
      const match = input.last_assistant_message.match(/^\[voice-reply:([A-Za-z0-9_-]+)\]\s*([\s\S]*)$/);
      if (!match) return false;
      [, id, message] = match;
      matchedBy = 'tag';
    } else if (failed) {
      const pending = JSON.parse(loadPrivateFile(path.join(stateDir, 'pending-request.json'), {
        exactMode: 0o600, requireOwner: true,
      }));
      const age = now() - pending.sentAtMs;
      if (typeof pending.id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(pending.id)
          || !Number.isFinite(pending.sentAtMs) || age < 0 || age >= voiceReplyTimeoutMs(env)) return false;
      id = pending.id;
      message = 'The orchestrator turn failed. Check chat for details.';
      matchedBy = 'pending';
    } else return false;
    const port = Number(env.PORT || 4791);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
    const token = loadHookToken(path.join(stateDir, 'hook-token'));
    const response = await fetchImpl(`http://127.0.0.1:${port}/internal/hook/stop`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, message, hookEvent, matchedBy, failed,
        error: failed ? (failureTypes.has(input.error) ? input.error : 'unknown') : null }),
      signal: AbortSignal.timeout(5000), redirect: 'error',
    });
    await response.body?.cancel();
    return response.ok;
  } catch { return false; }
}

async function main() {
  let stdin = '';
  for await (const chunk of process.stdin) {
    stdin += chunk;
    if (Buffer.byteLength(stdin) > 1024 * 1024) return;
  }
  await stopVoiceReply({ input: JSON.parse(stdin) });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await main(); } catch {}
  process.exitCode = 0;
}
