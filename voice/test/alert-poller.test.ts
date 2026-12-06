import type { TestContext } from 'node:test';
import type { AlertPollerOptions } from '../src/alert-poller.ts';
import type { Notice } from '../src/notices.ts';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { AlertPoller, loadAlertAuthorization } from '../src/alert-poller.ts';

const name = 'voice_routing_target_wrong';
const now = 1_800_000_000_000;
const firing = (timestamp: number, patch: Record<string, unknown> = {}) => ({ timestamp, alert_name: name, org: 'default', status: 'firing', is_silenced: false, ...patch });

function fixture(t: TestContext, options: Partial<AlertPollerOptions> = {}) {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'alert-poller-'));
  const credentialsFile = path.join(stateDir, 'openobserve.env');
  writeFileSync(credentialsFile, 'ZO_ROOT_USER_EMAIL=fixture@example.invalid\nZO_ROOT_USER_PASSWORD=obviously-fake-local-password\n', { mode: 0o600 });
  let hits: ReturnType<typeof firing>[] = [], status = 200, deliveryStatus = 200, orchDeliveryStatus = 200, enabled = true;
  const calls: { url: URL; init: RequestInit }[] = [], notices: Notice[] = [], spoken: Notice[] = [], orch: Notice[] = [], logs: Record<string, unknown>[] = [];
  const defaults: AlertPollerOptions = { stateDir, credentialsFile, now: () => now, enabled: () => enabled,
    log: entry => logs.push(entry),
    routeNotice: notice => { notices.push(notice); spoken.push(notice); return { status: deliveryStatus }; },
    routeOrch: async notice => { notices.push(notice); orch.push(notice); return { status: orchDeliveryStatus }; },
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ total: hits.length, hits }), { status });
    } };
  const poller = new AlertPoller({ ...defaults, ...options });
  t.after(async () => { await poller.close(); rmSync(stateDir, { recursive: true, force: true }); });
  return { poller, defaults, stateDir, credentialsFile, calls, notices, spoken, orch, logs,
    setHits: (value: typeof hits) => { hits = value; }, setStatus: (value: number) => { status = value; },
    setDelivery: (value: number) => { deliveryStatus = value; }, setOrchDelivery: (value: number) => { orchDeliveryStatus = value; }, setEnabled: (value: boolean) => { enabled = value; } };
}

test('polls only host loopback with private Basic auth and persists dedupe across restart', async t => {
  const f = fixture(t);
  f.setHits([firing(now * 1000 - 1000), firing(now * 1000 - 1000)]);
  await f.poller.poll(); await f.poller.poll();
  assert.equal(f.notices.length, 1);
  const request = f.calls[0], url = new URL(request.url);
  assert.equal(url.origin, 'http://127.0.0.1:5080');
  assert.equal(url.pathname, '/api/v2/default/alerts/history');
  assert.equal(url.searchParams.get('sort_order'), 'asc');
  assert.equal(url.searchParams.get('size'), '1000');
  assert.equal(request.init.method, 'GET'); assert.equal(request.init.redirect, 'error');
  assert.equal((request.init.headers as Record<string, string>).Authorization, `Basic ${Buffer.from('fixture@example.invalid:obviously-fake-local-password').toString('base64')}`);
  assert.ok(request.init.signal);
  const stateFile = path.join(f.stateDir, 'alert-poller.json');
  assert.equal(statSync(stateFile).mode & 0o777, 0o600);
  assert.equal(JSON.parse(readFileSync(stateFile) as unknown as string).cursorUs, now * 1000);
  const restarted = new AlertPoller(f.defaults);
  try { await restarted.poll(); assert.equal(f.notices.length, 1); } finally { await restarted.close(); }
  assert.match(f.notices[0].key, /^alert-[a-f0-9]{64}$/);
  assert.match(f.notices[0].text, /voice_routing_target_wrong/);
  assert.equal(f.spoken.length, 1); assert.equal(f.orch.length, 0);
  assert.doesNotMatch(JSON.stringify([f.logs, JSON.parse(readFileSync(stateFile) as unknown as string)]), /password|Authorization|fixture@example/);
});

test('filters foreign, silenced and non-firing events and never includes source error/row text', async t => {
  const f = fixture(t), ts = now * 1000 - 1000;
  f.setHits([
    firing(ts, { status: 'normal' }), firing(ts, { status: 'error' }), firing(ts, { status: 'suppressed' }),
    firing(ts, { is_silenced: true }), firing(ts, { org: '_meta' }),
    firing(ts, { alert_name: 'voice_duplicate_spoken_reply' }), firing(ts, { alert_name: 'unknown secret text' }),
    firing(ts, { alert_name: 'unknown_alert\n' }), firing(ts, { alert_name: 'x'.repeat(129) }),
    firing(ts, { error: 'PRIVATE PAYLOAD', success_response: 'PRIVATE RESPONSE' }),
  ]);
  await f.poller.poll(); assert.equal(f.spoken.length, 1); assert.equal(f.orch.length, 1);
  assert.doesNotMatch(JSON.stringify([f.notices, f.logs]), /PRIVATE|secret text/);
});

test('caps catch-up to five admissions per poll and preserves different alerts at the same timestamp', async t => {
  const f = fixture(t), ts = now * 1000 - 1000;
  await f.poller.poll();
  f.setHits(Array.from({ length: 7 }, (_, i) => firing(ts + i)));
  await f.poller.poll(); assert.equal(f.notices.length, 5);
  assert.equal(f.poller.state!.cursorUs, now * 1000);
  await f.poller.poll(); assert.equal(f.notices.length, 7);
  f.setHits([firing(ts + 6), firing(ts + 6, { alert_name: 'voice_escalation_latency_high' })]);
  await f.poller.poll(); assert.equal(f.notices.length, 8);
  assert.notEqual(f.notices[6].key, f.notices[7].key);
});

test('no-session and rate-limit failures remain eligible until admitted', async t => {
  const f = fixture(t); f.setHits([firing(now * 1000 - 1000)]);
  for (const status of [409, 429]) { f.setDelivery(status); await f.poller.poll(); }
  f.setDelivery(200); await f.poller.poll(); await f.poller.poll();
  assert.equal(f.notices.length, 3);
  assert.equal(new Set(f.notices.map(notice => notice.key)).size, 1);
});

test('full history pages advance through irrelevant rows and retain the next firing for the next tick', async t => {
  const rows = Array.from({ length: 1001 }, (_, i) => firing(now * 1000 - (1001 - i) * 60_000_000,
    i === 1000 ? {} : { org: 'foreign' }));
  const starts: number[] = [];
  const f = fixture(t, { fetchImpl: async url => {
    const start = Number(new URL(url).searchParams.get('start_time'));
    starts.push(start);
    const selected = rows.filter(row => row.timestamp >= start);
    return new Response(JSON.stringify({ total: selected.length, hits: selected.slice(0, 1000) }));
  } });
  await f.poller.poll(); assert.equal(f.notices.length, 0);
  assert.equal(JSON.parse(readFileSync(path.join(f.stateDir, 'alert-poller.json')) as unknown as string).cursorUs, rows[999].timestamp);
  await f.poller.poll(); assert.equal(f.notices.length, 1);
  assert.ok(starts[1] > starts[0]);
  await f.poller.poll(); assert.equal(f.notices.length, 1);
});

test('restart at a capped timestamp preserves every different alert at that timestamp', async t => {
  const f = fixture(t), timestamp = now * 1000 - 1000;
  f.setHits(['voice_session_unconfirmed_or_long', 'voice_routing_target_changed', 'voice_routing_target_wrong',
    'voice_announcer_target_wrong', 'voice_announcer_poll_unavailable', 'voice_announcer_notice_dropped',
    'voice_telemetry_export_gap', 'voice_escalation_latency_high'].map(alert_name => firing(timestamp, { alert_name })));
  await f.poller.poll(); assert.equal(f.notices.length, 5);
  assert.equal(JSON.parse(readFileSync(path.join(f.stateDir, 'alert-poller.json'), 'utf8')).cursorUs, timestamp - 1);
  const restarted = new AlertPoller(f.defaults);
  try { await restarted.poll(); assert.equal(f.notices.length, 8); await restarted.poll(); assert.equal(f.notices.length, 8); }
  finally { await restarted.close(); }
});

test('late history within the overlap is admitted and downtime reads are limited to 24 hours', async t => {
  const f = fixture(t); await f.poller.poll();
  const timestamp = now * 1000 - 60_000_000;
  f.setHits([firing(timestamp)]); await f.poller.poll(); assert.equal(f.notices.length, 1);
  await f.poller.poll(); assert.equal(f.notices.length, 1);
  const firstStart = Number(new URL(f.calls[0].url).searchParams.get('start_time'));
  assert.equal(now * 1000 - firstStart, 24 * 60 * 60 * 1_000_000);
});

test('disabled polls, invalid credentials/state, malformed history, failures and oversized responses fail closed', async t => {
  const f = fixture(t); f.setEnabled(false); await f.poller.poll(); assert.equal(f.calls.length, 0);
  f.setEnabled(true); f.setStatus(401); await f.poller.poll(); assert.equal(f.notices.length, 0);
  assert.doesNotMatch(JSON.stringify(f.logs), /password|fixture@example/);
  chmodSync(f.credentialsFile, 0o644); f.setStatus(200); await f.poller.poll(); assert.equal(f.calls.length, 1);
  chmodSync(f.credentialsFile, 0o600);
  for (const body of [{ hits: [] }, { total: 1, hits: [firing('not-a-time' as unknown as number)] }, { total: 0, hits: [] , padding: 'x'.repeat(1_100_000) }]) {
    const p = new AlertPoller({ ...f.defaults, fetchImpl: async () => new Response(JSON.stringify(body)) });
    try { await p.poll(); assert.equal(f.notices.length, 0); } finally { await p.close(); }
  }
  const stateFile = path.join(f.stateDir, 'alert-poller.json');
  writeFileSync(stateFile, '{bad json', { mode: 0o600 });
  const p = new AlertPoller(f.defaults);
  try { await p.poll(); assert.equal(f.calls.length, 1); assert.equal(readFileSync(stateFile, 'utf8'), '{bad json'); }
  finally { await p.close(); }
});

test('credentials reject symlinks and placeholders without exposing values', t => {
  const f = fixture(t), link = path.join(f.stateDir, 'credentials-link');
  symlinkSync(f.credentialsFile, link);
  assert.throws(() => loadAlertAuthorization(link), /^Error: alert_credentials_unavailable$/);
  writeFileSync(f.credentialsFile, 'ZO_ROOT_USER_EMAIL=root@example.invalid\nZO_ROOT_USER_PASSWORD=REPLACE_WITH_A_UNIQUE_LOCAL_PASSWORD\n');
  assert.throws(() => loadAlertAuthorization(f.credentialsFile), /^Error: alert_credentials_unavailable$/);
});

test('one minute interval is unreferenced, overlapping ticks coalesce, shutdown aborts and blocks delivery', async t => {
  let tick: (() => void) | undefined, cleared = false, unreferenced = false, resolveFetch: ((response: Response) => void) | undefined;
  const f = fixture(t, {
    setIntervalImpl: (fn, ms) => { assert.equal(ms, 60_000); tick = fn; return { unref: () => { unreferenced = true; } }; },
    clearIntervalImpl: () => { cleared = true; },
    fetchImpl: async (_url, init) => new Promise(resolve => {
      resolveFetch = resolve;
      init.signal!.addEventListener('abort', () => resolve(new Response(JSON.stringify({ total: 1, hits: [firing(now * 1000)] }))));
    }),
  });
  f.poller.start(); assert.equal(unreferenced, true); assert.equal(typeof tick, 'function');
  const first = f.poller.poll(), second = f.poller.poll(); assert.equal(first, second);
  assert.equal(typeof resolveFetch, 'function');
  await f.poller.close(); await first;
  assert.equal(cleared, true); assert.equal(f.notices.length, 0);
  await f.poller.poll(); assert.equal(existsSync(path.join(f.stateDir, 'alert-poller.json')), false);
});

test('routine alerts go only to orch with fixed wording and a routing log', async t => {
  const f = fixture(t), alert_name = 'voice_escalation_latency_high';
  f.setHits([firing(now * 1000 - 1000, { alert_name, row: 'PRIVATE_QUERY_ROW' })]);
  await f.poller.poll();
  assert.equal(f.spoken.length, 0); assert.equal(f.orch.length, 1);
  assert.equal(f.orch[0].text, `Console alert ${alert_name} fired. Check local OpenObserve Alert History.`);
  assert.deepEqual(f.logs, [{ event: 'alert.routed', name: alert_name, route: 'orch', status: 200 }]);
  assert.doesNotMatch(JSON.stringify([f.orch, f.logs]), /PRIVATE_QUERY_ROW/);
});

for (const failedRoute of ['orch', 'spoken']) {
  test(`${failedRoute} failure does not block the other route and retries across restart`, async t => {
    const f = fixture(t), timestamp = now * 1000 - 1000;
    await f.poller.poll();
    const failedName = failedRoute === 'orch' ? 'voice_escalation_latency_high' : name;
    const deliveredName = failedRoute === 'orch' ? name : 'voice_escalation_latency_high';
    const fail = failedRoute === 'orch' ? f.setOrchDelivery : f.setDelivery;
    fail(failedRoute === 'orch' ? 503 : 409);
    f.setHits([firing(timestamp, { alert_name: failedName }), firing(timestamp + 1, { alert_name: deliveredName }),
      firing(timestamp + 2, { alert_name: failedName })]);
    await f.poller.poll();
    const stateFile = path.join(f.stateDir, 'alert-poller.json');
    const state = JSON.parse(readFileSync(stateFile, 'utf8'));
    assert.equal(state.cursorUs, now * 1000);
    assert.deepEqual(state.delivered, [{ name: deliveredName, timestamp: timestamp + 1 }]);
    assert.equal(f.notices.length, 2);
    const restarted = new AlertPoller(f.defaults);
    try {
      await restarted.poll();
      assert.equal(f.notices.length, 3);
      assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).cursorUs, now * 1000);
      fail(200); await restarted.poll(); await restarted.poll();
      assert.equal(f.notices.length, 5);
      assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).cursorUs, now * 1000);
      assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).delivered.length, 3);
    } finally { await restarted.close(); }
    const delivered = failedRoute === 'orch' ? f.spoken : f.orch;
    assert.equal(delivered.length, 1);
  });
}

test('unknown safe names default to orch and dedupe survives restart', async t => {
  const f = fixture(t);
  f.setHits([firing(now * 1000 - 1000, { alert_name: 'new_unclassified_alert' })]);
  await f.poller.poll();
  const restarted = new AlertPoller(f.defaults);
  try { await restarted.poll(); } finally { await restarted.close(); }
  assert.equal(f.orch.length, 1); assert.equal(f.spoken.length, 0);
  assert.equal(f.logs[0].route, 'orch');
});

test('shutdown cancels an in-flight orch delivery and leaves the firing undelivered', async t => {
  let entered: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const f = fixture(t, { routeOrch: async (_notice, { signal }) => {
    entered();
    return new Promise(resolve => signal.addEventListener('abort', () => resolve({ status: 503 }), { once: true }));
  } });
  f.setHits([firing(now * 1000 - 1000, { alert_name: 'voice_telemetry_export_gap' })]);
  const pending = f.poller.poll(); await started;
  await f.poller.close(); await pending;
  assert.equal(f.poller.state!.delivered.length, 0);
});

test('a late failing alert cannot rewind the cursor and replay pruned earlier firings', async t => {
  let clock = now;
  const minuteUs = 60_000_000;
  const earlier = firing(now * 1000 - 4 * minuteUs);
  const history = [earlier], starts: number[] = [];
  const f = fixture(t, { now: () => clock, fetchImpl: async url => {
    const startUs = Number(url.searchParams.get('start_time'));
    starts.push(startUs);
    const hits = history.filter(row => row.timestamp >= startUs);
    return new Response(JSON.stringify({ total: hits.length, hits }));
  } });
  await f.poller.poll();
  clock += 120_000;
  await f.poller.poll();
  assert.equal(f.spoken.length, 1);
  assert.deepEqual(f.poller.state!.delivered, []);
  const cursorFloorUs = f.poller.state!.cursorUs;
  history.push(firing(clock * 1000 - 4 * minuteUs, { alert_name: 'voice_telemetry_export_gap' }));
  f.setOrchDelivery(503);
  await f.poller.poll(); await f.poller.poll();
  assert.equal(f.spoken.length, 1);
  assert.equal(f.orch.length, 2);
  assert.equal(f.poller.state!.cursorUs, cursorFloorUs);
  assert.deepEqual(starts.slice(-2), [cursorFloorUs - 5 * minuteUs, cursorFloorUs - 5 * minuteUs]);
});
