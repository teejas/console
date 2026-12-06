import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadConfig } from '../src/config.mjs';
import { attachSideband, buildSessionPayload, createLiveWebRTCSession, InvalidSessionInput, UpstreamError } from '../src/openai-live.mjs';
import { buildM4aInstructions } from '../src/prompts.ts';

const apiKey = 'obviously-fake-test-key-not-a-credential';
const config = loadConfig({});
const offer = 'v=0\r\ns=fake-offer\r\n';
const answer = 'v=0\r\ns=fake-answer\r\n';

test('responses payload uses GPT-Live, WebRTC and hosted web search', () => {
  const payload = buildSessionPayload({ mode: 'responses', sdp: offer, config });
  assert.equal(payload.session.model, 'gpt-live-1.1');
  assert.deepEqual(payload.session.audio, { output: { voice: 'meridian' } });
  assert.deepEqual(payload.transport, { type: 'webrtc', sdp: offer });
  assert.equal(payload.session.delegation.type, 'responses');
  assert.equal(payload.session.delegation.responses.model, 'gpt-6-luna');
  assert.deepEqual(payload.session.delegation.responses.tools, [{ type: 'web_search' }]);
  assert.equal(payload.session.delegation.responses.tool_choice, 'auto');
  assert.ok(payload.session.delegation.responses.instructions.length);
  assert.equal(payload.session.client, undefined);
  assert.ok(!JSON.stringify(payload).includes('audio.format'));
});

test('client payload is prepared with restricted data-channel events', () => {
  const payload = buildSessionPayload({ mode: 'client', sdp: offer, config });
  assert.deepEqual(payload.session.delegation, { type: 'client' });
  assert.deepEqual(payload.session.client, { data_channel: { allowed_client_events: [
    'session.close', 'session.input_audio.mute', 'session.input_audio.unmute',
  ] } });
});

test('prompt includes backchannel, immediate interruption and grounded delegation policies', () => {
  const instructions = buildM4aInstructions();
  for (const section of ['Backchannel policy', 'Interruption policy', 'Delegation policy']) {
    assert.ok(instructions.includes(section));
  }
  assert.ok(instructions.includes('Stop speaking immediately'));
  assert.ok(instructions.includes('web_search'));
  assert.ok(!instructions.includes('<|SpawnThinking|>'));
});

test('session broker sends exact authenticated endpoint and strips private response fields', async () => {
  let calls = 0;
  const result = await createLiveWebRTCSession({ apiKey, mode: 'responses', sdp: offer, config,
    fetchImpl: async (url, options) => {
      calls++;
      assert.equal(url, 'https://api.openai.com/v1/live/sessions');
      assert.equal(options.method, 'POST');
      assert.deepEqual(options.headers, { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' });
      assert.ok(options.signal instanceof AbortSignal);
      assert.deepEqual(JSON.parse(options.body), buildSessionPayload({ mode: 'responses', sdp: offer, config }));
      return new Response(JSON.stringify({ session: { id: 'live_fake', private_field: apiKey },
        transport: { type: 'webrtc', sdp: answer }, headers: { authorization: apiKey } }), { status: 201 });
    } });
  assert.equal(calls, 1);
  assert.deepEqual(result, { session: { id: 'live_fake' }, transport: { type: 'webrtc', sdp: answer } });
  assert.ok(!JSON.stringify(result).includes(apiKey));
});

test('invalid SDP and mode are rejected before fetch', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; throw new Error('must not call fetch'); };
  for (const sdp of [undefined, null, '', ' ', {}, 'not-an-offer']) {
    await assert.rejects(createLiveWebRTCSession({ apiKey, mode: 'responses', sdp, config, fetchImpl }), InvalidSessionInput);
  }
  await assert.rejects(createLiveWebRTCSession({ apiKey, mode: 'bad', sdp: offer, config, fetchImpl }), InvalidSessionInput);
  assert.equal(calls, 0);
});

for (const status of [401, 500]) {
  test(`upstream ${status} never leaks body or headers`, async () => {
    await assert.rejects(createLiveWebRTCSession({ apiKey, mode: 'responses', sdp: offer, config,
      fetchImpl: async () => new Response(`secret material: ${apiKey}`, { status, headers: { authorization: apiKey } }),
    }), error => {
      assert.ok(error instanceof UpstreamError);
      assert.equal(error.status, status);
      assert.ok(!error.message.includes(apiKey));
      assert.ok(!JSON.stringify(error).includes(apiKey));
      return true;
    });
  });
}

for (const name of ['TimeoutError', 'AbortError', 'TypeError', 'SyntaxError']) {
  test(`upstream ${name} is sanitized`, async () => {
    await assert.rejects(createLiveWebRTCSession({ apiKey, mode: 'responses', sdp: offer, config,
      fetchImpl: async () => { const error = new Error(apiKey); error.name = name; throw error; },
    }), error => {
      assert.ok(error instanceof UpstreamError);
      assert.equal(error.status, ['TimeoutError', 'AbortError'].includes(name) ? 504 : 502);
      assert.ok(!error.message.includes(apiKey));
      assert.ok(!JSON.stringify(error).includes(apiKey));
      return true;
    });
  });
}

test('malformed and reflected-secret success responses are rejected safely', async () => {
  for (const result of [{}, null, { session: { id: 'live_fake' }, transport: { sdp: '' } },
    { session: { id: 'live_fake' }, transport: { sdp: `v=0${apiKey}` } }]) {
    await assert.rejects(createLiveWebRTCSession({ apiKey, mode: 'responses', sdp: offer, config,
      fetchImpl: async () => new Response(JSON.stringify(result), { status: 200 }),
    }), error => error instanceof UpstreamError && !JSON.stringify(error).includes(apiKey));
  }
});

test('upstream errors retain only safe diagnosis fields and discard error.message', async () => {
  await assert.rejects(createLiveWebRTCSession({ apiKey, mode: 'responses', sdp: offer, config,
    fetchImpl: async () => new Response(JSON.stringify({ error: { code: 'invalid_api_key', type: 'authentication_error', message: apiKey } }),
      { status: 401, headers: { 'x-request-id': 'req_fake_123' } }),
  }), error => {
    assert.equal(error.upstreamStatus, 401);
    assert.equal(error.upstreamCode, 'invalid_api_key');
    assert.equal(error.type, 'authentication_error');
    assert.equal(error.requestId, 'req_fake_123');
    assert.ok(!JSON.stringify(error).includes(apiKey));
    assert.ok(!error.message.includes(apiKey));
    return true;
  });
});

test('unsafe or reflected-secret error metadata is omitted', async () => {
  for (const field of [apiKey, 'contains space', 'x'.repeat(65), { code: 'invalid' }]) {
    await assert.rejects(createLiveWebRTCSession({ apiKey, mode: 'responses', sdp: offer, config,
      fetchImpl: async () => new Response(JSON.stringify({ error: { code: field, type: field, message: apiKey } }),
        { status: 401, headers: { 'x-request-id': apiKey } }),
    }), error => {
      assert.equal(error.upstreamStatus, 401);
      assert.equal(error.upstreamCode, undefined);
      assert.equal(error.type, undefined);
      assert.equal(error.requestId, undefined);
      assert.ok(!JSON.stringify(error).includes(apiKey));
      return true;
    });
  }
});

test('client instructions name the real Orchestrator capabilities and forbid invented state', () => {
  const payload = buildSessionPayload({ mode: 'client', sdp: offer, config });
  assert.match(payload.session.instructions, /personal Orchestrator/);
  assert.match(payload.session.instructions, /todoit/);
  assert.match(payload.session.instructions, /Never invent ranks/);
  assert.match(payload.session.instructions, /delegate the correction immediately/);
});

test('sideband filters reflected audio, deduplicates events and gates close on session.started', async () => {
  let socket; const events = [], sent = [];
  class MockWebSocket extends EventTarget {
    readyState = 0;
    constructor(url, options) {
      super(); socket = this;
      assert.equal(url, 'wss://api.openai.com/v1/live/sessions/live_test/attach');
      assert.equal(options.headers.Authorization, `Bearer ${apiKey}`);
    }
    send(value) { sent.push(JSON.parse(value)); }
    close() { this.readyState = 3; this.dispatchEvent(Object.assign(new Event('close'), { code: 1000 })); }
    message(event) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(event) })); }
  }
  const sideband = attachSideband({ sessionId: 'live_test', apiKey, WebSocketImpl: MockWebSocket,
    onEvent: event => events.push(event) });
  assert.equal(sideband.requestClose(), false); assert.equal(sent.length, 0);
  socket.readyState = 1; socket.dispatchEvent(new Event('open')); await sideband.ready;
  assert.equal(sent.length, 0);
  socket.message({ type: 'session.started', event_id: 'started' });
  assert.deepEqual(sent, [{ type: 'session.close' }]);
  socket.message({ type: 'session.input_audio.append', event_id: 'input-1', data: 'fake audio' });
  socket.message({ type: 'session.output_audio.delta', data: 'fake audio' });
  socket.message({ type: 'session.input_transcript.delta', event_id: 'input-1', delta: 'first' });
  socket.message({ type: 'session.input_transcript.delta', event_id: 'input-1', delta: 'replay' });
  assert.deepEqual(events.map(event => event.type), ['session.started', 'session.input_transcript.delta']);
  assert.equal(events[1].delta, 'first'); sideband.dispose();
});

test('sideband connection errors expose only a fixed safe error', async () => {
  let socket; const errors = [];
  class MockWebSocket extends EventTarget {
    constructor() { super(); socket = this; }
    close() {}
  }
  const sideband = attachSideband({ sessionId: 'live_test', apiKey, WebSocketImpl: MockWebSocket,
    onError: error => errors.push(error) });
  const rejected = assert.rejects(sideband.ready, error => error instanceof UpstreamError && !JSON.stringify(error).includes(apiKey));
  socket.dispatchEvent(Object.assign(new Event('error'), { error: new Error(apiKey) }));
  await rejected; sideband.dispose();
  assert.equal(errors.length, 1); assert.ok(!JSON.stringify(errors).includes(apiKey));
});

test('sideband computes RMS audio activity without leaking frames into onEvent or dedup', async () => {
  let socket; const events = [], activities = [];
  class MockWebSocket extends EventTarget {
    readyState = 1;
    constructor() { super(); socket = this; }
    send() {}
    close() {}
    message(event) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(event) })); }
  }
  const loudBuf = Buffer.alloc(480);
  for (let i = 0; i < 240; i++) loudBuf.writeInt16LE(Math.round(Math.sin(i / 4) * 16000), i * 2);
  const loudBase64 = loudBuf.toString('base64');
  const silentBase64 = Buffer.alloc(480).toString('base64');

  const sideband = attachSideband({ sessionId: 'live_test', apiKey, WebSocketImpl: MockWebSocket,
    onEvent: event => events.push(event),
    onAudioActivity: sample => activities.push(sample) });
  socket.dispatchEvent(new Event('open')); await sideband.ready;

  socket.message({ type: 'session.input_audio.append', event_id: 'shared-id', audio: loudBase64 });
  socket.message({ type: 'session.output_audio.delta', delta: silentBase64, start_ms: 100, end_ms: 120 });
  socket.message({ type: 'session.input_audio.append', data: 'malformed' });
  socket.message({ type: 'session.input_transcript.delta', event_id: 'shared-id', delta: 'still arrives' });

  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'session.input_transcript.delta');
  assert.equal(events[0].delta, 'still arrives');
  assert.equal(activities.length, 3);
  assert.equal(activities[0].role, 'user');
  assert.ok(activities[0].rms > 0.3);
  assert.equal(activities[0].startMs, null);
  assert.deepEqual(activities[1], { role: 'assistant', rms: 0, startMs: 100, endMs: 120 });
  assert.deepEqual(activities[2], { role: 'user', rms: 0, startMs: null, endMs: null });
  assert.ok(!JSON.stringify(activities).includes(loudBase64));
  sideband.dispose();
});

test('pending lookup guidance keeps delegation and filler silent and preserves sent answers', () => {
  const instructions = buildSessionPayload({ mode: 'client', sdp: offer, config }).session.instructions;
  assert.match(instructions, /filler such as "hello", "go ahead", "okay", or "you there\?"/);
  assert.match(instructions, /Do not speak a receipt when you delegate; stay silent until the backend's answer or an application notice arrives/);
  assert.match(instructions, /stay silent for filler such as/);
  assert.match(instructions, /make no new delegation/);
  assert.match(instructions, /Never say "still working" on your own while waiting for our own request; speak application notices as supplied/);
  assert.match(instructions, /When thinking context says no reply is needed, say nothing/);
  assert.doesNotMatch(instructions, /Use neutral receipts|gets a brief reassurance|Say "Still working on your last request"/);
  assert.match(instructions, /work already accepted will finish first/);
});

test('standby remains absent from both payload modes after the standby spike fails', () => {
  for (const mode of ['client', 'responses']) {
    for (const standbyIdleS of [undefined, 0]) {
      const payload = buildSessionPayload({ mode, sdp: offer, config: { ...config, standbyIdleS } });
      assert.equal(Object.hasOwn(payload.session, 'wake_policy'), false);
      assert.equal(Object.hasOwn(payload.session, 'idle_timeout_s'), false);
    }
  }
});
