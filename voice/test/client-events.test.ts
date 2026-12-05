import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CLIENT_ERROR_CLASSES,
  CLIENT_EVENT_SOURCES,
  createClientEventRateLimiter,
  parseClientEventPayload,
} from '../src/client-events.ts';
import {
  CLIENT_ERROR_CLASSES as DESKTOP_CLIENT_ERROR_CLASSES,
  RENDERER_CLIENT_ERROR_CLASSES,
} from '../../desktop/src/telemetry-client.mjs';

test('CLIENT_ERROR_CLASSES has unique closed enums with 1:1 desktop parity', () => {
  assert.ok(CLIENT_ERROR_CLASSES.length > 0);
  assert.equal(new Set(CLIENT_ERROR_CLASSES).size, CLIENT_ERROR_CLASSES.length);
  for (const errorClass of CLIENT_ERROR_CLASSES) {
    assert.ok(typeof errorClass === 'string' && errorClass.length > 0);
  }
  assert.deepEqual([...CLIENT_ERROR_CLASSES], [...DESKTOP_CLIENT_ERROR_CLASSES]);
  assert.ok(RENDERER_CLIENT_ERROR_CLASSES.size > 0);
  for (const errorClass of RENDERER_CLIENT_ERROR_CLASSES) {
    assert.ok((CLIENT_ERROR_CLASSES as readonly string[]).includes(errorClass), `renderer class ${errorClass} must be in CLIENT_ERROR_CLASSES`);
  }
});

test('parseClientEventPayload accepts all valid enums/sources and rejects invalid or secret inputs', () => {
  for (const errorClass of CLIENT_ERROR_CLASSES) {
    for (const source of CLIENT_EVENT_SOURCES) {
      const parsed = parseClientEventPayload({ errorClass, source, sessionId: 'live_sess-1.ok' });
      assert.deepEqual(parsed, { errorClass, source, sessionId: 'live_sess-1.ok' });
    }
  }
  assert.deepEqual(parseClientEventPayload({ errorClass: 'audio_service_gone', source: 'desktop_main' }), {
    errorClass: 'audio_service_gone',
    source: 'desktop_main',
  });
  assert.deepEqual(parseClientEventPayload({ errorClass: 'webrtc_failed', source: 'browser', sessionId: null }), {
    errorClass: 'webrtc_failed',
    source: 'browser',
  });
  for (const bad of [
    null,
    [],
    'audio_service_gone',
    { errorClass: 'unknown_error', source: 'browser' },
    { errorClass: 'audio_service_gone', source: 'unknown_source' },
    { errorClass: 'audio_service_gone', source: 'desktop_main', extra: 'disallowed' },
    { errorClass: 'audio_service_gone', source: 'desktop_main', sessionId: 'bad space' },
    { errorClass: 'audio_service_gone', source: 'desktop_main', sessionId: 'sk-fakeSecretToken1234567890abcd' },
    { errorClass: 'audio_service_gone', source: 'desktop_main', sessionId: 'x'.repeat(129) },
    { errorClass: 'audio_service_gone', source: 'desktop_main', sessionId: 123 },
  ]) {
    assert.equal(parseClientEventPayload(bad), null);
  }
});

test('createClientEventRateLimiter enforces 60/min sliding window', () => {
  let clock = 10_000;
  const limiter = createClientEventRateLimiter({ limit: 60, windowMs: 60_000, now: () => clock });
  for (let i = 0; i < 60; i++) {
    assert.deepEqual(limiter.allow(), { allowed: true, retryAfterSec: 0 });
  }
  const denied = limiter.allow();
  assert.equal(denied.allowed, false);
  assert.equal(denied.retryAfterSec, 60);
  clock += 59_999;
  assert.equal(limiter.allow().allowed, false);
  clock += 1;
  assert.deepEqual(limiter.allow(), { allowed: true, retryAfterSec: 0 });
});
