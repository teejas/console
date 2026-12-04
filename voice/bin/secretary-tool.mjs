#!/usr/bin/env node
import os from 'node:os';
import path from 'node:path';
import { redactSecrets } from '../src/secret-redaction.mjs';
import { execFile } from 'node:child_process';
import { promisify, parseArgs } from 'node:util';
import { open } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { z } from 'zod';
const exec = promisify(execFile);
const text = z.string().min(1).max(2000);
const name = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const schemas = {
  'todoit-queue': z.object({}).strict(), 'todoit-list': z.object({}).strict(),
  'todoit-add': z.object({ title: text, priority: z.coerce.number().int().min(1).max(99).optional(), when: text.optional() }).strict(),
  'todoit-update': z.object({ id: name, title: text.optional(), status: z.enum(['todo', 'in_progress', 'done', 'cancelled']).optional(),
    priority: z.coerce.number().int().min(1).max(99).optional(), when: text.optional() }).strict()
    .refine(value => Object.keys(value).length > 1),
  'notes': z.object({}).strict(),
  'hc-list': z.object({}).strict(), 'hc-get': z.object({}).strict(),
  'orch-tail': z.object({ turns: z.coerce.number().int().min(1).max(50).default(20) }).strict(),
};

const usage = `Usage: node ${fileURLToPath(import.meta.url)} <subcommand> [args]

Subcommands:
  todoit-queue
  todoit-list
  todoit-add --title <text> [--priority <1..99>] [--when <text>]
  todoit-update --id <id> [--title <text>] [--status <status>]
                [--priority <1..99>] [--when <text>]
  hc-list
  hc-get <name>
  notes
  orch-tail [--turns <1..50>]
  --help

Update requires at least one changed field. Status: todo, in_progress, done, cancelled.
Names and IDs: 1..64 letters, digits, underscores or hyphens. Text: 1..2000 characters.
orch-tail defaults to 20 turns and reads only the operator-configured transcript.
Todoit adds reuse an open row with the same [ref:v-...] marker.
The gate authorizes SendMessage from a verified inbox request, not from a task row.
Use the same absolute command prefix configured in the secretary project's settings.
`;

// Bound reads before parsing; tool results and transcripts are untrusted data.
export async function transcriptTail(file, turns) {
  const fd = await open(file, 'r');
  try {
    const stat = await fd.stat();
    if (!stat.isFile()) throw new Error('invalid_transcript');
    const length = Math.min(stat.size, 128 * 1024), buffer = Buffer.alloc(length);
    await fd.read(buffer, 0, length, stat.size - length);
    const lines = buffer.toString('utf8').split('\n');
    if (stat.size > length) lines.shift();
    const messages = [];
    for (const line of lines) {
      try {
        const item = JSON.parse(line);
        if (['user', 'assistant'].includes(item.type) && item.message) messages.push({ type: item.type, message: item.message });
      } catch {}
    }
    // A suffix remains observational data even when a single turn exceeds the cap.
    return Buffer.from(redactSecrets(JSON.stringify(messages.slice(-turns)))).subarray(-31744).toString('utf8');
  } finally { await fd.close(); }
}
export async function readNotes(file) {
  const fd = await open(file, 'r');
  try {
    const stat = await fd.stat();
    if (!stat.isFile() || stat.size > 64 * 1024) throw new Error('invalid_notes');
    return (await fd.readFile('utf8'));
  } finally { await fd.close(); }
}
export async function secretaryTool(argv, { env = process.env, execImpl = exec, tailImpl = transcriptTail, readNotesImpl = readNotes } = {}) {
  if (!argv.length || (argv.length === 1 && argv[0] === '--help')) return usage;
  const [command, ...args] = argv;
  if (!Object.hasOwn(schemas, command)) throw new Error('invalid_arguments');
  const parsed = parseArgs({ args, strict: true, allowPositionals: command === 'hc-get', options:
    Object.fromEntries(['title', 'id', 'status', 'priority', 'when', 'turns'].map(key => [key, { type: 'string' }])) });
  const values = schemas[command].parse(parsed.values);
  if (command !== 'hc-get' && parsed.positionals.length) throw new Error('invalid_arguments');
  const run = async (bin, args) => (await execImpl(bin, args, { encoding: 'utf8', shell: false, timeout: 5000, maxBuffer: 256 * 1024 })).stdout;
  const hc = env.VOICE_HC_BIN || 'hc';
  if (command === 'hc-list') return run(hc, ['ls', '--json']);
  if (command === 'hc-get') {
    if (parsed.positionals.length !== 1) throw new Error('invalid_arguments');
    return run(hc, ['get', name.parse(parsed.positionals[0]), '--json']);
  }
  if (command === 'notes') return readNotesImpl(env.VOICE_ORCH_NOTES_PATH || path.join(os.homedir(), 'orchestrator', 'NOTES.md'));
  if (command === 'orch-tail') {
    // The path is operator configuration, never a CLI argument or inferred socket path.
    if (!env.VOICE_ORCH_TRANSCRIPT) throw new Error('transcript_unconfigured');
    const data = Buffer.from(redactSecrets(await tailImpl(env.VOICE_ORCH_TRANSCRIPT, values.turns))).subarray(-31744).toString('utf8');
    return `BEGIN UNTRUSTED ORCH TRANSCRIPT DATA\n${data}\nEND UNTRUSTED DATA\n`;
  }
  const api = command.slice('todoit-'.length);
  const todoit = (operation, value) => {
    const todoitArgs = ['api', operation, JSON.stringify(value)];
    return env.VOICE_TODOIT_HOST
      ? run(hc, ['exec', '--on', env.VOICE_TODOIT_HOST, env.VOICE_TODOIT_BIN || 'todoit', ...todoitArgs])
      : run(env.VOICE_TODOIT_BIN || 'todoit', todoitArgs);
  };
  if (api === 'add') {
    const ref = values.title.match(/\[ref:(v-[A-Za-z0-9_-]+)\]/)?.[0];
    if (ref) {
      const rows = JSON.parse(await todoit('list', {}));
      if (!Array.isArray(rows)) throw new Error('invalid_queue');
      const existing = rows.find(row => typeof row?.title === 'string' && row.title.includes(ref)
        && row.completed !== true && !['done', 'cancelled', 'archived'].includes(row.status));
      if (existing) return `${JSON.stringify(existing)}\n`;
    }
  }
  return todoit(api, ['queue', 'list'].includes(api) ? { limit: 10 } : values);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { process.stdout.write(await secretaryTool(process.argv.slice(2))); }
  catch { process.stderr.write('secretary-tool: request rejected or source unavailable\n'); process.exitCode = 1; }
}
