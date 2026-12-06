#!/usr/bin/env node
import type { SecretaryToolOptions, SecretaryToolValues, TodoRow } from './types.d.ts';
import type { HcError } from '../src/orchestrator-transport.ts';
import os from 'node:os';
import path from 'node:path';
import { redactSecrets } from '../src/secret-redaction.ts';
import { execFile } from 'node:child_process';
import { promisify, parseArgs } from 'node:util';
import { open } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
const exec = promisify(execFile);
const text = z.string().min(1).max(2000);
const name = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const schemas: Record<string, z.ZodType<SecretaryToolValues>> = {
  'todoit-queue': z.object({}).strict(), 'todoit-list': z.object({}).strict(),
  'todoit-add': z.object({ title: text, priority: z.coerce.number().int().min(1).max(99).optional(), when: text.optional() }).strict(),
  'todoit-update': z.object({ id: name, title: text.optional(), status: z.enum(['todo', 'done']).optional(),
    priority: z.coerce.number().int().min(1).max(99).optional(), when: text.optional() }).strict()
    .refine(value => Object.keys(value).length > 1 && (!value.status || Object.keys(value).length === 2)),
  'notes': z.object({}).strict(),
  'hc-list': z.object({}).strict(), 'hc-get': z.object({}).strict(),
  'orch-tail': z.object({ turns: z.coerce.number().int().min(1).max(50).default(20) }).strict(),
};

class ToolError extends Error {}
export function toolErrorCode(error: unknown) { return error instanceof ToolError ? error.message : 'request_failed'; }
async function sourceRead(source: string, read: () => Promise<string>) {
  try { return await read(); }
  catch (error) { throw new ToolError(`${source}_${(error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable'}`); }
}
function parseRows(raw: string): TodoRow[] {
  try { const rows = JSON.parse(raw); if (Array.isArray(rows)) return rows; } catch {}
  throw new ToolError('todoit_invalid_response');
}

const usage = `Usage: ${process.env.VOICE_SECRETARY_TOOL_PATH || '/path/to/secretary/bin/secretary-tool'} <subcommand> [args]

Subcommands:
  todoit-queue
  todoit-list
  todoit-add --ref <v-id> --summary-words <plain words...> [--priority <1..99>] [--when <text>]
  todoit-add --title <text> [--priority <1..99>] [--when <text>]
  todoit-update --id <id> [--title <text>] [--status <status>]
                [--priority <1..99>] [--when <text>]
  hc-list
  hc-get <name>
  notes
  orch-tail [--turns <1..50>]
  --help

Update requires at least one changed field. Status: todo, done (status updates must be sent separately).
Names and IDs: 1..64 letters, digits, underscores or hyphens. Text: 1..2000 characters.
orch-tail defaults to 20 turns and reads only the operator-configured transcript.
Todoit adds reuse an open row with the same [ref:v-...] marker.
The gate authorizes SendMessage from a verified inbox request, not from a task row.
Use the same absolute command prefix configured in the secretary project's settings.
`;

export async function transcriptTail(file: string, turns: number) {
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
    return Buffer.from(redactSecrets(JSON.stringify(messages.slice(-turns)))).subarray(-31744).toString('utf8');
  } finally { await fd.close(); }
}
export async function readNotes(file: string) {
  const fd = await open(file, 'r');
  try {
    const stat = await fd.stat();
    if (!stat.isFile() || stat.size > 64 * 1024) throw new Error('invalid_notes');
    return (await fd.readFile('utf8'));
  } finally { await fd.close(); }
}
export async function secretaryTool(argv: string[], { env = process.env, execImpl = exec, tailImpl = transcriptTail, readNotesImpl = readNotes, now = Date.now }: SecretaryToolOptions = {}) {
  if (!argv.length || (argv.length === 1 && argv[0] === '--help')) return usage;
  const [command, ...args] = argv;
  let parsed, values;
  try {
    if (!Object.hasOwn(schemas, command)) throw new Error();
    parsed = parseArgs({ args, strict: true, allowPositionals: ['hc-get', 'todoit-add'].includes(command), options: {
      title: { type: 'string' }, id: { type: 'string' }, status: { type: 'string' }, priority: { type: 'string' },
      when: { type: 'string' }, turns: { type: 'string' }, ref: { type: 'string' }, 'summary-words': { type: 'boolean' },
    } });
    const { ref, 'summary-words': words, ...fields } = parsed.values;
    if (ref !== undefined || words !== undefined) {
      if (command !== 'todoit-add' || !words || !/^v-[A-Za-z0-9_-]{1,128}$/.test(ref || '') || fields.title !== undefined
          || !parsed.positionals.length || parsed.positionals.length > 80
          || !parsed.positionals.every(word => /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(word))) throw new Error();
      fields.title = `voice: ${parsed.positionals.join(' ')} [ref:${ref}]`;
    } else if (command !== 'hc-get' && parsed.positionals.length) throw new Error();
    values = schemas[command].parse(fields);
    if (command === 'hc-get' && (parsed.positionals.length !== 1 || !name.safeParse(parsed.positionals[0]).success)) throw new Error();
  } catch { throw new ToolError('invalid_arguments'); }
  const run = async (bin: string, args: string[], source = 'hc') => {
    try { return (await execImpl(bin, args, { encoding: 'utf8', shell: false, timeout: 5000, maxBuffer: 256 * 1024 })).stdout; }
    catch (caught) {
      const error = caught as HcError;
      const reason = Number.isInteger(error.code) && (error.code as number) >= 0 && (error.code as number) <= 255 ? `exit_${error.code}`
        : (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'unavailable'
          : error.killed || error.code === 'ETIMEDOUT' ? 'timeout' : 'failed';
      throw new ToolError(`${source}_${reason}`);
    }
  };
  const hc = env.VOICE_HC_BIN || 'hc';
  if (command === 'hc-list') return run(hc, ['ls', '--json']);
  if (command === 'hc-get') {
    return run(hc, ['get', name.parse(parsed.positionals[0]), '--json']);
  }
  if (command === 'notes') return sourceRead('notes', () => readNotesImpl(env.VOICE_ORCH_NOTES_PATH || path.join(os.homedir(), 'orchestrator', 'NOTES.md')));
  if (command === 'orch-tail') {
    if (!env.VOICE_ORCH_TRANSCRIPT) throw new ToolError('orch_transcript_unconfigured');
    const data = Buffer.from(redactSecrets(await sourceRead('orch_transcript', () => tailImpl(env.VOICE_ORCH_TRANSCRIPT!,  values.turns!)))).subarray(-31744).toString('utf8');
    return `BEGIN UNTRUSTED ORCH TRANSCRIPT DATA\n${data}\nEND UNTRUSTED DATA\n`;
  }
  const api = command.slice('todoit-'.length);
  const todoit = (operation: string, value: unknown) => {
    const todoitArgs = ['api', operation, JSON.stringify(value)];
    return env.VOICE_TODOIT_HOST
      ? run(hc, ['exec', '--on', env.VOICE_TODOIT_HOST, env.VOICE_TODOIT_BIN || 'todoit', ...todoitArgs], 'todoit')
      : run(env.VOICE_TODOIT_BIN || 'todoit', todoitArgs, 'todoit');
  };
  if (api === 'add') {
    const ref = values.title!.match(/\[ref:(v-[A-Za-z0-9_-]+)\]/)?.[0];
    if (ref) {
      const rows = parseRows(await todoit('list', {}));
      const existing = rows.find(row => typeof row?.title === 'string' && row.title.includes(ref)
        && row.done !== true && row.completed !== true && !['done', 'cancelled', 'archived'].includes(row.status!));
      if (existing) return `${JSON.stringify(existing)}\n`;
    }
  }
  if (api === 'list') return `${JSON.stringify(parseRows(await todoit('list', {})).slice(0, 10))}\n`;
  if (api === 'queue') return todoit('queue', { limit: 10 });
  if (api === 'add') {
    const { when, ...fields } = values;
    return todoit('add', { kind: 'todo', ...fields, due: when || (new Date(now()).getHours() < 17 ? 'today' : 'tomorrow') });
  }
  if (values.status) return todoit('complete', { id: values.id, done: values.status === 'done' });
  const { when, ...fields } = values;
  return todoit('update', { ...fields, ...(when ? { due: when } : {}) });
}
if (process.argv[1] && [import.meta.url, new URL('./secretary-tool.mjs', import.meta.url).href].includes(pathToFileURL(path.resolve(process.argv[1])).href)) {
  try { process.stdout.write(await secretaryTool(process.argv.slice(2))); }
  catch (error) { process.stderr.write(`secretary-tool: ${toolErrorCode(error)}\n`); process.exitCode = 1; }
}
