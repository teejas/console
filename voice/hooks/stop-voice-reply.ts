import type { HookIdentity, HookOptions, StopOptions } from './types.d.ts';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { watcherHookContext, mergeHookContext } from '../src/orch-watch.mjs';
import { emitHookError } from '../src/hook-telemetry.ts';
import { AckedHookEntrySchema, StopHookInputSchema, hookValidationReason } from '../src/hook-schemas.ts';
import { pathToFileURL } from 'node:url';
import { voiceEnv, voiceStateDir } from '../src/config.ts';
import { effectiveState, readInbox, sameSession } from '../src/inbox.mjs';
import { spokenReply } from '../src/bridge.ts';
import { hookIdentity, hookPost, pendingFlag, readHookInput, reminder, hookSignal, withinDeadline, reportHookValidationFailure } from './hook-client.ts';
import { typedReminder } from './typed-reminder.ts';

const failureTypes = new Set<unknown>(['rate_limit', 'authentication_failed', 'oauth_org_not_allowed',
  'account_on_hold', 'billing_error', 'invalid_request', 'model_not_found', 'server_error',
  'max_output_tokens', 'cloud_credential_error', 'unknown']);

function typedLiveFlag(env: NodeJS.ProcessEnv) { return existsSync(path.join(voiceStateDir(env), 'typed-live.flag')); }

async function stopVoiceOnly({ input, env = process.env, fetchImpl = fetch, now = Date.now,
  identityImpl = hookIdentity, signal = hookSignal(), telemetry = null, log = null, stderr = null, ...options }: StopOptions) {
  let identity: HookIdentity | null = null;
  let lastRequestId: string | null = null;
  try {
    env = voiceEnv(env);
    const hookEvent = input.hook_event_name;
    identity = await withinDeadline(() => identityImpl({ input, env, ...options, signal }), signal);
    if (!identity) return false;
    const promptField = typeof input.prompt_id === 'string' && input.prompt_id ? { promptId: input.prompt_id } : {};
    const failed = hookEvent === 'StopFailure';
    let reply = null, answered = false;
    const updates = [];
    if (failed) {
      const entries = readInbox(voiceStateDir(env));
      const liveEntries = [...entries.values()].map(entry => ({
        entry,
        state: effectiveState(entry, now(), { deliveredTtlMs: Number(env.VOICE_INBOX_DELIVERED_TTL_MS || 1_800_000) }),
      }));
      const match = liveEntries.find(({ entry, state }) =>
        (entry.kind === 'typed' ? state === 'acked' : ['delivered', 'acked'].includes(state))
        && sameSession(entry, identity))
        ?? liveEntries.find(({ entry, state }) =>
          entry.kind !== 'typed' && ['delivered', 'acked'].includes(state) && !entry.orchSessionId);
      if (match) reply = { id: match.entry.id, message: 'I hit an error. Check chat for details.',
        matchedBy: 'inbox', failed: true, error: failureTypes.has(input.error) ? input.error : 'unknown' };
    } else if (typeof input.last_assistant_message === 'string') {
      const lines = input.last_assistant_message.split(/\r?\n/);
      const updatePattern = /^\[voice-update:([A-Za-z0-9_-]+)\][ \t]+(.+)$/;
      let first = 0;
      while (first < lines.length && updatePattern.test(lines[first])) first++;
      const match = lines[first]?.match(/^\[voice-reply:([A-Za-z0-9_-]+)\][ \t]*([\s\S]*)$/);
      if (match) {
        const marker = lines[first + 1]?.match(/^\[voice-escalated:([A-Za-z0-9_-]+)\][ \t]*$/);
        reply = { id: match[1], message: [match[2], ...lines.slice(first + 1)]
          .filter(line => !/^\[voice-(?:update|escalated):[^\n]*$/.test(line)).join('\n').trimEnd(),
          ...(marker?.[1] === match[1] ? { escalationIntended: true } : {}), matchedBy: 'tag', failed: false, error: null };
      }
      for (const line of lines) {
        const update = line.match(updatePattern);
        if (update && updates.length < 5) updates.push({ id: update[1], message: update[2] });
      }
      if (!reply && typedLiveFlag(env)) {
        const entries = readInbox(voiceStateDir(env));
        const entry = [...entries.values()].find(entry => entry.kind === 'typed'
          && effectiveState(entry, now(), { deliveredTtlMs: Number(env.VOICE_INBOX_DELIVERED_TTL_MS || 1_800_000) }) === 'acked'
          && sameSession(entry, identity)
          && (!entry.orchPromptId || !promptField.promptId || entry.orchPromptId === promptField.promptId));
        if (entry) {
          reply = { id: entry.id, message: input.last_assistant_message, matchedBy: 'typed-binding', failed: false, error: null };
        }
      }
    }
    if (reply || updates.length) {
      lastRequestId = reply?.id ?? updates[0]?.id ?? null;
      const replyBody = reply ? { ...reply, spokenText: reply.matchedBy === 'typed-binding' ? null : spokenReply(reply.message) } : null;
      const payload = env.VOICE_ORCH_TERMINAL !== 'secretary' && replyBody && !updates.length
        ? { ...replyBody, ...identity, ...promptField, hookEvent, orch_session_id: input.session_id }
        : { ...identity, ...promptField, hookEvent, orch_session_id: input.session_id, ...(replyBody ? { reply: replyBody } : {}), updates };
      const result = await hookPost('stop', payload, { env, fetchImpl, signal });
      answered = result.ok;
      if (!result.ok) {
        await emitHookError({ errorClass: 'stop_post_failed', identity, requestId: lastRequestId, env, telemetry, now });
      }
    }
    if (!failed && !input.stop_hook_active && pendingFlag(env)) {
      const result = await hookPost('claim', { ...identity, ...promptField, hookEvent: 'Stop' }, { env, fetchImpl, signal });
      if (result.ok && result.entry) {
        const parsedEntry = AckedHookEntrySchema.safeParse(result.entry);
        if (!parsedEntry.success) {
          await reportHookValidationFailure({
            hook: 'stop-voice-reply', reason: 'invalid_hook_entry', identity, requestId: lastRequestId, env, telemetry, now, log, stderr,
          });
          return false;
        }
        return parsedEntry.data.kind === 'typed' ? typedReminder(result.entry, 'Stop') : reminder(result.entry, 'Stop');
      }
      if (!result.ok) {
        await emitHookError({ errorClass: 'claim_post_failed', identity, env, telemetry, now });
      }
      if (result.ok && env.VOICE_ORCH_TERMINAL !== 'secretary') return answered;
    }
    try { await hookPost('state', { ...identity, ...promptField, hookEvent }, { env, fetchImpl, signal }); } catch {}
    return answered;
  } catch {
    if (identity) await emitHookError({ errorClass: 'stop_hook_error', identity, requestId: lastRequestId, env, telemetry, now });
    return false;
  }
}

export async function stopVoiceReply(options: HookOptions) {
  try {
    const { input, env = process.env, identityImpl = hookIdentity, signal = hookSignal(), log = null, stderr = null, telemetry = null, now = Date.now } = options;
    const parsedInput = StopHookInputSchema.safeParse(input);
    if (!parsedInput.success) {
      await reportHookValidationFailure({
        hook: 'stop-voice-reply',
        reason: hookValidationReason(input, parsedInput.error),
        env, telemetry, now, log, stderr,
      });
      return false;
    }
    const identity = await withinDeadline(() => identityImpl({ ...options, input, env, signal, allowOrchFallback: true }), signal);
    if (!identity) return false;
    const extra = (input as StopOptions['input']).hook_event_name === 'Stop' && !(input as StopOptions['input']).stop_hook_active
      ? await watcherHookContext({ input, env, fetchImpl: options.fetchImpl, now }) : null;
    const output = await stopVoiceOnly({ ...options, identityImpl: async () => identity, signal } as StopOptions);
    return mergeHookContext(output, extra);
  } catch { return false; }
}

if (process.argv[1] && [import.meta.url, new URL('./stop-voice-reply.mjs', import.meta.url).href].includes(pathToFileURL(path.resolve(process.argv[1])).href)) {
  try {
    const signal = hookSignal();
    const output = await stopVoiceReply({ input: await readHookInput({ signal }), signal, stderr: process.stderr });
    if (output && typeof output === 'object') process.stdout.write(`${JSON.stringify(output)}\n`);
  } catch {}
  process.exitCode = 0;
}
