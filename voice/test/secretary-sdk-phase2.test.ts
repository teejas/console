import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { startReceiver } from '../../observability/monitoring-coverage.ts';
import { VoiceInbox } from '../src/inbox.mjs';
import { closeHookTelemetry } from '../src/hook-telemetry.ts';

test('secretary hook CLI flushes its policy log before SDK shutdown and exits fail closed', async t => {
  const sink = await startReceiver(); t.after(() => sink.close());
  const child = spawn(process.execPath, ['voice/hooks/gate-secretary-send-message.ts'], {
    env: { ...process.env, OTEL_EXPORTER_OTLP_ENDPOINT: sink.endpoint }, stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '', stderr = ''; child.stdout.on('data', chunk => stdout += chunk); child.stderr.on('data', chunk => stderr += chunk);
  child.stdin.end('{}'); const [code] = await once(child, 'close');
  assert.equal(code, 2, stderr); assert.equal(JSON.parse(stdout).hookSpecificOutput.permissionDecision, 'deny');
  assert.ok(sink.received.some(record => record.type === 'log' && record.name === 'secretary.message_policy'));
});
test('a successful gate flushes stale-lock recovery metrics and policy logs from the SDK', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'secretary-sdk-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const inbox = new VoiceInbox({ stateDir: dir });
  const identity = { sessionId: 'secretary-session', terminalId: 'secretary-terminal', interactivePid: process.pid };
  inbox.create({ id: 'v-sdk', sessionId: 'call', targetName: 'secretary', transcript: 'Fixture request.' });
  inbox.deliver('v-sdk', 'session-socket', identity); inbox.ack('v-sdk', identity);
  const crashed = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { acquireEscalationLock } from './voice/src/secretary-escalations.mjs';
    acquireEscalationLock(process.env.VOICE_STATE_DIR); process.exit(0);
  `], { env: { ...process.env, VOICE_STATE_DIR: dir, OTEL_EXPORTER_OTLP_ENDPOINT: '' } });
  assert.equal(crashed.status, 0);
  const lock = path.join(dir, 'secretary-escalations.lock'), file = path.join(lock, readdirSync(lock)[0]);
  const owner = JSON.parse(readFileSync(file, 'utf8')); owner.acquiredAtMs -= 31001; writeFileSync(file, JSON.stringify(owner));
  const old = new Date(Date.now() - 31001); utimesSync(lock, old, old);
  const sink = await startReceiver(); t.after(() => sink.close());
  const child = spawn(process.execPath, ['voice/hooks/gate-secretary-send-message.ts'], {
    env: { ...process.env, VOICE_STATE_DIR: dir, OTEL_EXPORTER_OTLP_ENDPOINT: sink.endpoint }, stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '', stderr = ''; child.stdout.on('data', chunk => stdout += chunk); child.stderr.on('data', chunk => stderr += chunk);
  child.stdin.end(JSON.stringify({ session_id: identity.sessionId, hook_event_name: 'PreToolUse', tool_name: 'SendMessage', tool_use_id: 'sdk-tool',
    tool_input: { to: 'orch', message: '[voice-escalation:v-sdk] Fixture request.' } }));
  const [code] = await once(child, 'close'); assert.equal(code, 0, stderr); assert.equal(JSON.parse(stdout).hookSpecificOutput.permissionDecision, 'allow');
  assert.ok(sink.received.some(record => record.type === 'counter' && record.name === 'voice_secretary_escalation_lock_recovered'));
  assert.ok(sink.received.some(record => record.type === 'log' && record.name === 'secretary.escalation_lock_recovered'));
  assert.ok(!JSON.stringify(sink.received).includes(dir));
});
test('hook drain keeps exporter failures from changing policy and still closes the SDK', async () => {
  const calls: [string, number | undefined][] = [];
  await closeHookTelemetry({ flush: async options => { calls.push(['flush', options!.timeoutMs]); throw new Error('fixture exporter failure'); },
    close: async options => { calls.push(['close', options!.timeoutMs]); throw new Error('fixture shutdown failure'); } });
  assert.deepEqual(calls, [['flush', 200], ['close', 200]]);
});
