#!/usr/bin/env node
import type { CliOptions } from './types.d.ts';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { loadHookToken, voiceEnv, voiceStateDir } from '../src/config.ts';
import { noticeSchema } from '../src/notices.ts';

export async function notify(args: string[], { env = process.env, fetchImpl = fetch, loadToken = loadHookToken }: CliOptions = {}) {
  try {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, strict: true,
      options: { key: { type: 'string' }, urgent: { type: 'boolean' } } });
    if (positionals.length !== 1) throw new Error();
    const notice = noticeSchema.parse({ key: values.key, text: positionals[0], priority: values.urgent ? 'urgent' : 'normal' });
    env = voiceEnv(env);
    const port = Number(env.PORT || 4791);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error();
    const token = loadToken(path.join(voiceStateDir(env), 'hook-token'));
    const response = await fetchImpl(`http://127.0.0.1:${port}/internal/notice`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(notice), redirect: 'error', signal: AbortSignal.timeout(3000),
    });
    if (response.status === 409) return { code: 3, output: 'no_session' };
    if (response.status === 200) return { code: 0, output: 'accepted' };
    return { code: 1, output: response.status === 429 ? 'rate_limited' : 'notice_failed' };
  } catch { return { code: 1, output: 'notice_failed' }; }
}
if (process.argv[1] && [import.meta.url, new URL('./notify.mjs', import.meta.url).href].includes(pathToFileURL(path.resolve(process.argv[1])).href)) {
  const result = await notify(process.argv.slice(2));
  (result.code === 0 ? process.stdout : process.stderr).write(result.output + '\n'); process.exitCode = result.code;
}
