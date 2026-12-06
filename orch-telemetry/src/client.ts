export interface WatcherPostOptions { env?: NodeJS.ProcessEnv; fetchImpl?: typeof fetch; timeoutMs?: number; signal?: AbortSignal }
import path from 'node:path';
import { loadHookToken } from '../../voice/src/config.mjs';
import { stateDirectory } from './task-store.ts';

export async function watcherPost(endpoint: string, body: unknown, { env = process.env, fetchImpl = fetch, timeoutMs = 500, signal = AbortSignal.timeout(timeoutMs) }: WatcherPostOptions = {}) {
  const port = Number(env.ORCH_WATCH_PORT || 4792);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('invalid_port');
  const token = loadHookToken(path.join(stateDirectory(env), 'hook-token'));
  const response = await fetchImpl(`http://127.0.0.1:${port}/internal/${endpoint}`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal, redirect: 'error',
  });
  if (!response.ok) throw new Error('watcher_request_failed');
  return response.json();
}
