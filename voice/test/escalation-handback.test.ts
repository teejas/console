import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { reserveEscalation, finishEscalation, recordEscalationHandback, escalationHandbackTiming } from '../src/secretary-escalations.ts';
import { recordHandback } from '../hooks/record-escalation-handback.ts';

const timing = escalationHandbackTiming as unknown as (dir: string, id: string, now: number, ttl?: number, handback?: number, createdAtMs?: number) => Record<string, number>;

test('successful result hook splits orch work from the return hop, without storing text or granting authority', t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'voice-handback-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { VOICE_STATE_DIR: dir };
  const input = { session_id: 'fake-orch-session', hook_event_name: 'PostToolUse', tool_name: 'SendMessage',
    tool_input: { to: '@secretary', message: '[voice-escalation-result:v-example] SYNTHETIC_PRIVATE_OUTCOME' } };
  assert.equal(recordHandback({ input, env, now: () => 1000 }), false);
  reserveEscalation(dir, 'v-example', 'tool-1', 1000);
  assert.equal(recordHandback({ input, env, now: () => 1100 }), false);
  finishEscalation(dir, 'v-example', 'tool-1', true, 1200);
  for (const patch of [{ agent_id: 'child' }, { hook_event_name: 'PostToolUseFailure' }, { hook_event_name: 'PreToolUse' },
    { tool_name: 'Bash' }, { tool_input: { to: 'other', message: input.tool_input.message } },
    { tool_input: { to: 'secretary', message: 'Quoted ' + input.tool_input.message } }]) {
    assert.equal(recordHandback({ input: { ...input, ...patch }, env, now: () => 6200 }), false);
  }
  assert.deepEqual(timing(dir, 'v-example', 6000), {});
  assert.equal(recordHandback({ input, env, now: () => 6200 }), true);
  assert.equal(recordHandback({ input, env, now: () => 7200 }), false);
  assert.deepEqual(timing(dir, 'v-example', 8700, undefined, undefined, 500), {
    orch_handback_ms: 5700, orch_work_ms: 5000, secretary_return_ms: 2500,
  });
  assert.deepEqual(timing(dir, 'v-example', 6199), {});
  assert.deepEqual(timing(dir, 'v-example', 1200 + 14_400_000), {});
  assert.equal(recordEscalationHandback(dir, 'v-example', 1200 + 14_400_000), false);
  assert.ok(!readFileSync(path.join(dir, 'secretary-escalations.json'), 'utf8').includes('SYNTHETIC_PRIVATE_OUTCOME'));
});

test('a server-observed direct handback can measure its queue delay without rewriting an earlier handback', t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'voice-direct-handback-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  reserveEscalation(dir, 'v-direct', 'tool-1', 1000); finishEscalation(dir, 'v-direct', 'tool-1', true, 1000);
  recordEscalationHandback(dir, 'v-direct', 2000);
  assert.deepEqual(timing(dir, 'v-direct', 3050, 14_400_000, 3000, 500), {
    orch_handback_ms: 2500, orch_work_ms: 2000, secretary_return_ms: 50,
  });
  assert.deepEqual(timing(dir, 'v-direct', 3050), {
    orch_work_ms: 1000, secretary_return_ms: 1050,
  });
  assert.deepEqual(timing(dir, 'v-direct', 3050, 14_400_000, 4000), {});
  assert.equal(timing(dir, 'v-direct', 3050, undefined, undefined, 2000).orch_handback_ms, 0);
  assert.equal(timing(dir, 'v-direct', 3050, undefined, undefined, Infinity).orch_handback_ms, undefined);
});
