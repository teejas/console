#!/usr/bin/env node
import type { CliOptions } from './types.d.ts';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { loadHookToken, voiceEnv, voiceStateDir } from '../src/config.ts';
import { escalationResultSchema } from '../src/escalation-result.ts';

export async function escalationReply(args: string[], { env = process.env, fetchImpl = fetch, loadToken = loadHookToken }: CliOptions = {}) {
  try {
    const { positionals } = parseArgs({ args, allowPositionals: true, strict: true });
    if (positionals.length !== 2) throw new Error();
    const result = escalationResultSchema.parse({ id: positionals[0], message: positionals[1] });
    env = voiceEnv(env);
    const port = Number(env.PORT || 4791);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error();
    const token = loadToken(path.join(voiceStateDir(env), 'hook-token'));
    const response = await fetchImpl(`http://127.0.0.1:${port}/internal/escalation-result`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(result), redirect: 'error', signal: AbortSignal.timeout(3000),
    });
    if (response.status === 409) return { code: 3, output: 'not_accepted' };
    if (response.status === 200 && ((await response.json()) as { accepted?: boolean }).accepted === true) return { code: 0, output: 'accepted' };
  } catch {}
  return { code: 1, output: 'escalation_reply_failed' };
}

if (process.argv[1] && [import.meta.url, new URL('./escalation-reply.mjs', import.meta.url).href].includes(pathToFileURL(path.resolve(process.argv[1])).href)) {
  const result = await escalationReply(process.argv.slice(2));
  (result.code === 0 ? process.stdout : process.stderr).write(result.output + '\n'); process.exitCode = result.code;
}
