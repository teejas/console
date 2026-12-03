import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appendFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { probeSource, runCanary } from '../scripts/canary-socket.mjs';
test('operator canary runs every phase with mocked hc/socket and always cleans its disposable session', async () => {
  let eventsFile, name, calls = [], paused = false;
  const record = value => appendFileSync(eventsFile, JSON.stringify(value) + '\n');
  const result = await runCanary({
    execImpl: async (bin, args, options) => {
      calls.push(args); assert.equal(bin, 'hc'); assert.equal(options.shell, false);
      if (args[0] === 'run') {
        const settings = JSON.parse(args.at(-1)); eventsFile = settings.env.CANARY_EVENTS;
        name = args[args.indexOf('--name') + 1]; assert.match(name, /^socket-canary-/);
        assert.equal(settings.model, 'claude-sonnet-5-5'); assert.equal(settings.effortLevel, 'medium');
        assert.equal(args[args.indexOf('--effort') + 1], 'medium');
        writeFileSync(`${eventsFile}.socket`, '/fake/socket');
        // Make the first wait exercise the injected bounded sleep.
      }
      return { stdout: '{}' };
    },
    sleep: async () => { if (!paused) { paused = true; record({ hook_event_name: 'SessionStart', session_id: 'canary-session' }); } },
    sendImpl: async (socketPath, text) => {
      assert.equal(socketPath, '/fake/socket'); record({ hook_event_name: 'UserPromptSubmit', prompt: text });
      if (/CANARY_WORK:|CANARY_LAST_TOOL:|CANARY_BLOCK_SETUP:/.test(text)) {
        record({ hook_event_name: 'PreToolUse', tool_name: 'Bash' }); record({ hook_event_name: 'PostToolUse' });
      }
      if (text.startsWith('CANARY_MESSAGE:')) record({ hook_event_name: 'PreToolUse', tool_name: 'SendMessage', tool_input: { to: name, message: 'canary' } });
      if (text.startsWith('CANARY_MID:')) record({ hook_event_name: 'Stop' });
      if (!text.startsWith('CANARY_BLOCK:')) record({ hook_event_name: 'Stop', last_assistant_message: 'safe canary response' });
    },
  });
  assert.equal(result.ok, true); assert.equal(result.probes.length, 5); assert.deepEqual(calls.at(-1), ['kill', name]);
  assert.ok(calls.every(args => !args.includes('front') && !args.includes('orch')));
});
test('canary times out safely and kills only the disposable session; startup failures clean without kill', async () => {
  for (const startupFails of [false, true]) {
    let now = 0; const calls = [];
    await assert.rejects(runCanary({ now: () => now, timeoutMs: 1, sleep: async () => { now += 10; },
      execImpl: async (_bin, args) => { calls.push(args); if (startupFails) throw new Error('mock startup failure'); return { stdout: '{}' }; },
    }), startupFails ? /startup failure/ : /canary_timeout/);
    assert.equal(calls.length, startupFails ? 1 : 2);
    if (!startupFails) assert.equal(calls[1][0], 'kill');
  }
});
test('probe actually blocks stale queued prompts and denies all peer sends while recording their shape', t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'probe-test-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const events = path.join(dir, 'events');
  for (const input of [{ hook_event_name: 'SessionStart' }, { hook_event_name: 'UserPromptSubmit', prompt: 'CANARY_BLOCK' },
    { hook_event_name: 'PreToolUse', tool_name: 'SendMessage', tool_input: { to: 'disposable' } }]) {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', probeSource], {
      env: { ...process.env, CANARY_EVENTS: events, CLAUDE_CODE_MESSAGING_SOCKET: '/fake/socket' }, input: JSON.stringify(input), encoding: 'utf8' });
    assert.equal(result.status, 0);
    if (input.hook_event_name === 'UserPromptSubmit') assert.equal(JSON.parse(result.stdout).decision, 'block');
    if (input.hook_event_name === 'PreToolUse') assert.equal(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision, 'deny');
  }
  const help = spawnSync(process.execPath, ['voice/scripts/canary-socket.mjs', '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0); assert.match(help.stdout, /Operator-only/);
});
