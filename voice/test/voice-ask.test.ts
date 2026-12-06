import type { HookOptions, HookPostOptions } from '../hooks/types.d.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { questionsHash } from '../src/question-session.ts';
import { voiceAsk } from '../hooks/voice-ask.ts';

const hookPath = fileURLToPath(new URL('../hooks/voice-ask.ts', import.meta.url));
const questions = [{ question: 'Which color?', header: 'Color', multiSelect: false,
  options: [{ label: 'Blue', description: 'Cool' }, { label: 'Green', description: 'Natural' }] }];
const input = { hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion', tool_use_id: 'toolu_fixture',
  session_id: 'orch-session', tool_input: { questions } };
const identity = { terminalId: 'fixture-orch', interactivePid: 42, sessionId: input.session_id };
const opened = { ok: true, qid: 'q-12345678-1234-1234-1234-123456789abc', toolUseId: input.tool_use_id, questionsHash: questionsHash(questions) };
const answer = { ...opened, outcome: 'answered', answers: { 'Which color?': 'Green' } };
function fixture({ openPatch = {}, answerPatch = {} } = {}) {
  const posts: { route: string; body: Record<string, string>; options: HookPostOptions }[] = [];
  return { posts, input: structuredClone(input), env: {}, identityImpl: (async () => identity) as NonNullable<HookOptions['identityImpl']>,
    postImpl: async (route: string, body: unknown, options?: HookPostOptions) => { posts.push({ route, body, options } as typeof posts[number]);
      return posts.length === 1 ? { ...opened, ...openPatch } : { ...answer, ...answerPatch }; } };
}

test('hook uses the documented allow plus updatedInput.answers shape and binds both requests', async () => {
  const f = fixture(), output = await voiceAsk(f);
  assert.deepEqual(output, { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow',
    updatedInput: { questions, answers: answer.answers } } });
  assert.deepEqual(f.posts.map(p => p.route), ['question', `question/${opened.qid}/wait`]);
  for (const post of f.posts) {
    assert.equal(post.body.toolName, 'AskUserQuestion'); assert.equal(post.body.toolUseId, input.tool_use_id);
    assert.equal(post.body.questionsHash, questionsHash(questions)); assert.equal(post.body.sessionId, identity.sessionId);
    assert.equal(post.options.basePath, '/internal/'); assert.equal(post.options.signal!.aborted, false);
  }
  assert.equal(f.posts[0].options.timeoutMs, 1500); assert.equal(f.posts[1].options.timeoutMs, 77000);
});

test('permission, trust, subagent, missing tool ID, multi-question and multi-select inputs never post', async () => {
  for (const patch of [{ hook_event_name: 'PermissionRequest' }, { tool_name: 'Bash' }, { tool_name: 'ExitPlanMode' },
    { tool_name: 'Trust' }, { agent_id: '' }, { tool_use_id: '' }, { session_id: '' },
    { tool_input: { questions: [questions[0], questions[0]] } }, { tool_input: { questions: [{ ...questions[0], multiSelect: true }] } },
    { tool_input: { questions, answers: {} } }]) {
    const f = fixture(); f.input = { ...f.input, ...patch };
    assert.equal(await voiceAsk(f), null); assert.equal(f.posts.length, 0);
  }
});

test('unverified identity, no voice session, transport failures and expired hooks emit nothing', async () => {
  const noIdentity = fixture(); noIdentity.identityImpl = async () => null;
  assert.equal(await voiceAsk(noIdentity), null); assert.equal(noIdentity.posts.length, 0);
  const noSession = fixture({ openPatch: { ok: false } }); assert.equal(await voiceAsk(noSession), null); assert.equal(noSession.posts.length, 1);
  const thrown = fixture(); thrown.postImpl = async () => { throw new Error('offline'); };
  assert.equal(await voiceAsk(thrown), null);
  const controller = new AbortController(); controller.abort();
  assert.equal(await voiceAsk({ ...fixture(), signal: controller.signal }), null);
});

test('hook refuses stale, forged, unsupported and timed-out answer results', async () => {
  for (const patch of [{ toolUseId: 'other' }, { questionsHash: '0'.repeat(64) }, { qid: 'q-wrong' }, { outcome: 'timeout' },
    { ok: false }, { answers: null }, { answers: { 'Which color?': 'Other' } },
    { answers: { 'Which color?': 'Green', injected: 'Blue' } }, { answers: { wrong: 'Green' } }]) {
    assert.equal(await voiceAsk(fixture({ answerPatch: patch })), null);
  }
  for (const patch of [{ toolUseId: 'other' }, { questionsHash: '0'.repeat(64) }, { qid: '../../other' }, { qid: null }]) {
    const f = fixture({ openPatch: patch }); assert.equal(await voiceAsk(f), null); assert.equal(f.posts.length, 1);
  }
  const f = fixture(); const post = f.postImpl;
  f.postImpl = async (...args) => { const result = await post(...args); if (f.posts.length === 2) f.input.tool_input.questions[0].question = 'Changed'; return result; };
  assert.equal(await voiceAsk(f), null);
});

test('CLI fails quietly for malformed, unsupported, oversized or subagent input', () => {
  for (const stdin of ['not json', JSON.stringify({ ...input, agent_id: 'worker' }), JSON.stringify({ ...input, tool_name: 'Bash' }), 'x'.repeat(1024*1024+1)]) {
    const result = spawnSync(process.execPath, [hookPath], { input: stdin, encoding: 'utf8', env: { PATH: process.env.PATH } });
    assert.equal(result.status, 0); assert.equal(result.stdout, ''); assert.equal(result.stderr, '');
  }
});
