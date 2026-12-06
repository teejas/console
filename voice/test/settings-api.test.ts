import type { AddressInfo } from 'node:net';
import type { TestContext } from 'node:test';
import type { ServerLogEntry } from '../src/server.ts';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '../src/config.ts';
import { createAppServer } from '../src/server.ts';
import { DEFAULT_SETTINGS, SETTINGS_RANGES } from '../src/settings-schema.ts';

interface SettingsApiResponse {
  status: number | undefined;
  headers: http.IncomingHttpHeaders;
  body: {
    values: typeof DEFAULT_SETTINGS;
    defaults?: typeof DEFAULT_SETTINGS;
    ranges?: typeof SETTINGS_RANGES;
    errors?: Record<string, string>;
    error?: string;
  };
}

interface SettingsLogRow extends ServerLogEntry {
  changes?: Record<string, { old: unknown; new: unknown }>;
  level?: string;
  replacements?: Record<string, string>;
}

async function fixture(t: TestContext, { tailscale = false, content, mode = 0o600, env = {} }: { tailscale?: boolean; content?: string; mode?: number; env?: NodeJS.ProcessEnv } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'voice-settings-api-'));
  const file = path.join(dir, 'settings.json'), logs: SettingsLogRow[] = [];
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  if (content !== undefined) { writeFileSync(file, content, { mode }); chmodSync(file, mode); }
  const config = loadConfig({ ...env, PORT: '0', VOICE_STATE_DIR: dir, VOICE_SETTINGS_PATH: file,
    ALLOW_TAILSCALE: tailscale ? '1' : '0', TAILSCALE_HOST: 'voice.example.test', ALLOWED_TAILSCALE_LOGIN: 'owner@example.test' });
  const server = createAppServer({ readManagedTerminalsImpl: async () => [], config, apiKey: 'fake-settings-test-key', log: entry => logs.push(entry) });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { await server.shutdown(); await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }); });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const request = (method = 'GET', patch?: unknown, headers: http.OutgoingHttpHeaders = {}) => new Promise<SettingsApiResponse>((resolve, reject) => {
    const req = http.request(`${origin}/api/settings`, { method, headers: { Origin: origin, 'Content-Type': 'application/json', ...headers } }, res => {
      let text = ''; res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(text) }));
    });
    req.on('error', reject); req.end(method !== 'POST' || patch === undefined ? undefined : JSON.stringify(patch));
  });
  return { file, logs, request, origin };
}

test('settings GET describes effective values, defaults and ranges; POST persists a private partial update', async t => {
  const f = await fixture(t);
  const initial = await f.request(); assert.equal(initial.status, 200);
  assert.equal(initial.headers['cache-control'], 'no-store');
  assert.deepEqual(initial.body, { values: DEFAULT_SETTINGS, defaults: DEFAULT_SETTINGS, ranges: SETTINGS_RANGES });
  const saved = await f.request('POST', { settleMs: 3000 });
  assert.equal(saved.status, 200); assert.equal(saved.body.values.settleMs, 3000);
  assert.equal(saved.body.values.presendMs, DEFAULT_SETTINGS.presendMs);
  assert.equal(statSync(f.file).mode & 0o777, 0o600); assert.equal(statSync(f.file).uid, process.getuid!());
  assert.deepEqual(JSON.parse(readFileSync(f.file, 'utf8')), saved.body.values);
  assert.equal((await f.request()).body.values.settleMs, 3000);
  assert.ok(f.logs.some(entry => entry.event === 'settings.changed' && entry.changes?.settleMs?.old === 2000 && entry.changes?.settleMs?.new === 3000));
});

test('invalid API updates reject the entire change with field errors and preserve the file', async t => {
  const f = await fixture(t); await f.request('POST', { settleMs: 3000 });
  const previous = readFileSync(f.file, 'utf8');
  for (const patch of [{ settleMs: 499 }, { sendMs: '15000' }, { requestTimeoutMs: 35000, settleMs: 4000 }, { unknown: 1 }]) {
    const response = await f.request('POST', patch); assert.equal(response.status, 400);
    assert.ok(Object.keys(response.body.errors!).length);
    assert.equal(readFileSync(f.file, 'utf8'), previous);
    assert.equal((await f.request()).body.values.settleMs, 3000);
  }
  const method = await f.request('PUT'); assert.equal(method.status, 405); assert.equal(method.headers.allow, 'GET, POST');
});

for (const tailscale of [false, true]) {
  test(`settings use the existing Host, loopback, origin and Tailscale auth rules (Tailscale ${tailscale})`, async t => {
    const f = await fixture(t, { tailscale });
    for (const method of ['GET', 'POST']) {
      for (const headers of [{ Host: 'attacker.example.test' },
        { 'X-Forwarded-Host': 'localhost' }, { 'Tailscale-User-Login': 'owner@example.test' },
        { Host: 'voice.example.test', 'Tailscale-User-Login': 'wrong@example.test', Origin: 'https://voice.example.test' }] as http.OutgoingHttpHeaders[]) {
        assert.equal((await f.request(method, { settleMs: 3000 }, headers)).status, 403);
      }
      const validProxy = { Host: 'voice.example.test', 'Tailscale-User-Login': 'owner@example.test', Origin: 'https://voice.example.test' };
      assert.equal((await f.request(method, { settleMs: 3000 }, validProxy)).status, tailscale ? 200 : 403);
      if (method === 'POST') {
        for (const Origin of ['', 'https://attacker.example.test']) {
          assert.equal((await f.request(method, {}, { Origin })).status, 403);
          assert.equal((await f.request(method, {}, { ...validProxy, Origin })).status, 403);
        }
      }
    }
  });
}

for (const [label, content, mode] of [['JSON', '{invalid', 0o600], ['mode', '{"settleMs":3000}', 0o644]] as const) {
  test(`a bad settings file (${label}) leaves the server healthy with defaults`, async t => {
    const f = await fixture(t, { content, mode });
    const response = await f.request(); assert.equal(response.status, 200); assert.deepEqual(response.body.values, DEFAULT_SETTINGS);
    assert.ok(f.logs.some(entry => entry.event === 'settings.rejected'));
    assert.ok(!JSON.stringify(f.logs).includes(f.file));
  });
}

test('removed environment settings produce one startup warning with replacement keys and no values', async t => {
  const f = await fixture(t, { env: { VOICE_REPLY_TIMEOUT_MS: 'old-answer-value', VOICE_INBOX_PENDING_TTL_MS: 'old-pending-value' } });
  const warnings = () => f.logs.filter(entry => entry.event === 'settings.removed_env');
  assert.equal(warnings().length, 1); assert.equal(warnings()[0].level, 'warn');
  assert.deepEqual(warnings()[0].replacements, { VOICE_REPLY_TIMEOUT_MS: 'answerTimeoutMs', VOICE_INBOX_PENDING_TTL_MS: 'pendingTtlMs' });
  await f.request(); await f.request('POST', { answerTimeoutMs: 180000 }); await f.request();
  assert.equal(warnings().length, 1);
  assert.ok(!JSON.stringify(f.logs).includes('old-answer-value')); assert.ok(!JSON.stringify(f.logs).includes('old-pending-value'));
});
