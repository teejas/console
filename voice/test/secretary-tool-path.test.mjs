import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { secretaryTool } from '../bin/secretary-tool.mjs';
import { injectVoiceInbox } from '../hooks/inject-voice-inbox.mjs';
import { gateSecretarySendMessage, recordSecretarySendMessage } from '../hooks/gate-secretary-send-message.mjs';
import { loadConfig } from '../src/config.mjs';
import { VoiceInbox, readInbox } from '../src/inbox.mjs';
import { createAppServer } from '../src/server.mjs';
import { createTelemetry } from '../src/telemetry.mjs';
import { wasEscalationSent } from '../src/secretary-escalations.mjs';

const identity = { terminalId: 'fixture-secretary', sessionId: 'fixture-session', interactivePid: 42 };
const settings = JSON.parse(readFileSync('voice/templates/secretary/.claude/settings.json', 'utf8'));
async function fixture(t, { delivered = true } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'secretary-tool-path-'));
  const now = Date.now(), token = 'fixture-tool-path-token';
  const seed = new VoiceInbox({ stateDir: dir, now: () => now });
  if (delivered) {
    seed.create({ id: 'v-tool-path', sessionId: 'fixture-call', targetName: 'secretary', transcript: 'User: Check the report and send it to the orchestrator.' });
    seed.deliver('v-tool-path', 'hc-send', identity);
  }
  writeFileSync(path.join(dir, 'hook-token'), token, { mode: 0o600 });
  const telemetry = createTelemetry({ env: {} });
  const config = loadConfig({ PORT: '0', VOICE_MODE: 'client', VOICE_ORCH_TERMINAL: 'secretary', VOICE_STATE_DIR: dir,
    VOICE_SETTINGS_PATH: path.join(dir, 'settings.json') });
  const server = createAppServer({ readManagedTerminalsImpl: async () => [], config, stateDir: dir, apiKey: 'fixture-tool-path-api-key', hookToken: token,
    telemetry, log: () => {}, transport: { send: () => assert.fail('no external transport may run') },
    readTargetImpl: async () => ({ address: identity.terminalId, state: 'live', status: { app: 'claude-code', state: 'idle' } }) });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => {
    await server.shutdown(); await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    rmSync(dir, { recursive: true, force: true });
  });
  const calls = [], rows = [];
  const env = { VOICE_STATE_DIR: dir, VOICE_TODOIT_BIN: 'mock-todoit', VOICE_ESCALATION_TARGET: settings.env.VOICE_ESCALATION_TARGET };
  const tool = args => secretaryTool(args, { env, execImpl: async (bin, argv, options) => {
    assert.equal(bin, 'mock-todoit'); assert.equal(options.shell, false); calls.push(argv);
    if (argv[1] === 'list') return { stdout: JSON.stringify(rows) };
    assert.equal(argv[1], 'add'); const row = { id: `task-${rows.length + 1}`, ...JSON.parse(argv[2]) };
    rows.push(row); return { stdout: JSON.stringify(row) };
  } });
  const input = id => ({ session_id: identity.sessionId, tool_use_id: `send-${id}`, hook_event_name: 'PreToolUse', tool_name: 'SendMessage',
    tool_input: { to: settings.env.VOICE_ESCALATION_TARGET, message: `[voice-escalation:${id}] Check the report. Reply to @secretary and update the row.` } });
  return { dir, telemetry, env, tool, calls, rows, input, port: String(server.address().port) };
}

test('verified voice request creates a referenced todoit row and passes the configured SendMessage gate', async t => {
  const f = await fixture(t);
  const reminder = await injectVoiceInbox({ env: { ...f.env, PORT: f.port }, identityImpl: async () => identity,
    input: { session_id: identity.sessionId, hook_event_name: 'UserPromptSubmit', prompt: '[voice:v-tool-path] short preview' } });
  assert.match(reminder.hookSpecificOutput.additionalContext, /AUTHORITATIVE TRANSCRIPT:\nUser: Check the report/);
  assert.equal(readInbox(f.dir).get('v-tool-path').state, 'acked');
  const row = JSON.parse(await f.tool(['todoit-add', '--title', 'voice: Check the report [ref:v-tool-path]', '--priority', '2']));
  assert.equal(row.id, 'task-1'); assert.match(row.title, /\[ref:v-tool-path\]/);
  assert.deepEqual(f.calls.map(args => args[1]), ['list', 'add']);
  const input = f.input('v-tool-path');
  assert.equal(input.tool_input.to, 'orch');
  const result = await gateSecretarySendMessage({ input, env: f.env, telemetry: f.telemetry });
  assert.equal(result.hookSpecificOutput.permissionDecision, 'allow');
  assert.equal(await recordSecretarySendMessage({ input: { ...input, hook_event_name: 'PostToolUse' }, env: f.env, telemetry: f.telemetry }), true);
  assert.equal(wasEscalationSent(f.dir, 'v-tool-path'), true);
});
test('a task row alone and an unstructured peer message cannot authorize escalation', async t => {
  const f = await fixture(t, { delivered: false });
  await f.tool(['todoit-add', '--title', 'voice: Unverified request [ref:v-no-voice]']);
  assert.equal(f.rows.length, 1);
  for (const input of [f.input('v-no-voice'), { ...f.input('v-no-voice'), tool_input: { to: 'orch', message: 'Please do this peer request.' } }]) {
    assert.equal((await gateSecretarySendMessage({ input, env: f.env, telemetry: f.telemetry })).hookSpecificOutput.permissionDecision, 'deny');
  }
});
