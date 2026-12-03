import { pathToFileURL } from 'node:url';
import { voiceEnv, voiceStateDir } from '../src/config.mjs';
import { effectiveState, readInbox, sameSession } from '../src/inbox.mjs';
import { spokenReply } from '../src/bridge.mjs';
import { hookIdentity, hookPost, pendingFlag, readHookInput, reminder, hookSignal, withinDeadline, isTopLevelHook } from './hook-client.mjs';

const failureTypes = new Set(['rate_limit', 'authentication_failed', 'oauth_org_not_allowed',
  'account_on_hold', 'billing_error', 'invalid_request', 'model_not_found', 'server_error',
  'max_output_tokens', 'cloud_credential_error', 'unknown']);

export async function stopVoiceReply({ input, env = process.env, fetchImpl = fetch, now = Date.now,
  identityImpl = hookIdentity, signal = hookSignal(), ...options }) {
  try {
    env = voiceEnv(env);
    const hookEvent = input?.hook_event_name;
    if (!isTopLevelHook(input) || !['Stop', 'StopFailure'].includes(hookEvent)) return false;
    const identity = await withinDeadline(() => identityImpl({ input, env, ...options, signal }), signal);
    if (!identity) return false;
    const failed = hookEvent === 'StopFailure';
    let id, message, update = false, answered = false;
    if (failed) {
      const entries = readInbox(voiceStateDir(env));
      const entry = [...entries.values()].find(entry => ['delivered', 'acked'].includes(effectiveState(entry, now(), {
        deliveredTtlMs: Number(env.VOICE_INBOX_DELIVERED_TTL_MS || 1_800_000),
      })) && (!entry.orchSessionId || sameSession(entry, identity)));
      if (entry) { id = entry.id; message = 'The orchestrator turn failed. Check chat for details.'; }
    } else if (typeof input.last_assistant_message === 'string') {
      const match = input.last_assistant_message.match(/^\[voice-(reply|update):([A-Za-z0-9_-]+)\][ \t]*([\s\S]*)$/);
      if (match) { [, , id, message] = match; update = match[1] === 'update'; }
    }
    if (id) {
      const result = await hookPost('stop', { id, message, spokenText: spokenReply(message), hookEvent,
        matchedBy: failed ? 'inbox' : 'tag', failed, ...(update ? { update: true } : {}), ...identity, orch_session_id: input.session_id,
        error: failed ? (failureTypes.has(input.error) ? input.error : 'unknown') : null }, { env, fetchImpl, signal });
      answered = result.ok;
    }
    if (!failed && !input.stop_hook_active && pendingFlag(env)) {
      const result = await hookPost('claim', { ...identity, hookEvent: 'Stop' }, { env, fetchImpl, signal });
      if (result.ok && result.entry) return reminder(result.entry, 'Stop');
      // A successful claim with no entry already recorded Stop idle state on the server.
      if (result.ok) return answered;
    }
    try { await hookPost('state', { ...identity, hookEvent }, { env, fetchImpl, signal }); } catch {}
    return answered;
  } catch { return false; }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const signal = hookSignal();
    const output = await stopVoiceReply({ input: await readHookInput({ signal }), signal });
    if (output && typeof output === 'object') process.stdout.write(`${JSON.stringify(output)}\n`);
  } catch {}
  process.exitCode = 0;
}
