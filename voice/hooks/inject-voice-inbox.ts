import type { AckedHookEntry } from '../src/hook-schemas.ts';
import type { HookOptions, InjectOptions } from './types.d.ts';
import path from 'node:path';
import { watcherHookContext, mergeHookContext } from '../src/orch-watch.mjs';
import { emitHookError } from '../src/hook-telemetry.ts';
import { AckedHookEntrySchema, InjectHookInputSchema, hookValidationReason } from '../src/hook-schemas.ts';
import { voiceEnv } from '../src/config.ts';
import { pathToFileURL } from 'node:url';
import { hookIdentity, hookPost, pendingFlag, readHookInput, reminder, hookSignal, withinDeadline, reportHookValidationFailure } from './hook-client.ts';
import { typedReminder } from './typed-reminder.ts';

function entryReminder(entry: AckedHookEntry, hookEvent: string) {
  return entry?.kind === 'typed' ? typedReminder(entry, hookEvent) : reminder(entry, hookEvent);
}

async function injectVoiceOnly({ input, env = process.env, identityImpl = hookIdentity, signal = hookSignal(), now = Date.now, telemetry = null, log = null, stderr = null, ...options }: InjectOptions) {
  let identity = null;
  let lastRequestId: string | null = null;
  let blockOnError = false;
  try {
    env = voiceEnv(env);
    const hookEvent = input.hook_event_name;
    identity = await withinDeadline(() => identityImpl({ input, env, ...options, signal }), signal);
    if (!identity) return null;
    const promptField = typeof input.prompt_id === 'string' && input.prompt_id ? { promptId: input.prompt_id } : {};
    if (hookEvent === 'UserPromptSubmit') {
      const prompt = typeof input.prompt === 'string'
        ? input.prompt.replace(/^\s*(?:<pasted_content\b[^>]*>\s*)?/, '') : '';
      const match = prompt.match(/^\[(voice|typed):([A-Za-z0-9_-]+)\](?:\s|$)/);
      if (!match) {
        await hookPost('state', { ...identity, ...promptField, hookEvent, ...(env.CLAUDE_CODE_MESSAGING_SOCKET ? { socketPath: env.CLAUDE_CODE_MESSAGING_SOCKET } : {}) }, { env, ...options, signal });
        return null;
      }
      const [, tagKind, requestId] = match;
      lastRequestId = requestId;
      blockOnError = tagKind === 'typed';
      const result = await hookPost('ack', { ...identity, ...promptField, hookEvent, id: requestId }, { env, ...options, signal });
      if (!result.valid && result.state === 'withdrawn' && result.reason === 'socket_unacked') {
        return { decision: 'block', reason: 'Voice request was already withdrawn; do not execute it.' };
      }
      if (!result.ok) {
        await emitHookError({ errorClass: 'ack_post_failed', identity, requestId: lastRequestId, env, telemetry, now });
      }
      if (!result.ok || !result.valid) {
        if (tagKind === 'typed') {
          return { decision: 'block', reason: 'Typed request could not be acknowledged; do not execute it.' };
        }
        return null;
      }
      const parsedEntry = AckedHookEntrySchema.safeParse(result.entry);
      if (!parsedEntry.success) {
        await reportHookValidationFailure({
          hook: 'inject-voice-inbox', reason: 'invalid_hook_entry', identity, requestId: lastRequestId, env, telemetry, now, log, stderr,
        });
        if (tagKind === 'typed') {
          return { decision: 'block', reason: 'Typed request could not be acknowledged; do not execute it.' };
        }
        return null;
      }
      if (tagKind === 'typed') {
        if (parsedEntry.data.kind !== 'typed') {
          return { decision: 'block', reason: 'Typed tag does not match a typed request; do not execute it.' };
        }
        return typedReminder(result.entry!, hookEvent);
      }
      return entryReminder(result.entry!, hookEvent);
    }
    if ((hookEvent === 'Stop' && input.stop_hook_active) || !pendingFlag(env)) {
      await hookPost('state', { ...identity, ...promptField, hookEvent, ...(env.CLAUDE_CODE_MESSAGING_SOCKET ? { socketPath: env.CLAUDE_CODE_MESSAGING_SOCKET } : {}) }, { env, ...options, signal });
      return null;
    }
    const result = await hookPost('claim', { ...identity, ...promptField, hookEvent, ...(env.CLAUDE_CODE_MESSAGING_SOCKET ? { socketPath: env.CLAUDE_CODE_MESSAGING_SOCKET } : {}) }, { env, ...options, signal });
    if (!result.ok) {
      await emitHookError({ errorClass: 'claim_post_failed', identity, env, telemetry, now });
      return null;
    }
    if (result.entry == null) return null;
    if (!AckedHookEntrySchema.safeParse(result.entry).success) {
      await reportHookValidationFailure({
        hook: 'inject-voice-inbox', reason: 'invalid_hook_entry', identity, env, telemetry, now, log, stderr,
      });
      return null;
    }
    return entryReminder(result.entry!, hookEvent);
  } catch {
    if (identity) await emitHookError({ errorClass: 'inject_hook_error', identity, requestId: lastRequestId, env, telemetry, now });
    if (blockOnError) return { decision: 'block', reason: 'Typed request could not be acknowledged; do not execute it.' };
    return null;
  }
}

export async function injectVoiceInbox(options: HookOptions) {
  try {
    const { input, env = process.env, identityImpl = hookIdentity, signal = hookSignal(), log = null, stderr = null, telemetry = null, now = Date.now } = options;
    const parsedInput = InjectHookInputSchema.safeParse(input);
    if (!parsedInput.success) {
      await reportHookValidationFailure({
        hook: 'inject-voice-inbox',
        reason: hookValidationReason(input, parsedInput.error),
        env, telemetry, now, log, stderr,
      });
      return null;
    }
    const identity = await withinDeadline(() => identityImpl({ ...options, input, env, signal, allowOrchFallback: true }), signal);
    if (!identity) return null;
    const extra = await watcherHookContext({ input, env, fetchImpl: options.fetchImpl, now });
    const output = await injectVoiceOnly({ ...options, identityImpl: async () => identity, signal } as InjectOptions);
    return mergeHookContext(output, extra);
  } catch { return null; }
}

if (process.argv[1] && [import.meta.url, new URL('./inject-voice-inbox.mjs', import.meta.url).href].includes(pathToFileURL(path.resolve(process.argv[1])).href)) {
  try {
    const signal = hookSignal();
    const output = await injectVoiceInbox({ input: await readHookInput({ signal }), signal, stderr: process.stderr });
    if (output) process.stdout.write(`${JSON.stringify(output)}\n`);
  } catch {}
  process.exitCode = 0;
}
