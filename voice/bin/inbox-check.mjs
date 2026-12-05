#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import { voiceEnv, voiceSettingsPath, voiceStateDir } from '../src/config.mjs';
import { effectiveState, readInbox, RETENTION_MS } from '../src/inbox.mjs';
import { readSettingsFile } from '../src/settings.mjs';

// This command is diagnostic only. It never acknowledges, authenticates a voice
// instruction, reads hook-token, inspects processes, or contacts the server.
export async function checkInbox(args, { env = process.env, now = Date.now } = {}) {
  try {
    env = voiceEnv(env);
    const entries = readInbox(voiceStateDir(env));
    const ttl = { pendingTtlMs: readSettingsFile(voiceSettingsPath(env)).pendingTtlMs,
      deliveredTtlMs: Number(env.VOICE_INBOX_DELIVERED_TTL_MS || 1_800_000) };
    if (args[0] === '--recent') {
      const requested = Number(args[1] ?? 5);
      if (args.length > 2 || !Number.isInteger(requested) || requested < 1) throw new Error();
      const recent = [...entries.values()].filter(entry => entry.createdAtMs > now() - RETENTION_MS)
        .sort((a, b) => b.seq - a.seq).slice(0, Math.min(requested, 20));
      const result = [];
      for (const entry of recent) {
        const item = { id: entry.id, seq: entry.seq, kind: entry.kind === 'typed' ? 'typed' : 'voice',
          state: effectiveState(entry, now(), ttl),
          transcript: entry.transcript, replyText: entry.replyText };
        if (Buffer.byteLength(JSON.stringify([...result, item])) > 8192) break;
        result.push(item);
      }
      return { code: 0, output: JSON.stringify(result) };
    }
    if (args.length !== 1 || !/^[A-Za-z0-9_-]+$/.test(args[0])) throw new Error();
    const entry = entries.get(args[0]);
    if (!entry || entry.createdAtMs <= now() - RETENTION_MS) return { code: 1, output: 'STATUS unknown' };
    return { code: 0, output: `STATUS ${effectiveState(entry, now(), ttl)} ${entry.seq} ${entry.transcript}` };
  } catch { return { code: 1, output: 'STATUS unavailable' }; }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await checkInbox(process.argv.slice(2));
  process.stdout.write(`${result.output}\n`); process.exitCode = result.code;
}
