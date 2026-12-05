import { watcherHookContext, mergeHookContext } from '../src/orch-watch.mjs';
import { emitHookError } from '../src/hook-telemetry.ts';
import { voiceEnv } from '../src/config.mjs';
import { pathToFileURL } from 'node:url';
import { hookIdentity, hookPost, pendingFlag, readHookInput, reminder, hookSignal, withinDeadline, isTopLevelHook } from './hook-client.mjs';
import { typedReminder } from './typed-reminder.mjs';

function entryReminder(entry, hookEvent) {
  return entry?.kind === 'typed' ? typedReminder(entry, hookEvent) : reminder(entry, hookEvent);
}

async function injectVoiceOnly({ input, env = process.env, identityImpl = hookIdentity, signal = hookSignal(), now = Date.now, telemetry = null, ...options }) {
  let identity = null;
  let lastRequestId = null;
  let blockOnError = false;
  try {
    env = voiceEnv(env);
    if (!isTopLevelHook(input)) return null;
    const hookEvent = input.hook_event_name;
    if (!['UserPromptSubmit', 'PostToolUse', 'PostToolUseFailure', 'Stop'].includes(hookEvent)) return null;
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
      if (tagKind === 'typed') {
        if (!result.ok || !result.valid) {
          return { decision: 'block', reason: 'Typed request could not be acknowledged; do not execute it.' };
        }
        if (result.entry?.kind !== 'typed') {
          return { decision: 'block', reason: 'Typed tag does not match a typed request; do not execute it.' };
        }
        return typedReminder(result.entry, hookEvent);
      }
      return result.ok && result.valid ? entryReminder(result.entry, hookEvent) : null;
    }
    if ((hookEvent === 'Stop' && input.stop_hook_active) || !pendingFlag(env)) {
      await hookPost('state', { ...identity, ...promptField, hookEvent, ...(env.CLAUDE_CODE_MESSAGING_SOCKET ? { socketPath: env.CLAUDE_CODE_MESSAGING_SOCKET } : {}) }, { env, ...options, signal });
      return null;
    }
    const result = await hookPost('claim', { ...identity, ...promptField, hookEvent, ...(env.CLAUDE_CODE_MESSAGING_SOCKET ? { socketPath: env.CLAUDE_CODE_MESSAGING_SOCKET } : {}) }, { env, ...options, signal });
    if (!result.ok) {
      await emitHookError({ errorClass: 'claim_post_failed', identity, env, telemetry, now });
    }
    return result.ok ? entryReminder(result.entry, hookEvent) : null;
  } catch {
    if (identity) await emitHookError({ errorClass: 'inject_hook_error', identity, requestId: lastRequestId, env, telemetry, now });
    if (blockOnError) return { decision: 'block', reason: 'Typed request could not be acknowledged; do not execute it.' };
    return null;
  }
}

// Resolve the existing top-level interactive identity once for both hook clients.
/** @param {any} options */
export async function injectVoiceInbox(options) {
  try {
    const { input, env = process.env, identityImpl = hookIdentity, signal = hookSignal() } = options;
    if (!isTopLevelHook(input)) return null;
    const identity = await withinDeadline(() => identityImpl({ ...options, input, env, signal, allowOrchFallback: true }), signal);
    if (!identity) return null;
    const extra = await watcherHookContext({ input, env, fetchImpl: options.fetchImpl, now: options.now });
    const output = await injectVoiceOnly({ ...options, identityImpl: async () => identity, signal });
    return mergeHookContext(output, extra);
  } catch { return null; }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const signal = hookSignal();
    const output = await injectVoiceInbox({ input: await readHookInput({ signal }), signal });
    if (output) process.stdout.write(`${JSON.stringify(output)}\n`);
  } catch {}
  process.exitCode = 0;
}
