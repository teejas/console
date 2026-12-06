#!/usr/bin/env node
import path from 'node:path';
import type { HookInput } from './types.ts';
import { pathToFileURL } from 'node:url';
import { readHookInput } from '../../voice/hooks/hook-client.mjs';
import { watcherPost } from './client.ts';
import { makeHookRecord } from './hook-record.ts';

export async function emitHook(input: HookInput | null | undefined, { env = process.env, post = watcherPost, signal = AbortSignal.timeout(500) }: { env?: NodeJS.ProcessEnv; post?: typeof watcherPost; signal?: AbortSignal } = {}) {
  try {
    const record = makeHookRecord(input, env);
    if (!record) return false;
    await post('orch-hook', record, { env, timeoutMs: 500, signal }); return true;
  } catch { return false; }
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const signal = AbortSignal.timeout(500);
    await emitHook(await readHookInput({ signal }), { signal });
  } catch {}
  process.exitCode = 0;
}
