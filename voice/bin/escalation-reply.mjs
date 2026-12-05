#!/usr/bin/env node
import path from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { loadHookToken, voiceEnv, voiceStateDir } from '../src/config.mjs';
import { escalationResultSchema } from '../src/escalation-result.mjs';

export async function escalationReply(args, { env = process.env, fetchImpl = fetch, loadToken = loadHookToken } = {}) {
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
    // Fixed outcomes only: no response body, result text, ID or token is echoed.
    if (response.status === 409) return { code: 3, output: 'not_accepted' };
    if (response.status === 200 && (await response.json()).accepted === true) return { code: 0, output: 'accepted' };
  } catch {}
  return { code: 1, output: 'escalation_reply_failed' };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await escalationReply(process.argv.slice(2));
  (result.code === 0 ? process.stdout : process.stderr).write(result.output + '\n'); process.exitCode = result.code;
}
