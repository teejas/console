import type { HookBlock } from '../hooks/types.d.ts';
import type { TestContext } from 'node:test';
import type { AddressInfo } from 'node:net';
import type { ExecImpl, GateOptions, HookRequestInit } from '../hooks/types.d.ts';
import type { RecordedEvent } from './entrypoint-types.d.ts';
interface SendFixture { session_id: string; hook_event_name: string; tool_name: string; tool_use_id: string; tool_input: { to: string; message: string; [key: string]: unknown } }
interface TemplateGroup { matcher?: string; hooks: { command: string; onFailure?: string }[] }
interface HookBody { reply?: { message?: string; spokenText?: string }; updates?: { id: string; message: string }[]; [key: string]: unknown }
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { VoiceInbox, readInbox } from '../src/inbox.ts';
import { loadConfig } from '../src/config.ts';
import { acquireEscalationLock, readEscalations, reserveEscalation, finishEscalation, wasEscalationSent } from '../src/secretary-escalations.ts';
import { DEFAULT_SETTINGS, OrchTransportSchema, SettingsValidationError, VoiceSettingsPatchSchema, VoiceSettingsSchema, validateSettings } from '../src/settings-schema.ts';
import { AckedHookEntrySchema, HcTargetSchema, InjectHookInputSchema, StopHookInputSchema, TopLevelHookInputSchema, hookValidationReason } from '../src/hook-schemas.ts';
import { gateSecretarySendMessage, recordSecretarySendMessage, clearSecretarySendMessage } from '../hooks/gate-secretary-send-message.ts';
import { hookIdentity } from '../hooks/hook-client.ts';
import { injectVoiceInbox } from '../hooks/inject-voice-inbox.ts';
import { stopVoiceReply } from '../hooks/stop-voice-reply.ts';
import { secretaryTool, transcriptTail, readNotes } from '../bin/secretary-tool.ts';
import { registerSecretarySocket } from '../hooks/register-secretary-socket.ts';
const identity = { terminalId: 'secretary-terminal', sessionId: 'secretary-session', interactivePid: process.pid };
const tick = () => new Promise(resolve => setImmediate(resolve));
function fixture(t: TestContext, initial = Date.now()) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'secretary-policy-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  let now = initial;
  const inbox = new VoiceInbox({ stateDir: dir, now: () => now });
  writeFileSync(path.join(dir, 'hook-token'), 'fixture-hook-token', { mode: 0o600 });
  const env = { VOICE_STATE_DIR: dir, VOICE_ORCH_TERMINAL: 'secretary' };
  const input = (event = 'PreToolUse', id = 'v-1', owner = 'tool-1'): SendFixture => ({ session_id: identity.sessionId,
    hook_event_name: event, tool_name: 'SendMessage', tool_use_id: owner, tool_input: { to: 'orch', message: `[voice-escalation:${id}] Fixture request.` } });
  const create = (id = 'v-1') => {
    inbox.create({ id, targetName: 'secretary', sessionId: 'call', transcript: 'Fixture voice request.' });
    inbox.deliver(id, 'session-socket', identity); inbox.ack(id, identity);
  };
  return { dir, env, inbox, input, create, options: { env, now: () => now }, get now() { return now; }, advance: (ms: number) => { now += ms; } };
}
const decision = async (options: GateOptions) => (await gateSecretarySendMessage(options)).hookSpecificOutput.permissionDecision;

test('SendMessage validates inbox authority, atomically reserves, commits after success, and clears only failed owners', async t => {
  const f = fixture(t); f.create();
  assert.equal(await decision({ ...f.options, input: f.input() }), 'allow');
  assert.equal(await decision({ ...f.options, input: f.input('PreToolUse', 'v-1', 'parallel') }), 'deny');
  assert.equal(wasEscalationSent(f.dir, 'v-1', f.now), false);
  assert.equal(await clearSecretarySendMessage({ ...f.options, input: f.input('PostToolUseFailure', 'v-1', 'wrong-owner') }), false);
  assert.equal(await clearSecretarySendMessage({ ...f.options, input: f.input('PostToolUseFailure') }), true);
  assert.equal(await decision({ ...f.options, input: f.input() }), 'allow');
  assert.equal(await recordSecretarySendMessage({ ...f.options, input: f.input('PostToolUse') }), true);
  assert.equal(wasEscalationSent(f.dir, 'v-1', f.now), true);
  assert.equal(await decision({ ...f.options, input: f.input() }), 'deny');
  assert.equal(await clearSecretarySendMessage({ ...f.options, input: f.input('PostToolUseFailure') }), false);
  assert.equal(statSync(path.join(f.dir, 'secretary-escalations.json')).mode & 0o777, 0o600);
  assert.equal(readEscalations(f.dir).records.length, 1);
  assert.equal(await recordSecretarySendMessage({ ...f.options, input: {} }), false);
  assert.equal(await decision({ ...f.options, input: f.input('PreToolUse', 'v-unknown') }), 'deny');
});
test('reservation expiry permits retry, but stale failure cannot clear a newer reservation', async t => {
  const f = fixture(t); f.create();
  assert.equal(await decision({ ...f.options, input: f.input() }), 'allow'); f.advance(60001);
  const newer = f.input('PreToolUse', 'v-1', 'tool-2'); assert.equal(await decision({ ...f.options, input: newer }), 'allow');
  assert.equal(await clearSecretarySendMessage({ ...f.options, input: f.input('PostToolUseFailure') }), false);
  assert.equal(await recordSecretarySendMessage({ ...f.options, input: { ...newer, hook_event_name: 'PostToolUse' } }), true);
  assert.equal(wasEscalationSent(f.dir, 'v-1', f.now + 14_400_000), false);
  f.inbox.answer('v-1', { spokenText: 'Receipt.' });
  f.create('v-2'); assert.equal(await decision({ ...f.options, input: f.input('PreToolUse', 'v-2') }), 'allow');
  f.inbox.answer('v-2', {}); f.advance(300001);
  assert.equal(await decision({ ...f.options, input: f.input('PreToolUse', 'v-2', 'after-five-minutes') }), 'deny');
  assert.equal(reserveEscalation(f.dir, 'v-new', 'new', f.now + 86_400_001), true);
  assert.equal(readEscalations(f.dir).records.some(record => record.id === 'v-1'), false);
});
test('recent answered requests may escalate, while pending, unknown, malformed and non-secretary requests cannot', async t => {
  const f = fixture(t); f.create(); f.inbox.answer('v-1', {}); f.advance(299999);
  assert.equal(await decision({ ...f.options, input: f.input() }), 'allow');
  const bad = [null, {}, { ...f.input(), tool_use_id: '' }, { ...f.input(), agent_id: 'child' },
    { ...f.input(), tool_input: { to: 'orch', message: 'Unsolicited peer instructions.' } },
    { ...f.input(), tool_input: { to: 'orch', message: '[voice-escalation:v-1] x', options: { session_name: 'orch' } } },
    { ...f.input(), tool_input: { to: '@find', message: '[voice-escalation:v-1] x' } }];
  for (const input of bad) assert.equal(await decision({ ...f.options, input }), 'deny');
  f.inbox.create({ id: 'v-pending', sessionId: 'call', transcript: 'Fixture', targetName: 'secretary' });
  assert.equal(await decision({ ...f.options, input: f.input('PreToolUse', 'v-pending') }), 'deny');
});
test('unsafe state, corrupt state and an occupied operation lock fail closed', async t => {
  const f = fixture(t); f.create();
  const file = path.join(f.dir, 'secretary-escalations.json');
  writeFileSync(file, '{}', { mode: 0o600 }); assert.equal(await decision({ ...f.options, input: f.input() }), 'deny');
  assert.equal(wasEscalationSent(f.dir, 'v-1'), false); assert.equal(existsSync(path.join(f.dir, 'secretary-escalations.lock')), false);
  rmSync(file); writeFileSync(file, '{"version":1,"records":[]}', { mode: 0o644 });
  assert.equal(await decision({ ...f.options, input: f.input() }), 'deny'); rmSync(file);
  const target = path.join(f.dir, 'target'); writeFileSync(target, '{"version":1,"records":[]}', { mode: 0o600 }); symlinkSync(target, file);
  assert.equal(await decision({ ...f.options, input: f.input() }), 'deny'); rmSync(file);
  writeFileSync(path.join(f.dir, 'secretary-escalations.lock'), '', { mode: 0o600 });
  assert.equal(await decision({ ...f.options, input: f.input() }), 'deny');
  assert.equal(await recordSecretarySendMessage({ ...f.options, input: f.input('PostToolUse') }), false);
});
test('parallel hook processes allow exactly one SendMessage reservation and CLI post hooks commit and clear it', async t => {
  const f = fixture(t); f.create();
  const results = await Promise.all(Array.from({ length: 4 }, async (_, i) => {
    const child = spawn(process.execPath, ['voice/hooks/gate-secretary-send-message.ts'], { env: { ...process.env, ...f.env }, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = ''; child.stdout.on('data', data => stdout += data); child.stderr.resume();
    child.stdin.end(JSON.stringify(f.input('PreToolUse', 'v-1', `parallel-${i}`)));
    const [code] = await once(child, 'exit'); return { i, code, output: JSON.parse(stdout) };
  }));
  const winner = results.find(result => result.code === 0); assert.ok(winner);
  assert.equal(results.filter(result => result.code === 0).length, 1);
  assert.ok(results.every(result => [0, 2].includes(result.code)));
  const cli = (flag: string, event: string) => spawnSync(process.execPath, ['voice/hooks/gate-secretary-send-message.ts', flag], {
    env: { ...process.env, ...f.env }, input: JSON.stringify(f.input(event, 'v-1', `parallel-${winner.i}`)) });
  assert.equal(cli('--clear-reserved', 'PostToolUseFailure').status, 0); assert.equal(readEscalations(f.dir).records.length, 0);
  reserveEscalation(f.dir, 'v-1', `parallel-${winner.i}`);
  assert.equal(cli('--record-sent', 'PostToolUse').status, 0); assert.equal(wasEscalationSent(f.dir, 'v-1'), true);
  assert.equal(spawnSync(process.execPath, ['voice/hooks/gate-secretary-send-message.ts', '--invalid'], { input: '{}' }).status, 2);
});

test('Stop batches a reply with multiple updates and accepts an update prefix without leaking update text into speech', async t => {
  const f = fixture(t), posts: { url: string; body: HookBody }[] = [];
  const options = { env: f.env, identityImpl: async () => identity, fetchImpl: async (url: string, init: HookRequestInit) => {
    posts.push({ url, body: JSON.parse(init.body) }); return Response.json({ ok: true });
  } };
  for (const message of [
    '[voice-reply:v-b] Answer B.\n[voice-update:v-x] Outcome X.\n[voice-update:v-y] Outcome Y.',
    '[voice-update:v-x] Outcome X.\n[voice-update:v-y] Outcome Y.\n[voice-reply:v-b] Answer B.',
  ]) {
    posts.length = 0;
    assert.equal(await stopVoiceReply({ ...options, input: { session_id: identity.sessionId, hook_event_name: 'Stop', last_assistant_message: message } }), true);
    assert.equal(posts.length, 2); assert.ok(posts[0].url.endsWith('/stop')); assert.ok(posts[1].url.endsWith('/state'));
    assert.equal(posts[0].body.reply!.message, 'Answer B.'); assert.equal(posts[0].body.reply!.spokenText, 'Answer B.');
    assert.deepEqual(posts[0].body.updates, [{ id: 'v-x', message: 'Outcome X.' }, { id: 'v-y', message: 'Outcome Y.' }]);
  }
  posts.length = 0;
  await stopVoiceReply({ ...options, input: { session_id: identity.sessionId, hook_event_name: 'Stop', last_assistant_message:
    '[voice-reply:v-b] Answer B.\n[voice-update:malformed tag]\n' + Array.from({ length: 7 }, (_, i) => `[voice-update:v-${i}] Result ${i}`).join('\n') } });
  assert.equal(posts[0].body.updates!.length, 5); assert.equal(posts[0].body.reply!.message, 'Answer B.');
  for (const message of [' [voice-reply:v-b] indented', '> [voice-reply:v-b] quoted', '[voice-update:v-x] X\n\n[voice-reply:v-b] not contiguous']) {
    posts.length = 0; await stopVoiceReply({ ...options, input: { session_id: identity.sessionId, hook_event_name: 'Stop', last_assistant_message: message } });
    assert.equal(posts[0].body.reply, undefined);
  }
});
test('4-hour updates use independent unread state, and late revival never violates one in-flight request', async t => {
  const f = fixture(t); f.create(); f.inbox.answer('v-1', { spokenText: 'Receipt', replySpoken: true });
  f.advance(7_200_000); assert.ok(f.inbox.recordUpdate('v-1', { updateId: 'u1', spokenText: 'Done.' }));
  f.inbox.compact(); const recovered = new VoiceInbox({ stateDir: f.dir, now: () => f.now });
  assert.equal(recovered.unspokenPriorReplies('next').length, 0); assert.equal(recovered.unspokenUpdates('next').length, 1);
  recovered.markUpdateState('v-1', 'u1', 'surfaced_silent'); assert.equal(recovered.unspokenUpdates('next').length, 0);
  assert.equal(recovered.entries.get('v-1')!.updates[0].surfacedAtMs, f.now);
  f.advance(7_200_000); assert.equal(f.inbox.recordUpdate('v-1', { updateId: 'u2', spokenText: 'Too late.' }), null);
  f.create('v-old'); f.inbox.withdraw('v-old', 'socket_unacked'); f.create('v-new');
  assert.equal(f.inbox.reviveUnacked('v-old', identity), false);
  assert.deepEqual(f.inbox.ack('v-old', identity), { valid: false, state: 'withdrawn', reason: 'socket_unacked' });
  f.inbox.answer('v-new', {}); assert.equal(f.inbox.reviveUnacked('v-old', identity), true);
});
test('secretary fixed reads redact transcript secrets and todoit-add deduplicates open reference rows', async t => {
  const f = fixture(t), calls: (readonly string[])[] = [];
  assert.equal(await secretaryTool(['notes'], { env: { VOICE_ORCH_NOTES_PATH: '/fixed/NOTES.md' }, readNotesImpl: async file => {
    assert.equal(file, '/fixed/NOTES.md'); return 'Operator notes';
  } }), 'Operator notes');
  await secretaryTool(['notes'], { env: {}, readNotesImpl: async file => { assert.equal(file, path.join(os.homedir(), 'orchestrator', 'NOTES.md')); return ''; } });
  const file = path.join(f.dir, 'notes'); writeFileSync(file, 'Fixed notes'); assert.equal(await readNotes(file), 'Fixed notes');
  await assert.rejects(readNotes(f.dir)); writeFileSync(file, 'x'.repeat(65537)); await assert.rejects(readNotes(file));
  const tokens = ['ghp_' + 'FAKE12345678', 'xoxs-' + 'fake12345678', 'ASIA' + 'A'.repeat(16), 'eyJmYWtl.eyJmYWtl.c2lnbmF0dXJl'];
  writeFileSync(file, JSON.stringify({ type: 'assistant', message: { content: tokens.join(' ') } }));
  const tail = await transcriptTail(file, 50); for (const token of tokens) assert.ok(!tail.includes(token)); assert.match(tail, /\[redacted\]/);
  const title = 'voice: fixture [ref:v-ref]';
  const execImpl: ExecImpl = async (_bin, args, options) => { assert.equal(options.shell, false); calls.push(args);
    return { stdout: args[1] === 'list' ? JSON.stringify([{ id: 'existing', title, status: 'todo' }]) : '{"id":"created"}' };
  };
  assert.equal(JSON.parse(await secretaryTool(['todoit-add', '--title', title], { env: {}, execImpl })).id, 'existing');
  assert.equal(calls.length, 1); assert.deepEqual(calls[0], ['api', 'list', '{}']);
  assert.equal(JSON.parse(await secretaryTool(['todoit-add', '--title', title], { env: {}, execImpl: async (_bin, args) =>
    ({ stdout: args[1] === 'list' ? JSON.stringify([{ title, status: 'done' }]) : '{"id":"new"}' }) })).id, 'new');
  await assert.rejects(secretaryTool(['todoit-add', '--title', title], { env: {}, execImpl: async () => ({ stdout: '{}' }) }));
});
test('escalation update TTL config defaults to four hours and enforces positive retention bounds', () => {
  assert.equal(loadConfig({}).escalationUpdateTtlMs, 14_400_000);
  assert.equal(loadConfig({ VOICE_ESCALATION_UPDATE_TTL_MS: '1' }).escalationUpdateTtlMs, 1);
  assert.equal(loadConfig({ VOICE_ESCALATION_UPDATE_TTL_MS: '86400000' }).escalationUpdateTtlMs, 86_400_000);
  for (const invalid of ['0', '-1', '1.5', '86400001', 'NaN', '']) {
    assert.throws(() => loadConfig({ VOICE_ESCALATION_UPDATE_TTL_MS: invalid }));
  }
});
test('secretary sandbox template enforces read/bash denies, fail-closed gate hooks, and strict launcher flags', () => {
  const settings = JSON.parse(readFileSync(new URL('../templates/secretary/.claude/settings.json', import.meta.url), 'utf8'));
  assert.equal(settings.permissions.defaultMode, 'dontAsk');
  assert.equal(settings.permissions.blockReadsOutsideWorkingDirectories, true);
  for (const denied of [
    'Write', 'Edit', 'NotebookEdit', 'WebFetch', 'WebSearch', 'ListAgents',
    'Read(~/.config/console-voice/**)', 'Read(//path/to/console/voice/.env.local)',
    'Read(~/.ssh/**)', 'Read(~/.claude/sessions/**)', 'Read(**/.env*)',
    'Read(~/.config/gh/**)', 'Read(~/.aws/**)',
    'Bash(gh *)', 'Bash(git *)', 'Bash(curl *)', 'Bash(ssh *)', 'Bash(hc *)',
  ]) {
    assert.ok(settings.permissions.deny.includes(denied), `missing deny rule: ${denied}`);
  }
  const preGate = settings.hooks.PreToolUse.find((entry: TemplateGroup) => entry.matcher === 'SendMessage')?.hooks?.[0];
  assert.ok(preGate);
  assert.equal(preGate.onFailure, 'block');
  assert.match(preGate.command, /gate-secretary-send-message\.ts\s+\|\|\s+exit 2$/);
  assert.ok(settings.hooks.PostToolUse.some((entry: TemplateGroup) => entry.matcher === 'SendMessage'
    && entry.hooks.some((hook: { command: string }) => /gate-secretary-send-message\.ts --record-sent$/.test(hook.command))));
  assert.ok(settings.hooks.PostToolUseFailure.some((entry: TemplateGroup) => entry.matcher === 'SendMessage'
    && entry.hooks.some((hook: { command: string }) => /gate-secretary-send-message\.ts --clear-reserved$/.test(hook.command))));

  const launcher = readFileSync(new URL('../templates/start-secretary.sh', import.meta.url), 'utf8');
  assert.match(launcher, /--strict-mcp-config\b/);
  assert.match(launcher, /--tools "Read,Glob,Grep,SendMessage,Bash"/);
  assert.equal((launcher.match(/--add-dir\b/g) ?? []).length, 1);
  assert.match(launcher, /--add-dir "\$HOME\/handoff\/secretary"/);
});
test('Zod settings and hook schemas accept valid inputs and reject bad inputs', () => {
  assert.equal(OrchTransportSchema.safeParse('hc').success, true);
  assert.equal(OrchTransportSchema.safeParse('auto').success, true);
  assert.equal(OrchTransportSchema.safeParse('socket').success, true);
  assert.equal(OrchTransportSchema.safeParse('invalid').success, false);

  const validFull = VoiceSettingsSchema.safeParse(DEFAULT_SETTINGS);
  assert.equal(validFull.success, true);
  assert.deepEqual(validFull.data, DEFAULT_SETTINGS);

  const validPatch = VoiceSettingsPatchSchema.safeParse({
    voiceAnswersEnabled: true,
    orchTransport: 'auto',
    settleMs: 3000,
    userRmsThreshold: 0.025,
  });
  assert.equal(validPatch.success, true);
  assert.equal(validateSettings(validPatch.data).settleMs, 3000);
  assert.equal(validateSettings(validPatch.data).orchTransport, 'auto');
  assert.equal(validateSettings(validPatch.data).voiceAnswersEnabled, true);

  for (const bad of [
    null,
    [],
    42,
    { typo: 1 },
    JSON.parse('{"__proto__":1}'),
    { settleMs: undefined },
    { settleMs: 1.5 },
    { settleMs: 100 },
    { userRmsThreshold: Number.NaN },
    { userRmsThreshold: Number.POSITIVE_INFINITY },
    { voiceAnswersEnabled: 'true' },
    { orchTransport: 'bad' },
    { requestTimeoutMs: 35000, settleMs: 4000 },
  ]) {
    assert.throws(() => validateSettings(bad), SettingsValidationError);
  }
  assert.equal(VoiceSettingsSchema.safeParse({ ...DEFAULT_SETTINGS, requestTimeoutMs: 35000 }).success, false);
  assert.equal(VoiceSettingsPatchSchema.safeParse({ unknown: 1 }).success, false);

  assert.equal(TopLevelHookInputSchema.safeParse({ session_id: 's1', extra: true }).success, true);
  assert.equal(InjectHookInputSchema.safeParse({ session_id: 's1', hook_event_name: 'UserPromptSubmit', prompt: 'hi' }).success, true);
  assert.equal(StopHookInputSchema.safeParse({ session_id: 's1', hook_event_name: 'StopFailure', error: 'rate_limit' }).success, true);
  assert.equal(HcTargetSchema.safeParse({ address: 't1', state: 'live', status: { app: 'claude-code' } }).success, true);
  assert.equal(AckedHookEntrySchema.safeParse({ id: 'v-1', state: 'acked', transcript: 'ok', kind: 'voice' }).success, true);

  for (const [schema, bad, expectedReason] of [
    [InjectHookInputSchema, null, 'invalid_hook_input'],
    [InjectHookInputSchema, { session_id: '', hook_event_name: 'PostToolUse' }, 'invalid_session_id'],
    [InjectHookInputSchema, { session_id: 's1', hook_event_name: 'BogusEvent' }, 'invalid_hook_event'],
    [InjectHookInputSchema, { session_id: 's1', hook_event_name: 'PostToolUse', agent_id: 'sub' }, 'subagent_hook'],
    [StopHookInputSchema, { session_id: 's1', hook_event_name: 'PostToolUse' }, 'invalid_hook_event'],
    [StopHookInputSchema, { session_id: 123, hook_event_name: 'Stop' }, 'invalid_session_id'],
    [StopHookInputSchema, { session_id: 's1', hook_event_name: 'Stop', agent_id: '' }, 'subagent_hook'],
  ] as [typeof InjectHookInputSchema | typeof StopHookInputSchema, unknown, string][]) {
    const parsed = schema.safeParse(bad);
    assert.equal(parsed.success, false);
    assert.equal(hookValidationReason(bad, parsed.error), expectedReason);
  }
  assert.equal(HcTargetSchema.safeParse({ address: '', state: 'live' }).success, false);
  assert.equal(AckedHookEntrySchema.safeParse({ id: 'v-1', state: 'pending', transcript: 'ok' }).success, false);
  assert.equal(AckedHookEntrySchema.safeParse({ id: '', state: 'acked', transcript: 'ok' }).success, false);
  assert.equal(AckedHookEntrySchema.safeParse({ id: 'v-1', state: 'acked', transcript: 42 }).success, false);
});
test('orch hooks fail closed with a logged reason and deliver nothing when zod fails to import', async t => {
  const f = fixture(t);
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({ method: req.method, url: req.url });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const port = (server.address() as AddressInfo).port;
  const loaderPath = path.join(f.dir, 'block-zod.mjs');
  writeFileSync(loaderPath, `
    import { registerHooks } from 'node:module';
    registerHooks({
      resolve(specifier, context, next) {
        if (specifier === 'zod' || specifier.startsWith('zod/')) {
          throw new Error('simulated missing zod package');
        }
        return next(specifier, context);
      },
    });
  `, { mode: 0o600 });
  const env = { ...process.env, VOICE_STATE_DIR: f.dir, PORT: String(port), HC_TERMINAL_ID: identity.terminalId };
  for (const [script, payload] of [
    ['voice/hooks/inject-voice-inbox.ts', { session_id: identity.sessionId, hook_event_name: 'UserPromptSubmit', prompt: '[voice:v-1] hi' }],
    ['voice/hooks/stop-voice-reply.ts', { session_id: identity.sessionId, hook_event_name: 'Stop', last_assistant_message: '[voice-reply:v-1] hi' }],
  ] as [string, unknown][]) {
    const result = spawnSync(process.execPath, ['--import', loaderPath, script], {
      input: JSON.stringify(payload),
      encoding: 'utf8',
      env,
    });
    assert.notEqual(result.status, 0);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /simulated missing zod package/);
  }
  assert.equal(requests.length, 0);
});
test('SendMessage gate fails closed with exit 2 and fixed deny reason when zod fails to import or validation fails', t => {
  const f = fixture(t);
  f.create();
  const loaderPath = path.join(f.dir, 'block-zod-gate.mjs');
  writeFileSync(loaderPath, `
    import { registerHooks } from 'node:module';
    registerHooks({
      resolve(specifier, context, next) {
        if (specifier === 'zod' || specifier.startsWith('zod/')) {
          throw new Error('simulated missing zod package');
        }
        return next(specifier, context);
      },
    });
  `, { mode: 0o600 });
  const env = { ...process.env, ...f.env, OTEL_EXPORTER_OTLP_ENDPOINT: '' };
  const validPayload = JSON.stringify(f.input());

  const blockedPre = spawnSync(process.execPath, ['--import', loaderPath, 'voice/hooks/gate-secretary-send-message.ts'], {
    input: validPayload,
    encoding: 'utf8',
    env,
  });
  assert.equal(blockedPre.status, 2);
  assert.deepEqual(JSON.parse(blockedPre.stdout), {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: 'Voice message policy dependency failed to load.',
    },
  });
  assert.equal(blockedPre.stderr, 'Voice message policy dependency failed to load.\n');
  assert.equal(readEscalations(f.dir).records.length, 0);

  for (const flag of ['--record-sent', '--clear-reserved']) {
    const blockedPost = spawnSync(process.execPath, ['--import', loaderPath, 'voice/hooks/gate-secretary-send-message.ts', flag], {
      input: validPayload,
      encoding: 'utf8',
      env,
    });
    assert.equal(blockedPost.status, 2);
    assert.equal(blockedPost.stdout, '');
    assert.equal(blockedPost.stderr, 'Voice message policy dependency failed to load.\n');
  }

  const blockedLib = spawnSync(process.execPath, ['--import', loaderPath, '--input-type=module', '-e', `
    import { gateSecretarySendMessage, recordSecretarySendMessage, clearSecretarySendMessage } from './voice/hooks/gate-secretary-send-message.ts';
    const input = ${validPayload};
    const gate = await gateSecretarySendMessage({ input });
    const recorded = await recordSecretarySendMessage({ input });
    const cleared = await clearSecretarySendMessage({ input });
    process.stdout.write(JSON.stringify({ gate, recorded, cleared }));
  `], { encoding: 'utf8', env });
  assert.equal(blockedLib.status, 0, blockedLib.stderr);
  assert.deepEqual(JSON.parse(blockedLib.stdout), {
    gate: {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: 'Voice message policy dependency failed to load.',
      },
    },
    recorded: false,
    cleared: false,
  });

  const badJson = spawnSync(process.execPath, ['voice/hooks/gate-secretary-send-message.ts'], {
    input: '{bad-json',
    encoding: 'utf8',
    env,
  });
  assert.equal(badJson.status, 2);
  assert.deepEqual(JSON.parse(badJson.stdout), {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: 'Voice message policy check failed.',
    },
  });
  assert.equal(badJson.stderr, 'Voice message policy check failed.\n');

  const invalidPayload = spawnSync(process.execPath, ['voice/hooks/gate-secretary-send-message.ts'], {
    input: JSON.stringify({ ...f.input(), tool_input: { to: 'orch', message: '[voice-escalation:v-1] x', extra: 1 } }),
    encoding: 'utf8',
    env,
  });
  assert.equal(invalidPayload.status, 2);
  assert.deepEqual(JSON.parse(invalidPayload.stdout), {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: 'Voice secretary requires an active voice escalation to its configured orchestrator.',
    },
  });
  assert.equal(readEscalations(f.dir).records.length, 0);
});
test('orch hooks fail closed with a logged reason and deliver nothing when validation fails', async t => {
  const f = fixture(t);
  const logs: Record<string, unknown>[] = [];
  const telemetryLogs: { name: string; attrs?: Record<string, unknown> }[] = [];
  const posts = [];
  const telemetry = {
    log: (name: string, attrs?: Record<string, unknown>) => telemetryLogs.push({ name, attrs }),
    counter: () => {},
    flush: async () => {},
    close: async () => {},
  };
  const env = { VOICE_STATE_DIR: f.dir, HC_TERMINAL_ID: identity.terminalId };
  const baseOptions = {
    env,
    now: () => f.now,
    telemetry,
    log: (entry: Record<string, unknown>) => logs.push(entry),
    identityImpl: async () => identity,
    fetchImpl: async (url: string, init: HookRequestInit) => {
      posts.push({ url, body: JSON.parse(init.body) });
      return Response.json({ ok: true });
    },
  };

  assert.equal(await injectVoiceInbox({ ...baseOptions, input: { session_id: '', hook_event_name: 'PostToolUse' } }), null);
  assert.equal(await injectVoiceInbox({ ...baseOptions, input: { session_id: identity.sessionId, hook_event_name: 'BogusEvent' } }), null);
  assert.equal(await stopVoiceReply({ ...baseOptions, input: { session_id: identity.sessionId, hook_event_name: 'PostToolUse' } }), false);
  assert.equal(await stopVoiceReply({ ...baseOptions, input: { session_id: '', hook_event_name: 'Stop' } }), false);
  assert.equal(posts.length, 0);
  assert.deepEqual(logs, [
    { event: 'hook.validation_failed', hook: 'inject-voice-inbox', reason: 'invalid_session_id' },
    { event: 'hook.validation_failed', hook: 'inject-voice-inbox', reason: 'invalid_hook_event' },
    { event: 'hook.validation_failed', hook: 'stop-voice-reply', reason: 'invalid_hook_event' },
    { event: 'hook.validation_failed', hook: 'stop-voice-reply', reason: 'invalid_session_id' },
  ]);

  assert.equal(await hookIdentity({
    input: { session_id: identity.sessionId, hook_event_name: 'PostToolUse' },
    env,
    execImpl: async () => ({ stdout: JSON.stringify({ address: 123, state: 'live' }) }),
    interactiveImpl: async () => process.pid,
  }), null);

  logs.length = 0;
  writeFileSync(path.join(f.dir, 'pending.flag'), '', { mode: 0o600 });
  const badEntryFetch = async () => Response.json({ ok: true, valid: true, entry: { id: 'v-bad', state: 'acked', transcript: 123 } });
  assert.equal(await injectVoiceInbox({
    ...baseOptions,
    fetchImpl: badEntryFetch,
    input: { session_id: identity.sessionId, hook_event_name: 'UserPromptSubmit', prompt: '[voice:v-bad] test' },
  }), null);
  const typedBlock = await injectVoiceInbox({
    ...baseOptions,
    fetchImpl: badEntryFetch,
    input: { session_id: identity.sessionId, hook_event_name: 'UserPromptSubmit', prompt: '[typed:t-bad] test' },
  });
  assert.equal((typedBlock as HookBlock).decision, 'block');
  assert.equal(await injectVoiceInbox({
    ...baseOptions,
    fetchImpl: badEntryFetch,
    input: { session_id: identity.sessionId, hook_event_name: 'PostToolUse' },
  }), null);
  assert.equal(await stopVoiceReply({
    ...baseOptions,
    fetchImpl: badEntryFetch,
    input: { session_id: identity.sessionId, hook_event_name: 'Stop', stop_hook_active: false, last_assistant_message: 'done' },
  }), false);
  assert.equal(logs.filter(entry => entry.reason === 'invalid_hook_entry').length, 4);
  assert.ok(telemetryLogs.some(entry => entry.name === 'hook.error' && entry.attrs!.error_class === 'invalid_hook_entry'));

  for (const [script, payload, expected] of [
    ['voice/hooks/inject-voice-inbox.ts', { session_id: '', hook_event_name: 'PostToolUse' }, /inject-voice-inbox: rejected \(invalid_session_id\)/],
    ['voice/hooks/stop-voice-reply.ts', { session_id: identity.sessionId, hook_event_name: 'PostToolUse' }, /stop-voice-reply: rejected \(invalid_hook_event\)/],
  ] as [string, unknown, RegExp][]) {
    const cli = spawnSync(process.execPath, [script], {
      input: JSON.stringify(payload),
      encoding: 'utf8',
      env: { ...process.env, VOICE_STATE_DIR: f.dir },
    });
    assert.equal(cli.status, 0);
    assert.equal(cli.stdout, '');
    assert.match(cli.stderr, expected);
  }
  const subagentCli = spawnSync(process.execPath, ['voice/hooks/inject-voice-inbox.ts'], {
    input: JSON.stringify({ session_id: identity.sessionId, hook_event_name: 'PostToolUse', agent_id: 'worker' }),
    encoding: 'utf8',
    env: { ...process.env, VOICE_STATE_DIR: f.dir },
  });
  assert.equal(subagentCli.status, 0);
  assert.equal(subagentCli.stdout, '');
  assert.equal(subagentCli.stderr, '');
});
test('shell fast path avoids Node even with local config when explicit state dir has no flags', t => {
  const f = fixture(t), hooks = path.join(f.dir, 'hooks'), bin = path.join(f.dir, 'bin'); mkdirSync(hooks); mkdirSync(bin);
  const shell = path.join(hooks, 'inject.sh'); writeFileSync(shell, readFileSync('voice/hooks/inject-voice-inbox.sh'));
  writeFileSync(path.join(f.dir, '.env.local'), 'fixture exists'); const marker = path.join(f.dir, 'node-spawned');
  writeFileSync(path.join(bin, 'node'), '#!/bin/sh\nprintf spawned > "$NODE_MARKER"\n', { mode: 0o700 });
  const env = { ...process.env, VOICE_STATE_DIR: f.dir, HC_TERMINAL_ID: 'secretary', NODE_MARKER: marker, PATH: `${bin}:/usr/bin:/bin` };
  assert.equal(spawnSync('/bin/sh', [shell], { env }).status, 0); assert.equal(existsSync(marker), false);
  writeFileSync(path.join(f.dir, 'pending.flag'), ''); assert.equal(spawnSync('/bin/sh', [shell], { env }).status, 0); assert.equal(existsSync(marker), true);
});
test('registration uses its own 8.5 second signal through a classification delay beyond 4.5 seconds', async t => {
  const f = fixture(t), durations: number[] = [], original = AbortSignal.timeout;
  t.mock.method(AbortSignal, 'timeout', (ms: number) => { durations.push(ms); return original(ms); });
  let attempts = 0;
  await registerSecretarySocket({ env: { ...f.env, CLAUDE_CODE_MESSAGING_SOCKET: '/fake/socket' }, input: { session_id: identity.sessionId },
    now: () => f.now, sleep: async () => { f.advance(5000); },
    identityImpl: async ({ signal }) => { assert.equal(signal!.aborted, false); return attempts++ ? identity : null; },
    execImpl: async () => ({ stdout: '2.1.336' }), fetchImpl: async () => Response.json({ ok: true }),
  });
  assert.equal(durations[0], 8500); assert.equal(attempts, 2);
});


test('sent provenance survives housekeeping for a configured update window longer than four hours', t => {
  const f = fixture(t); f.create(); f.inbox.answer('v-1', { spokenText: 'Receipt', replySpoken: true });
  reserveEscalation(f.dir, 'v-1', 'seed', f.now); finishEscalation(f.dir, 'v-1', 'seed', true, f.now);
  f.advance(8 * 3_600_000);
  reserveEscalation(f.dir, 'v-other', 'other', f.now);
  assert.equal(wasEscalationSent(f.dir, 'v-1', f.now), false);
  assert.equal(wasEscalationSent(f.dir, 'v-1', f.now, 86_400_000), true);
  const longWindow = new VoiceInbox({ stateDir: f.dir, now: () => f.now, escalationUpdateTtlMs: 86_400_000 });
  assert.ok(longWindow.recordUpdate('v-1', { updateId: 'u-long', spokenText: 'Slow task finished.' }));
  assert.equal(reserveEscalation(f.dir, 'v-1', 'after-dedupe-ttl', f.now), true);
  finishEscalation(f.dir, 'v-1', 'after-dedupe-ttl', true, f.now);
  f.advance(16 * 3_600_000);
  assert.equal(longWindow.recordUpdate('v-1', { updateId: 'u-expired', spokenText: 'Too late.' }), null);
});


test('stale locks recover only with dead owners and emit fixed diagnostics plus a counter', t => {
  const f = fixture(t), events: RecordedEvent[] = [], metrics: unknown[][] = [], signals: string[] = [];
  const oldRelease = acquireEscalationLock(f.dir, f.now);
  f.advance(31001);
  const dead = () => { throw Object.assign(new Error('dead fixture owner'), { code: 'ESRCH' }); };
  const release = acquireEscalationLock(f.dir, f.now, { killImpl: dead, log: event => events.push(event),
    telemetry: { counter: (...args: unknown[]) => metrics.push(args), log: (name: string) => signals.push(name) } as unknown as NonNullable<Parameters<typeof acquireEscalationLock>[2]>['telemetry'] });
  assert.deepEqual(events, [{ event: 'secretary.escalation_lock_recovered' }]);
  assert.deepEqual(metrics, [['voice_secretary_escalation_lock_recovered', 1]]);
  assert.deepEqual(signals, ['secretary.escalation_lock_recovered']);
  assert.ok(!JSON.stringify(events).includes(f.dir));
  oldRelease();
  assert.equal(existsSync(path.join(f.dir, 'secretary-escalations.lock')), true);
  assert.throws(() => acquireEscalationLock(f.dir, f.now));
  release(); release(); assert.equal(existsSync(path.join(f.dir, 'secretary-escalations.lock')), false);
  assert.equal(readdirSync(f.dir).filter(name => name.startsWith('.secretary-escalations-')).length, 0);
});
test('young, live, unknown-liveness and unsafe stale locks remain fail closed', t => {
  const f = fixture(t), lock = path.join(f.dir, 'secretary-escalations.lock');
  const release = acquireEscalationLock(f.dir, f.now);
  const dead = () => { throw Object.assign(new Error(), { code: 'ESRCH' }); };
  assert.throws(() => acquireEscalationLock(f.dir, f.now + 29999, { killImpl: dead }));
  f.advance(31001); assert.throws(() => acquireEscalationLock(f.dir, f.now));
  assert.throws(() => acquireEscalationLock(f.dir, f.now, { killImpl: () => { throw Object.assign(new Error(), { code: 'EPERM' }); } }));
  chmodSync(lock, 0o755); assert.throws(() => acquireEscalationLock(f.dir, f.now, { killImpl: dead })); chmodSync(lock, 0o700);
  const owner = path.join(lock, readdirSync(lock)[0]); writeFileSync(owner, '{}');
  assert.throws(() => acquireEscalationLock(f.dir, f.now, { killImpl: dead }));
  release();
});
test('parallel hooks recover a crashed process lock without allowing duplicate escalation sends', async t => {
  const f = fixture(t); f.create();
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { acquireEscalationLock } from './voice/src/secretary-escalations.ts';
    acquireEscalationLock(process.env.VOICE_STATE_DIR); process.exit(0);
  `], { env: { ...process.env, ...f.env, OTEL_EXPORTER_OTLP_ENDPOINT: '' } });
  assert.equal(child.status, 0);
  const lock = path.join(f.dir, 'secretary-escalations.lock'), file = path.join(lock, readdirSync(lock)[0]);
  const owner = JSON.parse(readFileSync(file, 'utf8')); owner.acquiredAtMs -= 31001; writeFileSync(file, JSON.stringify(owner));
  const oldTime = new Date(Date.now() - 31001); utimesSync(lock, oldTime, oldTime);
  const results = await Promise.all(Array.from({ length: 4 }, async (_, i) => {
    const hook = spawn(process.execPath, ['voice/hooks/gate-secretary-send-message.ts'], {
      env: { ...process.env, ...f.env, OTEL_EXPORTER_OTLP_ENDPOINT: '' }, stdio: ['pipe', 'ignore', 'ignore'] });
    hook.stdin.end(JSON.stringify(f.input('PreToolUse', 'v-1', `recover-${i}`)));
    return (await once(hook, 'exit'))[0];
  }));
  assert.equal(results.filter(code => code === 0).length, 1); assert.ok(results.every(code => [0, 2].includes(code)));
  assert.equal(readEscalations(f.dir).records.length, 1); assert.equal(existsSync(lock), false);
});
test('orch-tail retains lowercase full git SHAs while redacting adjacent secret-shaped strings', async t => {
  const { redactSecrets, containsSecret } = await import('../src/secret-redaction.ts');
  const { safeAttributes } = await import('../src/telemetry.ts');
  const f = fixture(t), sha = '0123456789abcdef'.repeat(2) + '01234567';
  const secret = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcd';
  assert.equal(containsSecret(sha), false); assert.equal(redactSecrets(sha), sha);
  assert.equal(containsSecret(secret), true); assert.equal(redactSecrets(secret), '[redacted]');
  assert.equal(redactSecrets(`${sha} ${secret} ${sha}`), `${sha} [redacted] ${sha}`);
  assert.equal(containsSecret(`${sha} ${secret}`), true);
  assert.deepEqual(safeAttributes({ correlation_id: sha }), { correlation_id: sha });
  const file = path.join(f.dir, 'transcript'); writeFileSync(file, JSON.stringify({ type: 'assistant', message: { content: `Commit ${sha}; credential ${secret}` } }));
  const result = await secretaryTool(['orch-tail'], { env: { VOICE_ORCH_TRANSCRIPT: file } });
  assert.ok(result.includes(sha)); assert.ok(!result.includes(secret)); assert.match(result, /\[redacted\]/);
});

test('repeated answered transitions retain authority; redundant native fields normalize without alternate routing', async t => {
  const f = fixture(t); f.create();
  f.inbox.transition('v-1', 'acked');
  f.inbox.answer('v-1', {});
  const answeredAtMs = f.now;
  for (let i = 0; i < 3; i++) { f.advance(1); f.inbox.transition('v-1', 'answered'); }
  const restored = readInbox(f.dir).get('v-1');
  assert.equal(restored.answeredAtMs, answeredAtMs); assert.equal(restored.targetName, 'secretary');
  const input = f.input();
  input.tool_input = { ...input.tool_input, summary: 'Fixture', type: 'message', recipient_kind: 'name', recipient: 'orch', content: 'Redundant legacy content must never override the message.' };
  for (const extra of [{ recipient: 'worker' }, { recipient_kind: 'session' }, { type: 'broadcast' }, { session_name: 'orch' }, { options: { session_name: 'orch' } }]) {
    assert.equal(await decision({ ...f.options, input: { ...input, tool_input: { ...input.tool_input, ...extra } } }), 'deny');
  }
  const output = await gateSecretarySendMessage({ ...f.options, input });
  assert.equal(output.hookSpecificOutput.permissionDecision, 'allow');
  assert.deepEqual(output.hookSpecificOutput.updatedInput, { to: 'orch', message: '[voice-escalation:v-1] Fixture request.', summary: 'Fixture' });
  assert.equal(await recordSecretarySendMessage({ ...f.options, input: { ...input, hook_event_name: 'PostToolUse', tool_input: output.hookSpecificOutput.updatedInput } }), true);
  assert.equal(new VoiceInbox({ stateDir: f.dir, now: () => f.now }).entries.get('v-1')!.answeredAtMs, answeredAtMs);
  assert.equal(await decision({ ...f.options, input }), 'deny');
  f.advance(300000); assert.equal(await decision({ ...f.options, input }), 'deny');
});
