#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import { readHookInput } from '../../voice/hooks/hook-client.mjs';
import { watcherPost } from './client.mjs';
import { makeHookRecord } from './hook-record.mjs';

export async function emitHook(input, { env = process.env, post = watcherPost, signal = AbortSignal.timeout(500) } = {}) {
  try {
    const record = makeHookRecord(input, env);
    if (!record) return false;
    await post('orch-hook', record, { env, timeoutMs: 500, signal }); return true;
  } catch { return false; }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const signal = AbortSignal.timeout(500);
    await emitHook(await readHookInput({ signal }), { signal });
  } catch {}
  process.exitCode = 0;
}
