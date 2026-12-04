import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { VoiceInbox, readInbox } from '../src/inbox.mjs';
import { loadConfig } from '../src/config.mjs';
import { acquireEscalationLock, readEscalations, reserveEscalation, finishEscalation, wasEscalationSent } from '../src/secretary-escalations.mjs';
import { gateSecretarySendMessage, recordSecretarySendMessage, clearSecretarySendMessage } from '../hooks/gate-secretary-send-message.mjs';
import { stopVoiceReply } from '../hooks/stop-voice-reply.mjs';
import { secretaryTool, transcriptTail, readNotes } from '../bin/secretary-tool.mjs';
import { registerSecretarySocket } from '../hooks/register-secretary-socket.mjs';
const identity = { terminalId: 'secretary-terminal', sessionId: 'secretary-session', interactivePid: process.pid };
const tick = () => new Promise(resolve => setImmediate(resolve));
function fixture(t, initial = Date.now()) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'secretary-policy-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  let now = initial;
  const inbox = new VoiceInbox({ stateDir: dir, now: () => now });
  writeFileSync(path.join(dir, 'hook-token'), 'fixture-hook-token', { mode: 0o600 });
  const env = { VOICE_STATE_DIR: dir, VOICE_ORCH_TERMINAL: 'secretary' };
  const input = (event = 'PreToolUse', id = 'v-1', owner = 'tool-1') => ({ session_id: identity.sessionId,
    hook_event_name: event, tool_name: 'SendMessage', tool_use_id: owner, tool_input: { to: 'orch', message: `[voice-escalation:${id}] Fixture request.` } });
  const create = (id = 'v-1') => {
    inbox.create({ id, targetName: 'secretary', sessionId: 'call', transcript: 'Fixture voice request.' });
    inbox.deliver(id, 'session-socket', identity); inbox.ack(id, identity);
  };
  return { dir, env, inbox, input, create, options: { env, now: () => now }, get now() { return now; }, advance: ms => { now += ms; } };
}
const decision = async options => (await gateSecretarySendMessage(options)).hookSpecificOutput.permissionDecision;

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
  // Sent records expire without losing a newer active request's reservation.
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
    const child = spawn(process.execPath, ['voice/hooks/gate-secretary-send-message.mjs'], { env: { ...process.env, ...f.env }, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = ''; child.stdout.on('data', data => stdout += data); child.stderr.resume();
    child.stdin.end(JSON.stringify(f.input('PreToolUse', 'v-1', `parallel-${i}`)));
    const [code] = await once(child, 'exit'); return { i, code, output: JSON.parse(stdout) };
  }));
  const winner = results.find(result => result.code === 0); assert.ok(winner);
  assert.equal(results.filter(result => result.code === 0).length, 1);
  assert.ok(results.every(result => [0, 2].includes(result.code)));
  const cli = (flag, event) => spawnSync(process.execPath, ['voice/hooks/gate-secretary-send-message.mjs', flag], {
    env: { ...process.env, ...f.env }, input: JSON.stringify(f.input(event, 'v-1', `parallel-${winner.i}`)) });
  assert.equal(cli('--clear-reserved', 'PostToolUseFailure').status, 0); assert.equal(readEscalations(f.dir).records.length, 0);
  reserveEscalation(f.dir, 'v-1', `parallel-${winner.i}`);
  assert.equal(cli('--record-sent', 'PostToolUse').status, 0); assert.equal(wasEscalationSent(f.dir, 'v-1'), true);
  assert.equal(spawnSync(process.execPath, ['voice/hooks/gate-secretary-send-message.mjs', '--invalid'], { input: '{}' }).status, 2);
});

test('Stop batches a reply with multiple updates and accepts an update prefix without leaking update text into speech', async t => {
  const f = fixture(t), posts = [];
  const options = { env: f.env, identityImpl: async () => identity, fetchImpl: async (url, init) => {
    posts.push({ url, body: JSON.parse(init.body) }); return Response.json({ ok: true });
  } };
  for (const message of [
    '[voice-reply:v-b] Answer B.\n[voice-update:v-x] Outcome X.\n[voice-update:v-y] Outcome Y.',
    '[voice-update:v-x] Outcome X.\n[voice-update:v-y] Outcome Y.\n[voice-reply:v-b] Answer B.',
  ]) {
    posts.length = 0;
    assert.equal(await stopVoiceReply({ ...options, input: { session_id: identity.sessionId, hook_event_name: 'Stop', last_assistant_message: message } }), true);
    assert.equal(posts.length, 2); assert.ok(posts[0].url.endsWith('/stop')); assert.ok(posts[1].url.endsWith('/state'));
    assert.equal(posts[0].body.reply.message, 'Answer B.'); assert.equal(posts[0].body.reply.spokenText, 'Answer B.');
    assert.deepEqual(posts[0].body.updates, [{ id: 'v-x', message: 'Outcome X.' }, { id: 'v-y', message: 'Outcome Y.' }]);
  }
  posts.length = 0;
  await stopVoiceReply({ ...options, input: { session_id: identity.sessionId, hook_event_name: 'Stop', last_assistant_message:
    '[voice-reply:v-b] Answer B.\n[voice-update:malformed tag]\n' + Array.from({ length: 7 }, (_, i) => `[voice-update:v-${i}] Result ${i}`).join('\n') } });
  assert.equal(posts[0].body.updates.length, 5); assert.equal(posts[0].body.reply.message, 'Answer B.');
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
  assert.equal(recovered.entries.get('v-1').updates[0].surfacedAtMs, f.now);
  f.advance(7_200_000); assert.equal(f.inbox.recordUpdate('v-1', { updateId: 'u2', spokenText: 'Too late.' }), null);
  f.create('v-old'); f.inbox.withdraw('v-old', 'socket_unacked'); f.create('v-new');
  assert.equal(f.inbox.reviveUnacked('v-old', identity), false);
  assert.deepEqual(f.inbox.ack('v-old', identity), { valid: false, state: 'withdrawn', reason: 'socket_unacked' });
  f.inbox.answer('v-new', {}); assert.equal(f.inbox.reviveUnacked('v-old', identity), true);
});
test('secretary fixed reads redact transcript secrets and todoit-add deduplicates open reference rows', async t => {
  const f = fixture(t), calls = [];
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
  const execImpl = async (_bin, args, options) => { assert.equal(options.shell, false); calls.push(args);
    return { stdout: args[1] === 'list' ? JSON.stringify([{ id: 'existing', title, status: 'todo' }]) : '{"id":"created"}' };
  };
  assert.equal(JSON.parse(await secretaryTool(['todoit-add', '--title', title], { env: {}, execImpl })).id, 'existing');
  assert.equal(calls.length, 1); assert.deepEqual(calls[0], ['api', 'list', '{}']);
  assert.equal(JSON.parse(await secretaryTool(['todoit-add', '--title', title], { env: {}, execImpl: async (_bin, args) =>
    ({ stdout: args[1] === 'list' ? JSON.stringify([{ title, status: 'done' }]) : '{"id":"new"}' }) })).id, 'new');
  await assert.rejects(secretaryTool(['todoit-add', '--title', title], { env: {}, execImpl: async () => ({ stdout: '{}' }) }));
});
test('templates narrow working directories, pin the model/effort and record or clear successful message reservations', () => {
  const settings = JSON.parse(readFileSync('voice/templates/secretary/.claude/settings.json', 'utf8'));
  assert.equal(settings.permissions.blockReadsOutsideWorkingDirectories, true); assert.equal(settings.permissions.defaultMode, 'dontAsk');
  for (const tool of ['Read', 'Glob', 'Grep']) assert.ok(!settings.permissions.allow.includes(tool));
  for (const deny of ['Read(**/.env*)', 'Read(~/.config/gh/**)', 'Read(~/.aws/**)']) assert.ok(settings.permissions.deny.includes(deny));
  for (const deny of ['Bash(gh *)', 'Bash(git *)', 'Bash(curl *)', 'Bash(ssh *)', 'Bash(hc *)']) assert.ok(settings.permissions.deny.includes(deny));
  assert.match(settings.hooks.PostToolUse[0].hooks[0].command, /--record-sent$/);
  assert.match(settings.hooks.PostToolUseFailure[0].hooks[0].command, /--clear-reserved$/);
  assert.match(settings.env.VOICE_STATE_DIR, /^\//);
  const launch = readFileSync('voice/templates/start-secretary.sh', 'utf8');
  assert.doesNotMatch(launch, /--allowedTools/); assert.match(launch, /--tools "Read,Glob,Grep,SendMessage,Bash"/);
  assert.equal((launch.match(/--add-dir/g) ?? []).length, 1); assert.match(launch, /--add-dir "\$HOME\/handoff\/secretary"/);
  assert.match(launch, /--strict-mcp-config/);
  assert.match(launch, /--model claude-sonnet-5-5 --effort medium/); assert.match(launch, /--setting-sources project,local/);
  assert.equal(loadConfig({}).escalationUpdateTtlMs, 14_400_000);
  assert.equal(loadConfig({ VOICE_ESCALATION_UPDATE_TTL_MS: '86400000' }).escalationUpdateTtlMs, 86_400_000);
  for (const invalid of ['0', '-1', '86400001', 'NaN']) assert.throws(() => loadConfig({ VOICE_ESCALATION_UPDATE_TTL_MS: invalid }));
  assert.equal(JSON.parse(readFileSync('package.json', 'utf8')).dependencies.zod, '4.6.7');
  assert.equal(JSON.parse(readFileSync('voice/package.json', 'utf8')).dependencies.zod, undefined);
});
test('existing orch hook import graph works without resolving Zod', () => {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { registerHooks } from 'node:module';
    registerHooks({ resolve(specifier, context, next) { if (specifier === 'zod' || specifier.startsWith('zod/')) throw new Error('unexpected runtime dependency'); return next(specifier, context); } });
    await import('./voice/hooks/stop-voice-reply.mjs'); await import('./voice/hooks/inject-voice-inbox.mjs');
  `], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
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
  const f = fixture(t), durations = [], original = AbortSignal.timeout;
  t.mock.method(AbortSignal, 'timeout', ms => { durations.push(ms); return original(ms); });
  let attempts = 0;
  await registerSecretarySocket({ env: { ...f.env, CLAUDE_CODE_MESSAGING_SOCKET: '/fake/socket' }, input: { session_id: identity.sessionId },
    now: () => f.now, sleep: async () => { f.advance(5000); },
    identityImpl: async ({ signal }) => { assert.equal(signal.aborted, false); return attempts++ ? identity : null; },
    execImpl: async () => ({ stdout: '2.1.336' }), fetchImpl: async () => Response.json({ ok: true }),
  });
  assert.equal(durations[0], 8500); assert.equal(attempts, 2);
});


test('sent provenance survives housekeeping for a configured update window longer than four hours', t => {
  const f = fixture(t); f.create(); f.inbox.answer('v-1', { spokenText: 'Receipt', replySpoken: true });
  reserveEscalation(f.dir, 'v-1', 'seed', f.now); finishEscalation(f.dir, 'v-1', 'seed', true, f.now);
  f.advance(8 * 3_600_000);
  reserveEscalation(f.dir, 'v-other', 'other', f.now); // Exercises ordinary state-file housekeeping.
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
  const f = fixture(t), events = [], metrics = [], signals = [];
  const oldRelease = acquireEscalationLock(f.dir, f.now);
  f.advance(31001);
  const dead = () => { throw Object.assign(new Error('dead fixture owner'), { code: 'ESRCH' }); };
  const release = acquireEscalationLock(f.dir, f.now, { killImpl: dead, log: event => events.push(event),
    telemetry: { counter: (...args) => metrics.push(args), log: name => signals.push(name) } });
  assert.deepEqual(events, [{ event: 'secretary.escalation_lock_recovered' }]);
  assert.deepEqual(metrics, [['voice_secretary_escalation_lock_recovered', 1]]);
  assert.deepEqual(signals, ['secretary.escalation_lock_recovered']);
  assert.ok(!JSON.stringify(events).includes(f.dir));
  oldRelease(); // A replaced holder cannot remove the new owner's lock.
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
  f.advance(31001); assert.throws(() => acquireEscalationLock(f.dir, f.now)); // Current PID is alive.
  assert.throws(() => acquireEscalationLock(f.dir, f.now, { killImpl: () => { throw Object.assign(new Error(), { code: 'EPERM' }); } }));
  chmodSync(lock, 0o755); assert.throws(() => acquireEscalationLock(f.dir, f.now, { killImpl: dead })); chmodSync(lock, 0o700);
  const owner = path.join(lock, readdirSync(lock)[0]); writeFileSync(owner, '{}');
  assert.throws(() => acquireEscalationLock(f.dir, f.now, { killImpl: dead }));
  release();
});
test('parallel hooks recover a crashed process lock without allowing duplicate escalation sends', async t => {
  const f = fixture(t); f.create();
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { acquireEscalationLock } from './voice/src/secretary-escalations.mjs';
    acquireEscalationLock(process.env.VOICE_STATE_DIR); process.exit(0);
  `], { env: { ...process.env, ...f.env, OTEL_EXPORTER_OTLP_ENDPOINT: '' } });
  assert.equal(child.status, 0);
  const lock = path.join(f.dir, 'secretary-escalations.lock'), file = path.join(lock, readdirSync(lock)[0]);
  const owner = JSON.parse(readFileSync(file, 'utf8')); owner.acquiredAtMs -= 31001; writeFileSync(file, JSON.stringify(owner));
  const oldTime = new Date(Date.now() - 31001); utimesSync(lock, oldTime, oldTime);
  const results = await Promise.all(Array.from({ length: 4 }, async (_, i) => {
    const hook = spawn(process.execPath, ['voice/hooks/gate-secretary-send-message.mjs'], {
      env: { ...process.env, ...f.env, OTEL_EXPORTER_OTLP_ENDPOINT: '' }, stdio: ['pipe', 'ignore', 'ignore'] });
    hook.stdin.end(JSON.stringify(f.input('PreToolUse', 'v-1', `recover-${i}`)));
    return (await once(hook, 'exit'))[0];
  }));
  assert.equal(results.filter(code => code === 0).length, 1); assert.ok(results.every(code => [0, 2].includes(code)));
  assert.equal(readEscalations(f.dir).records.length, 1); assert.equal(existsSync(lock), false);
});
test('orch-tail retains lowercase full git SHAs while redacting adjacent secret-shaped strings', async t => {
  const { redactSecrets, containsSecret } = await import('../src/secret-redaction.mjs');
  const { safeAttributes } = await import('../src/telemetry.mjs');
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
  assert.equal(new VoiceInbox({ stateDir: f.dir, now: () => f.now }).entries.get('v-1').answeredAtMs, answeredAtMs);
  assert.equal(await decision({ ...f.options, input }), 'deny');
  f.advance(300000); assert.equal(await decision({ ...f.options, input }), 'deny');
});
