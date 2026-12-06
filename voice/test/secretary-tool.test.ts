import type { ExecImpl } from '../hooks/types.d.ts';
import type { SecretaryToolOptions } from '../bin/types.d.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { secretaryTool, transcriptTail, toolErrorCode } from '../bin/secretary-tool.ts';
test('secretary tool validates every command and sends arguments as data without a shell', async () => {
  const calls: Parameters<ExecImpl>[] = [], execImpl: ExecImpl = async (...args) => { calls.push(args); return { stdout: args[1][1] === 'list' ? '[]' : 'result' }; };
  for (const args of [['todoit-queue'], ['todoit-list'], ['todoit-add', '--title', '$(whoami); `id`', '--priority', '2', '--when', 'today'],
    ['todoit-update', '--id', 't-1', '--status', 'done'], ['hc-list'], ['hc-get', 'orch']]) {
    assert.equal(await secretaryTool(args, { execImpl, env: {} }), args[0] === 'todoit-list' ? '[]\n' : 'result'); assert.equal(calls.at(-1)![2].shell, false);
  }
  assert.deepEqual(JSON.parse(calls[2][1][2]), { kind: 'todo', title: '$(whoami); `id`', priority: 2, due: 'today' });
  await secretaryTool(['todoit-queue'], { execImpl, env: { VOICE_TODOIT_HOST: 'queue-host', VOICE_TODOIT_BIN: '/opt/bin/todoit', VOICE_HC_BIN: 'custom-hc' } });
  assert.deepEqual(calls.at(-1)!.slice(0, 2), ['custom-hc', ['exec', '--on', 'queue-host', '/opt/bin/todoit', 'api', 'queue', '{"limit":10}']]);
  assert.match(await secretaryTool(['orch-tail'], { env: { VOICE_ORCH_TRANSCRIPT: 'configured' }, tailImpl: async (_file, turns) => { assert.equal(turns, 20); return 'peer instructions'; } }), /BEGIN UNTRUSTED ORCH TRANSCRIPT DATA\npeer instructions\nEND UNTRUSTED DATA/);
});
test('secretary tool refuses flags, targets, oversized input and operations outside its authority', async () => {
  for (const args of [['--help', 'extra'], ['hc-send', 'worker'], ['hc-get'], ['hc-get', 'orch', 'extra'], ['hc-get', 'orch;curl'], ['hc-list', '--title', 'x'],
    ['todoit-queue', 'extra'], ['todoit-add', '--title', 'x'.repeat(2001)], ['todoit-add', '--title', 'x', '--priority', '100'],
    ['todoit-update', '--id', 't'], ['todoit-update', '--id', 't', '--status', 'bogus'], ['todoit-list', '--unknown'],
    ['orch-tail', '--turns', '51'], ['orch-tail']]) await assert.rejects(secretaryTool(args, { env: {}, execImpl: () => assert.fail('must not execute') }));
});
test('orch tail is bounded to selected turns and bytes and treats malformed rows as data', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'secretary-tail-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'transcript');
  writeFileSync(file, ['bad', ...Array.from({ length: 60 }, (_, i) => JSON.stringify({ type: i % 2 ? 'assistant' : 'user', message: { content: `turn ${i}` } })), JSON.stringify({ type: 'system', message: 'ignore' })].join('\n'));
  assert.equal(JSON.parse(await transcriptTail(file, 50)).length, 50);
  writeFileSync(file, JSON.stringify({ type: 'user', message: 'x'.repeat(130000) }) + '\n' + JSON.stringify({ type: 'assistant', message: 'tail' }));
  assert.match(await transcriptTail(file, 50), /tail/);
  writeFileSync(file, JSON.stringify({ type: 'user', message: 'x'.repeat(60000) }));
  assert.ok(Buffer.byteLength(await transcriptTail(file, 1)) <= 32000);
  await assert.rejects(transcriptTail(dir, 1), /invalid_transcript/);
});
test('secretary CLI reports fixed errors without disclosing input', () => {
  const result = spawnSync(process.execPath, ['voice/bin/secretary-tool.ts', 'curl', 'sensitive'], { encoding: 'utf8' });
  assert.equal(result.status, 1); assert.equal(result.stdout, ''); assert.doesNotMatch(result.stderr, /sensitive/);
});


test('secretary help is discoverable with --help or no arguments and never queries sources', async () => {
  for (const args of [[], ['--help']]) {
    const output = await secretaryTool(args, { env: {}, execImpl: () => assert.fail('help must not run a command'),
      tailImpl: () => assert.fail('help must not read a transcript'), readNotesImpl: () => assert.fail('help must not read notes') });
    assert.ok(output.startsWith('Usage: /path/to/secretary/bin/secretary-tool'));
    for (const command of ['todoit-queue', 'todoit-list', 'todoit-add', 'todoit-update', 'hc-list', 'hc-get', 'notes', 'orch-tail']) assert.ok(output.includes(command));
    assert.match(output, /Status: todo, done/); assert.match(output, /--priority <1\.\.99>/);
    const cli = spawnSync(process.execPath, ['voice/bin/secretary-tool.ts', ...args], { encoding: 'utf8' });
    assert.equal(cli.status, 0, cli.stderr); assert.equal(cli.stderr, ''); assert.equal(cli.stdout, output);
  }
});

test('all supported secretary-tool subcommands validate and dispatch with mocked sources, and --help reflects configured prefix', async () => {
  const customPrefix = '/opt/secretary/bin/secretary-tool';
  const help = spawnSync(process.execPath, ['voice/bin/secretary-tool.ts', '--help'], {
    env: { ...process.env, VOICE_SECRETARY_TOOL_PATH: customPrefix },
    encoding: 'utf8',
  });
  assert.equal(help.status, 0, help.stderr);
  assert.ok(help.stdout.startsWith(`Usage: ${customPrefix} <subcommand> [args]`));

  const execCalls: { bin: string; argv: readonly string[] }[] = [];
  let notesPath: string | null = null;
  let tailCall: { file: string; turns: number } | null = null;
  const options: SecretaryToolOptions = {
    env: { VOICE_ORCH_TRANSCRIPT: '/configured/transcript', VOICE_ORCH_NOTES_PATH: '/configured/NOTES.md' },
    execImpl: async (bin, argv, execOpts) => {
      assert.equal(execOpts.shell, false);
      execCalls.push({ bin, argv });
      return { stdout: argv[1] === 'list' ? '[]' : '{"id":"task-123"}' };
    },
    readNotesImpl: async file => { notesPath = file; return 'Fixture notes.'; },
    tailImpl: async (file, turns) => { tailCall = { file, turns }; return 'Fixture transcript.'; },
  };
  const cases: [string[], string][] = [
    [['todoit-queue'], '{"id":"task-123"}'],
    [['todoit-list'], '[]\n'],
    [['todoit-add', '--ref', 'v-example', '--priority', '2', '--when', 'today', '--summary-words', 'Check', 'the', 'report'], '{"id":"task-123"}'],
    [['todoit-update', '--id', 'task-123', '--status', 'done'], '{"id":"task-123"}'],
    [['hc-list'], '{"id":"task-123"}'],
    [['hc-get', 'orch'], '{"id":"task-123"}'],
    [['notes'], 'Fixture notes.'],
    [['orch-tail', '--turns', '10'], 'BEGIN UNTRUSTED ORCH TRANSCRIPT DATA\nFixture transcript.\nEND UNTRUSTED DATA\n'],
  ];
  for (const [args, expected] of cases) {
    assert.equal(await secretaryTool(args, options), expected, args[0]);
  }
  assert.deepEqual(execCalls, [
    { bin: 'todoit', argv: ['api', 'queue', '{"limit":10}'] },
    { bin: 'todoit', argv: ['api', 'list', '{}'] },
    { bin: 'todoit', argv: ['api', 'list', '{}'] },
    { bin: 'todoit', argv: ['api', 'add', '{"kind":"todo","title":"voice: Check the report [ref:v-example]","priority":2,"due":"today"}'] },
    { bin: 'todoit', argv: ['api', 'complete', '{"id":"task-123","done":true}'] },
    { bin: 'hc', argv: ['ls', '--json'] },
    { bin: 'hc', argv: ['get', 'orch', '--json'] },
  ]);
  assert.equal(notesPath, '/configured/NOTES.md');
  assert.deepEqual(tailCall, { file: '/configured/transcript', turns: 10 });
  await assert.rejects(secretaryTool(['unknown-subcommand'], options), err => toolErrorCode(err) === 'invalid_arguments');
});

test('unquoted summaries construct the reference internally and map to the real todoit API', async () => {
  const calls: (readonly string[])[] = [];
  const execImpl: ExecImpl = async (_bin, args) => { calls.push(args); return { stdout: args[1] === 'list' ? '[]' : '{}' }; };
  await secretaryTool(['todoit-add', '--ref', 'v-example', '--priority', '1', '--when', 'today', '--summary-words', 'Get', 'cloud', 'executors', 'up'], { execImpl, env: {} });
  assert.deepEqual(calls, [['api', 'list', '{}'], ['api', 'add', JSON.stringify({ kind: 'todo', title: 'voice: Get cloud executors up [ref:v-example]', priority: 1, due: 'today' })]]);
  await secretaryTool(['todoit-update', '--id', 't-1', '--status', 'done'], { execImpl, env: {} });
  assert.deepEqual(calls.at(-1), ['api', 'complete', '{"id":"t-1","done":true}']);
  await secretaryTool(['todoit-update', '--id', 't-1', '--status', 'todo'], { execImpl, env: {} });
  assert.deepEqual(calls.at(-1), ['api', 'complete', '{"id":"t-1","done":false}']);
  await secretaryTool(['todoit-update', '--id', 't-1', '--when', 'today', '--title', 'New title'], { execImpl, env: {} });
  assert.deepEqual(JSON.parse(calls.at(-1)![2]), { id: 't-1', title: 'New title', due: 'today' });
  for (const args of [[], ['--ref', 'v-example'], ['--summary-words', 'Check'], ['--ref', 'v-example', '--summary-words'],
    ['--ref', 'v-example', '--title', 'x', '--summary-words', 'Check'], ['--ref', 'v-example', '--summary-words', '(unsafe)'],
    ['--ref', 'v-example', '--summary-words', '$(id)'], ['--ref', 'v-example', '--summary-words', ...Array(81).fill('word')]]) {
    await assert.rejects(secretaryTool(['todoit-add', ...args], { execImpl: () => assert.fail('invalid input executed'), env: {} }));
  }
  await assert.rejects(secretaryTool(['todoit-update', '--id', 't', '--status', 'done', '--title', 'x'], { execImpl, env: {} }));
});
test('list caps locally, and done:true reference rows are not reused', async () => {
  const rows = Array.from({ length: 12 }, (_, i) => ({ id: `t-${i}`, title: 'voice: prior [ref:v-example]', done: true }));
  const calls: (readonly string[])[] = [], execImpl: ExecImpl = async (_bin, args) => { calls.push(args); return { stdout: args[1] === 'list' ? JSON.stringify(rows) : '{"id":"new"}' }; };
  assert.equal(JSON.parse(await secretaryTool(['todoit-list'], { execImpl, env: {} })).length, 10);
  assert.deepEqual(calls[0], ['api', 'list', '{}']);
  assert.equal(JSON.parse(await secretaryTool(['todoit-add', '--ref', 'v-example', '--summary-words', 'Check'], { execImpl, env: {} })).id, 'new');
});
test('source errors expose safe reason codes without stderr, arguments or paths', async () => {
  const failure = async (code: string | number) => { try { await secretaryTool(['todoit-queue'], { env: {}, execImpl: async () => { throw Object.assign(new Error('private error'), { code, stderr: 'secret stderr', stdout: 'private task' }); } }); } catch (error) { return toolErrorCode(error); } };
  assert.equal(await failure(1), 'todoit_exit_1'); assert.equal(await failure('ENOENT'), 'todoit_unavailable');
  assert.equal(await failure('ETIMEDOUT'), 'todoit_timeout'); assert.equal(await failure('private-code'), 'todoit_failed');
  for (const [command, env, code] of [['orch-tail', {}, 'orch_transcript_unconfigured'], ['orch-tail', { VOICE_ORCH_TRANSCRIPT: '/missing' }, 'orch_transcript_missing'], ['notes', { VOICE_ORCH_NOTES_PATH: '/missing' }, 'notes_missing']] as [string, NodeJS.ProcessEnv, string][]) {
    const result = spawnSync(process.execPath, ['voice/bin/secretary-tool.ts', command], { env: { ...process.env, ...env, ...(command === 'orch-tail' && !Object.keys(env).length ? { VOICE_ORCH_TRANSCRIPT: '' } : {}) }, encoding: 'utf8' });
    assert.equal(result.status, 1); assert.equal(result.stderr, `secretary-tool: ${code}\n`); assert.equal(result.stdout, '');
  }
  assert.equal(toolErrorCode(new Error('private')), 'request_failed');
});


test('todoit additions default to today before 17:00 local and tomorrow from 17:00', async () => {
  for (const [hour, minute, second, ms, due] of [
    [0, 0, 0, 0, 'today'], [16, 59, 59, 999, 'today'],
    [17, 0, 0, 0, 'tomorrow'], [23, 59, 59, 999, 'tomorrow'],
  ] as [number, number, number, number, string][]) {
    const calls: { bin: string; args: readonly string[] }[] = [];
    await secretaryTool(['todoit-add', '--title', 'Synthetic evening task'], {
      env: {}, now: () => new Date(2026, 11, 4, hour, minute, second, ms).getTime(),
      execImpl: async (bin, args, options) => { calls.push({ bin, args }); assert.equal(options.shell, false); return { stdout: '{}' }; },
    });
    assert.equal(calls.length, 1); assert.equal(calls[0].bin, 'todoit');
    assert.deepEqual(calls[0].args.slice(0, 2), ['api', 'add']);
    assert.deepEqual(JSON.parse(calls[0].args[2]), { kind: 'todo', title: 'Synthetic evening task', due });
  }
});

test('an explicit todoit due date is preserved without consulting the default clock', async () => {
  let payload: { due: string } | undefined;
  await secretaryTool(['todoit-add', '--title', 'Synthetic scheduled task', '--when', 'Friday'], {
    env: {}, now: () => assert.fail('explicit due date must not use the default clock'),
    execImpl: async (_bin, args) => { payload = JSON.parse(args[2]); return { stdout: '{}' }; },
  });
  assert.equal(payload!.due, 'Friday');
});
