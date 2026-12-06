import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { escalationReply } from '../bin/escalation-reply.ts';
import { escalationResultSchema } from '../src/escalation-result.ts';

const result = { id: 'v-fixture', message: 'Synthetic work completed.' };

test('direct result schema requires only a strict ID and bounded nonempty outcome text', () => {
  assert.deepEqual(escalationResultSchema.parse(result), result);
  for (const patch of [{ id: 'unknown' }, { id: 'v-fixture\n' }, { id: 'v-ghp_' + 'a'.repeat(30) }, { id: 'v-' + 'a'.repeat(128) }, { message: '' },
    { message: 'x'.repeat(1401) }, { message: 'Synthetic\0text' }, { terminalId: 'secretary' }, { update: true }]) {
    assert.equal(escalationResultSchema.safeParse({ ...result, ...patch }).success, false);
  }
});

test('escalation-reply sends only to authenticated loopback and returns fixed acceptance/rejection/failure outcomes', async () => {
  for (const [status, body, code, output] of [[200, { accepted: true }, 0, 'accepted'],
    [200, { accepted: true, duplicate: true }, 0, 'accepted'], [200, { accepted: false }, 1, 'escalation_reply_failed'],
    [409, { private: 'PRIVATE_BODY' }, 3, 'not_accepted'], [401, {}, 1, 'escalation_reply_failed'], [403, {}, 1, 'escalation_reply_failed'], [500, {}, 1, 'escalation_reply_failed']] as [number, unknown, number, string][]) {
    const answer = await escalationReply([result.id, result.message], { env: { PORT: '12345', VOICE_STATE_DIR: '/fixture/state' },
      loadToken: file => { assert.equal(file, '/fixture/state/hook-token'); return 'fixture-token'; },
      fetchImpl: async (url, init) => {
        assert.equal(url, 'http://127.0.0.1:12345/internal/escalation-result');
        assert.equal(init.headers.Authorization, 'Bearer fixture-token'); assert.equal(init.redirect, 'error');
        assert.ok(init.signal instanceof AbortSignal); assert.equal(init.method, 'POST');
        assert.deepEqual(JSON.parse(init.body), result); return Response.json(body, { status });
      } });
    assert.deepEqual(answer, { code, output });
    assert.doesNotMatch(JSON.stringify(answer), /PRIVATE_BODY|fixture-token|Synthetic/);
  }
});

test('invalid inputs, token/port failures, transport errors and malformed successes fail without echoing data', async () => {
  for (const args of [[], [result.id], [result.id, result.message, 'extra'], ['--unknown'], ['bad-id', result.message], [result.id, 'x'.repeat(1401)]]) {
    assert.equal((await escalationReply(args, { loadToken: () => assert.fail('invalid input read token'), fetchImpl: () => assert.fail('invalid input fetched') })).code, 1);
  }
  assert.equal((await escalationReply([result.id, result.message], { env: { PORT: '0' }, loadToken: () => assert.fail('invalid port read token') })).code, 1);
  assert.equal((await escalationReply([result.id, result.message], { loadToken: () => { throw new Error('PRIVATE_TOKEN_ERROR'); } })).output, 'escalation_reply_failed');
  for (const fetchImpl of [async () => { throw new Error('PRIVATE_TRANSPORT_ERROR'); }, async () => new Response('PRIVATE_BAD_JSON', { status: 200 })]) {
    assert.deepEqual(await escalationReply([result.id, result.message], { env: { PORT: '12345', VOICE_STATE_DIR: '/fixture/state' }, loadToken: () => 'fixture-token', fetchImpl }),
      { code: 1, output: 'escalation_reply_failed' });
  }
  const cli = spawnSync(process.execPath, ['voice/bin/escalation-reply.ts', '--unknown'], { encoding: 'utf8' });
  assert.equal(cli.status, 1); assert.equal(cli.stdout, ''); assert.equal(cli.stderr, 'escalation_reply_failed\n');
});


test('result text rejects canvas-forbidden controls and format characters before trimming', () => {
  for (const character of ['\u0085', '\u2028', '\u2029', '\u200b', '\u200d', '\u202e', '\u2066', '\ufeff', '\n', '\t']) {
    for (const message of [character + result.message, result.message + character, 'Synthetic' + character + 'outcome.']) {
      assert.equal(escalationResultSchema.safeParse({ ...result, message }).success, false);
    }
  }
  assert.equal(escalationResultSchema.parse({ ...result, message: '  Synthetic outcome.  ' }).message, 'Synthetic outcome.');
});
