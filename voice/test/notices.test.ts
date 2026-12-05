import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import {
  VoiceNotices,
  noticeSchema,
  type EnqueuedNoticeInput,
  type Notice,
  type NoticeSessionLike,
} from '../src/notices.ts';
import { notify } from '../bin/notify.mjs';
import { createTelemetry } from '../src/telemetry.mjs';
import { startReceiver } from '../../observability/monitoring-coverage.mjs';

const notice: Notice = { key: 'task-review', text: 'A task needs a decision.', priority: 'normal' };
test('notice admission dedupes for two minutes, limits six per rolling minute, and never charges failed sessions', () => {
  let ts = 0;
  let current: NoticeSessionLike | null = null;
  const calls: EnqueuedNoticeInput[] = [];
  const n = new VoiceNotices({ getSession: () => current, now: () => ts });
  assert.equal(n.route(notice).status, 409);
  current = { started: true, bridge: { enqueueNotice: value => { calls.push(value); return true; } } };
  assert.equal(n.route(notice).body.outcome, 'queued'); assert.equal(n.route(notice).body.outcome, 'duplicate');
  for (let i = 1; i < 6; i++) assert.equal(n.route({ ...notice, key: `other-${i}` }).status, 200);
  assert.equal(n.route({ ...notice, key: 'seventh' }).status, 429); assert.equal(calls.length, 6);
  ts = 60000; assert.equal(n.route(notice).body.outcome, 'duplicate'); assert.equal(n.route({ ...notice, key: 'seventh' }).status, 200);
  ts = 120000; assert.equal(n.route(notice).body.outcome, 'queued');
  for (const state of [{ closing: true }, { ended: true }, { started: false }, { bridge: { closed: true } }, { bridge: { enqueueNotice: () => false } }]) {
    const previous: NoticeSessionLike = current; current = { ...current, ...state };
    assert.equal(n.route({ ...notice, key: 'failed' }).status, 409); current = previous;
  }
  assert.equal(n.route({ ...notice, key: 'failed' }).status, 200);
});
test('notice schema rejects unknown fields, unsafe keys, orch-dialog nagging, controls and oversized text', () => {
  assert.ok(noticeSchema.safeParse(notice).success);
  for (const patch of [{ extra: 'x' }, { text: '' }, { text: 'x'.repeat(301) }, { text: 'line\nbreak' }, { key: '../path' },
    { key: 'orch_blocked:incident' }, { key: 'orch_blocked_pending:task' }, { key: 'orchestrator.blocked' }, { key: 'ghp_' + 'a'.repeat(30) }, { priority: 'now' }]) {
    assert.equal(noticeSchema.safeParse({ ...notice, ...patch }).success, false);
  }
});
test('notify uses only loopback, private hook token, bounded fetch and fixed exit outcomes', async () => {
  for (const [status, code] of [[200, 0], [409, 3], [429, 1], [401, 1], [500, 1]]) {
    const result = await notify(['--key', notice.key, '--urgent', notice.text], { env: { PORT: '12345', VOICE_STATE_DIR: '/fixture/state' },
      loadToken: (file: string) => { assert.equal(file, '/fixture/state/hook-token'); return 'fixture-token'; },
      fetchImpl: async (url: string | URL | Request, init?: RequestInit) => {
        const headers = init?.headers as Record<string, string>;
        assert.equal(url, 'http://127.0.0.1:12345/internal/notice'); assert.equal(init?.redirect, 'error'); assert.ok(init?.signal);
        assert.equal(headers.Authorization, 'Bearer fixture-token');
        assert.deepEqual(JSON.parse(String(init?.body)), { ...notice, priority: 'urgent' }); return new Response('private upstream body', { status });
      } });
    assert.equal(result.code, code); assert.doesNotMatch(result.output, /private|fixture-token/);
  }
  for (const args of [[], ['--key', 'k', 'one', 'two'], ['--unknown'], ['--key', 'k', 'x'.repeat(301)]]) {
    assert.equal((await notify(args, { fetchImpl: () => assert.fail('invalid input fetched') })).code, 1);
  }
  assert.equal((await notify(['--key', 'k', 'text'], { env: { PORT: '0' }, loadToken: () => assert.fail('invalid port read token') })).code, 1);
  assert.equal((await notify(['--key', 'k', 'text'], { loadToken: () => { throw new Error('secret'); } })).code, 1);
  const cli = spawnSync(process.execPath, ['voice/bin/notify.mjs', '--unknown'], { encoding: 'utf8' }); assert.equal(cli.status, 1); assert.equal(cli.stderr, 'notice_failed\n');
});
test('notice telemetry exports only allowed metadata and never notice text', async () => {
  const receiver = await startReceiver(), telemetry = createTelemetry({ env: { OTEL_EXPORTER_OTLP_ENDPOINT: receiver.endpoint } });
  try {
    const n = new VoiceNotices({ getSession: () => ({ id: 'live-progress', started: true, bridge: { enqueueNotice: () => true } }), telemetry,
      isEscalationActive: () => true });
    n.route({ ...notice, text: 'private commentary words never exported' });
    n.route({ key: 'prog-v-private-1', text: 'private progress words never exported', priority: 'normal' });
    await telemetry.flush();
    const record = receiver.received.find((item: { name?: string }) => item.name === 'voice.notice'); assert.ok(record);
    const keys = (record.record as { attributes: Array<{ key: string }> }).attributes.map(item => item.key);
    assert.deepEqual(keys.sort(), ['event.name', 'notice.key', 'notice.outcome', 'notice.priority']);
    assert.ok(!JSON.stringify(receiver.received).includes('private commentary words'));
    assert.ok(!JSON.stringify(receiver.received).includes('private progress words'));
  } finally { await telemetry.close(); await receiver.close(); }
});

test('progress notices require an active escalation, cool down for 12 seconds and cap at three beyond dedupe expiry', () => {
  let ts = 0, active = true;
  const calls: EnqueuedNoticeInput[] = [], dropped: string[] = [];
  const current: NoticeSessionLike = { id: 'live-progress', started: true, bridge: {
    enqueueNotice: value => { calls.push(value); return true; }, dropNoticesForRequest: id => dropped.push(id),
  } };
  const n = new VoiceNotices({ getSession: () => current, now: () => ts,
    isEscalationActive: id => active && id === 'v-progress' });
  const progress = (index: number): Notice => ({ key: `prog-v-progress-${index}`, text: 'Codex started reviewing the synthetic branch.', priority: 'normal' });
  assert.equal(n.route({ ...progress(1), key: 'prog-v-unknown-1' }).status, 400);
  assert.equal(n.route(progress(1)).body.outcome, 'queued');
  assert.equal(n.route(progress(1)).body.outcome, 'duplicate');
  ts = 11_999;
  const limited = n.route(progress(2));
  assert.equal(limited.status, 429); assert.equal(limited.body.outcome, 'progress_cooldown'); assert.equal(limited.retryAfterSeconds, 1);
  ts = 12_000; assert.equal(n.route(progress(2)).status, 200);
  ts = 24_000; assert.equal(n.route(progress(3)).status, 200);
  ts = 120_001;
  assert.equal(n.route(progress(1)).body.outcome, 'progress_limited'); assert.equal(calls.length, 3);
  assert.ok(calls.every(call => call.requestId === 'v-progress' && call.key === 'progress:v-progress'
    && call.progress === true && call.priority === 'normal' && call.staleMs === 12_000));
  active = false; n.complete('v-progress');
  assert.deepEqual(dropped, ['v-progress']); assert.equal(n.route(progress(1)).status, 400);
});

test('progress cannot be urgent or use an unbounded stage key, and failed queue admission consumes no allowance', () => {
  for (const patch of [{ key: 'prog-v-test-4' }, { key: 'prog-v-test-anything' }, { key: 'prog-unknown-1' },
    { key: 'prog-v-test-1', priority: 'urgent' }]) assert.equal(noticeSchema.safeParse({ ...notice, ...patch }).success, false);
  let enqueue = false;
  const n = new VoiceNotices({ getSession: () => ({ id: 'live-progress', started: true, bridge: { enqueueNotice: () => enqueue } }),
    now: () => 0, isEscalationActive: () => true });
  const progress: Notice = { key: 'prog-v-test-1', text: 'Synthetic progress.', priority: 'normal' };
  assert.equal(n.route(progress).status, 409); enqueue = true;
  assert.equal(n.route(progress).body.outcome, 'queued');
});
