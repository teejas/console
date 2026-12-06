import type { TestContext } from 'node:test';
import type { HookRequestInit } from '../hooks/types.d.ts';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { stopVoiceReply } from '../hooks/stop-voice-reply.ts';

const identity = { terminalId: 'fake-secretary', sessionId: 'fake-session', interactivePid: process.pid };
function fixture(t: TestContext) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'voice-intent-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, 'hook-token'), 'fixture-hook-token', { mode: 0o600 });
  const posts: { url: string; body: { reply: { escalationIntended?: boolean; spokenText: string; message: string }; updates: unknown[] } }[] = [];
  return { posts, options: { env: { VOICE_STATE_DIR: dir, PORT: '12345', VOICE_ORCH_TERMINAL: 'secretary' },
    identityImpl: async () => identity, fetchImpl: async (url: string, init: HookRequestInit) => {
      posts.push({ url, body: JSON.parse(init.body) }); return Response.json({ ok: true });
    } } };
}
const input = (last_assistant_message: string) => ({ session_id: identity.sessionId, hook_event_name: 'Stop', stop_hook_active: true, last_assistant_message });

test('an explicit matching line-two escalation marker travels as intent metadata and never as speech', async t => {
  const f = fixture(t);
  assert.equal(await stopVoiceReply({ ...f.options, input: input('[voice-reply:v-1] Sent.\n[voice-escalated:v-1]\n\nTyped details.') }), true);
  const reply = f.posts.find(post => post.url.endsWith('/stop'))!.body.reply;
  assert.equal(reply.escalationIntended, true); assert.equal(reply.spokenText, 'Sent.');
  assert.equal(reply.message, 'Sent.\n\nTyped details.');
  assert.ok(!JSON.stringify(f.posts).includes('[voice-escalated:'));
});

test('handoff prose, wrong IDs, wrong placement and quoted tags do not imply an escalation', async t => {
  const f = fixture(t);
  for (const message of ['[voice-reply:v-1] I sent that to orch.', '[voice-reply:v-1] Sent.\n[voice-escalated:v-other]',
    '[voice-reply:v-1] Sent.\n\n[voice-escalated:v-1]', '[voice-reply:v-1] Sent.\n> [voice-escalated:v-1]']) {
    f.posts.length = 0; await stopVoiceReply({ ...f.options, input: input(message) });
    assert.equal(f.posts.find(post => post.url.endsWith('/stop'))!.body.reply.escalationIntended, undefined);
  }
});

test('the escalation marker preserves a primary reply alongside legacy update rows', async t => {
  const f = fixture(t);
  await stopVoiceReply({ ...f.options, input: input('[voice-reply:v-1] Sent.\n[voice-escalated:v-1]\n[voice-update:v-old] Codex finished the synthetic fix.') });
  const body = f.posts.find(post => post.url.endsWith('/stop'))!.body;
  assert.equal(body.reply.spokenText, 'Sent.'); assert.equal(body.reply.escalationIntended, true);
  assert.deepEqual(body.updates, [{ id: 'v-old', message: 'Codex finished the synthetic fix.' }]);
});
