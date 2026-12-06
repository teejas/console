import assert from 'node:assert/strict';
import type { IncomingHttpHeaders } from 'node:http';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { test } from 'node:test';
import { loadApiKey, loadConfig, parsePort } from '../src/config.ts';
import { authorizeClientRequest, authorizeInternalHook } from '../src/auth.ts';
import { DEFAULT_FUTURE_MARGIN_MS } from '../src/transcript-buffer.ts';

const fakeKey = 'obviously-fake-test-key-not-a-credential';

test('empty numeric environment values use the configured defaults', () => {
  const config = loadConfig({ VOICE_USD_PER_MINUTE: '', VOICE_TRANSCRIPT_FUTURE_MARGIN_MS: '', PORT: '' });
  assert.equal(config.liveUsdPerMinute, 0.05);
  assert.equal(config.transcriptFutureMarginMs, DEFAULT_FUTURE_MARGIN_MS);
  assert.equal(config.port, 4791);
  const zero = loadConfig({ VOICE_USD_PER_MINUTE: '0', VOICE_TRANSCRIPT_FUTURE_MARGIN_MS: '0', PORT: '0' });
  assert.equal(zero.liveUsdPerMinute, 0);
  assert.equal(zero.transcriptFutureMarginMs, 0);
  assert.equal(zero.port, 0);
});

test('ports require decimal digits and stay within the listener range', () => {
  for (const PORT of ['0x10', '1e3', '1.5', ' 4791', '4791 ', '+4791', '-1', '65536']) {
    assert.throws(() => loadConfig({ PORT }), /PORT must be an integer from 0 to 65535/);
  }
});

test('shared port parsing distinguishes listeners from client destinations', () => {
  for (const allowZero of [true, false]) {
    assert.equal(parsePort(undefined, { allowZero }), 4791);
    assert.equal(parsePort('', { allowZero }), 4791);
    assert.equal(parsePort('00080', { allowZero }), 80);
    assert.equal(parsePort('65535', { allowZero }), 65535);
    for (const raw of ['0x10', '1e3', '1.5', ' 80', '+80', '65536']) {
      assert.throws(() => parsePort(raw, { allowZero }), /PORT must be an integer/);
    }
  }
  assert.equal(parsePort('0', { allowZero: true }), 0);
  assert.throws(() => parsePort('0', { allowZero: false }), /PORT must be an integer from 1 to 65535/);
});

test('invalid todoit timeouts name their environment variable', () => {
  for (const VOICE_TODOIT_TIMEOUT_MS of ['', '0', '-1', '1.5', '2147483648', 'NaN']) {
    assert.throws(() => loadConfig({ VOICE_TODOIT_TIMEOUT_MS }), /VOICE_TODOIT_TIMEOUT_MS/);
  }
});

test('configuration defaults and explicit overrides', () => {
  const config = loadConfig({});
  assert.equal(config.host, '127.0.0.1');
  assert.equal(config.port, 4791);
  assert.equal(config.mode, 'responses');
  assert.equal(config.voice, 'meridian');
  assert.equal(config.blockedTerminal, 'orch');
  assert.equal(loadConfig({ VOICE_ORCH_TERMINAL: 'secretary' }).blockedTerminal, 'orch');
  assert.equal(loadConfig({ VOICE_BLOCKED_TERMINAL: 'controller' }).blockedTerminal, 'controller');
  assert.equal(config.responsesModel, 'gpt-6-luna');
  assert.equal(config.allowTailscale, false);
  assert.equal(config.typedTailnet, false);
  assert.equal(config.typedBox, false);
  assert.equal(config.maxSessionMs, 10_800_000);
  assert.equal(config.settingsPath, path.join(os.homedir(), '.config/console-voice/settings.json'));
  assert.equal(loadConfig({ VOICE_SETTINGS_PATH: '/fake/settings.json' }).settingsPath, '/fake/settings.json');
  assert.deepEqual(loadConfig({ PORT: '0', VOICE_MODE: 'client', VOICE_NAME: 'test-voice',
    VOICE_RESPONSES_MODEL: 'test-model', OPENAI_KEY_FILE: '/fake/key', ALLOW_TAILSCALE: '1',
    ALLOWED_TAILSCALE_LOGIN: 'USER@EXAMPLE.COM', TAILSCALE_HOST: 'voice.example.test', VOICE_STATE_DIR: '/fake/state', VOICE_MAX_SESSION_MS: '60000' }), {
    host: '127.0.0.1', port: 0, mode: 'client', todoitBin: 'todoit', todoitTimeoutMs: 5000, voice: 'test-voice', responsesModel: 'test-model',
    keyPath: '/fake/key', allowTailscale: true, typedTailnet: false, typedBox: false, allowedTailscaleLogin: 'user@example.com', escalationUpdateTtlMs: 14400000, orchTransport: 'hc', socketTimeoutMs: 5000, orchestratorTerminal: 'orch', blockedTerminal: 'orch', hcBin: 'hc',
    tailscaleHost: 'voice.example.test',
    tailnetTls: { enabled: false, bindHost: '', port: 4792, certPath: '/fake/state/tls/leaf.pem',
      keyPath: '/fake/state/tls/leaf.key', tailscaleBin: 'tailscale', whoisTimeoutMs: 2000, whoisCacheTtlMs: 30000 },
    settingsPath: path.join(os.homedir(), '.config/console-voice/settings.json'), removedSettingsEnv: {},
    stateDir: '/fake/state', maxSessionMs: 60_000, logPath: '/fake/state/server.jsonl', liveUsdPerMinute: 0.05, blockedPollMs: 3000, inboxDeliveredTtlMs: 1_800_000, transcriptFutureMarginMs: 120000,
  });
  assert.throws(() => loadConfig({ HOST: '0.0.0.0' }));
  for (const PORT of ['-1', '65536', 'NaN', '1.5']) assert.throws(() => loadConfig({ PORT }));
  assert.throws(() => loadConfig({ VOICE_MODE: 'invalid' }));
  assert.throws(() => loadConfig({ TAILSCALE_HOST: 'https://example.com/path' }));
  for (const value of ['0', '-1', 'no', '1.5', '2147483648']) assert.throws(() => loadConfig({ VOICE_MAX_SESSION_MS: value }));
});

test('key loader rejects missing, empty, insecure, directory and symlink files without leaking', t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'console-voice-key-fixture-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'fake-key');
  const rejects = (candidate: string) => assert.throws(() => loadApiKey(candidate), error => {
    assert.ok((error as Error).message.includes(candidate));
    assert.ok(!(error as Error).message.includes(fakeKey));
    return true;
  });
  rejects(file);
  for (const mode of [0o644, 0o640, 0o604, 0o610, 0o601]) {
    writeFileSync(file, fakeKey, { mode: 0o600 });
    chmodSync(file, mode);
    rejects(file);
  }
  for (const mode of [0o600, 0o400]) {
    chmodSync(file, 0o600);
    writeFileSync(file, `  ${fakeKey}\n`);
    chmodSync(file, mode);
    assert.equal(loadApiKey(file), fakeKey);
  }
  chmodSync(file, 0o600);
  writeFileSync(file, ' \n');
  rejects(file);
  mkdirSync(path.join(dir, 'directory'), { mode: 0o700 });
  rejects(path.join(dir, 'directory'));
  symlinkSync(file, path.join(dir, 'link'));
  rejects(path.join(dir, 'link'));
});

test('key loader rejects inner whitespace, control characters and non-ASCII with path-and-mode-only errors', t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'console-voice-charset-fixture-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'fake-key');
  for (const value of [`${fakeKey}\nfake-second-line`, `${fakeKey} extra`, `${fakeKey}\tfake`, `${fakeKey}\0`, `${fakeKey}é`]) {
    writeFileSync(file, value, { mode: 0o600 });
    assert.throws(() => loadApiKey(file), error => {
      assert.equal((error as Error).message, `Cannot load API key: ${file} (mode 0600)`);
      assert.ok(!(error as Error).message.includes(fakeKey));
      assert.ok(!JSON.stringify(error).includes(value));
      return true;
    });
  }
});

const config = loadConfig({ PORT: '4791', ALLOW_TAILSCALE: '1', TAILSCALE_HOST: 'voice.example.test', ALLOWED_TAILSCALE_LOGIN: 'user@example.com' });
const tailHost = config.tailscaleHost;
const cases: Array<[string, string, IncomingHttpHeaders, boolean, string?]> = [
  ['local GET', 'GET', { host: 'localhost:4791' }, true, 'localhost'],
  ['local POST', 'POST', { host: 'localhost:4791', origin: 'http://localhost:4791' }, true, 'localhost'],
  ['numeric localhost', 'POST', { host: '127.0.0.1:4791', origin: 'http://127.0.0.1:4791' }, true, 'localhost'],
  ['evil Origin', 'POST', { host: 'localhost:4791', origin: 'https://evil.example' }, false],
  ['missing Origin', 'POST', { host: 'localhost:4791' }, false],
  ['DNS rebinding host', 'GET', { host: 'evil.example:4791' }, false],
  ['coworker', 'GET', { host: tailHost, 'tailscale-user-login': 'other@example.com' }, false],
  ['missing identity', 'GET', { host: tailHost }, false],
  ['tail GET', 'GET', { host: tailHost, 'tailscale-user-login': ' USER@EXAMPLE.COM ' }, true, 'tailscale'],
  ['tail POST', 'POST', { host: `${tailHost}:443`, 'tailscale-user-login': 'user@example.com', origin: `https://${tailHost}` }, true, 'tailscale'],
  ['tail evil Origin', 'POST', { host: tailHost, 'tailscale-user-login': 'user@example.com', origin: 'https://evil.example' }, false],
  ['tail missing Origin', 'POST', { host: tailHost, 'tailscale-user-login': 'user@example.com' }, false],
  ['proxy cannot use local path', 'GET', { host: 'localhost:4791', 'x-forwarded-for': '' }, false],
  ['other proxy headers fail closed', 'GET', { host: 'localhost:4791', 'tailscale-user-profile-pic': 'example' }, false],
];
for (const [name, method, headers, ok, via] of cases) {
  test(`authorization: ${name}`, () => {
    const result = authorizeClientRequest({ method, headers, socket: { remoteAddress: '127.0.0.1' } }, config);
    assert.equal(result.ok, ok);
    if (ok) assert.equal(result.via, via);
    else assert.deepEqual(result, { ok: false, status: 403, reason: 'forbidden' });
  });
}

test('authorization requires loopback and explicit Tailscale opt-in', () => {
  const request = { method: 'GET', headers: { host: tailHost, 'tailscale-user-login': 'user@example.com' }, socket: { remoteAddress: '127.0.0.1' } };
  assert.equal(authorizeClientRequest(request, { ...config, allowTailscale: false }).ok, false);
  for (const remoteAddress of ['192.0.2.1', undefined, '127.0.0.2']) {
    assert.equal(authorizeClientRequest({ ...request, socket: { remoteAddress } }, config).ok, false);
  }
  for (const remoteAddress of ['::1', '::ffff:127.0.0.1']) {
    assert.equal(authorizeClientRequest({ ...request, socket: { remoteAddress } }, config).ok, true);
  }
});

test('internal hook auth requires loopback bearer auth with no forwarded identity', () => {
  const token = 'obviously-fake-internal-hook-token';
  const request = { socket: { remoteAddress: '127.0.0.1' }, headers: { authorization: `Bearer ${token}` } };
  assert.equal(authorizeInternalHook(request, token).ok, true);
  assert.equal(authorizeInternalHook({ ...request, socket: { remoteAddress: '192.0.2.1' } }, token).ok, false);
  assert.equal(authorizeInternalHook(request, '').ok, false);
  for (const headers of [{}, { authorization: 'Bearer obviously-fake-wrong-token' },
    { ...request.headers, 'tailscale-user-login': 'user@example.com' },
    { ...request.headers, 'tailscale-user-profile-pic': '' }, { ...request.headers, 'x-forwarded-proto': 'https' }]) {
    assert.equal(authorizeInternalHook({ ...request, headers }, token).ok, false);
  }
});

test('private env config supports settings paths and environment overrides', t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'voice-config-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, '.env.local');
  writeFileSync(file, 'ALLOW_TAILSCALE=1\nTAILSCALE_HOST=voice.example.test\nALLOWED_TAILSCALE_LOGIN=user@example.com\nVOICE_SETTINGS_PATH=/fake/settings.json\n', { mode: 0o600 });
  const config = loadConfig({ VOICE_CONFIG_FILE: file });
  assert.equal(config.tailscaleHost, 'voice.example.test'); assert.equal(config.settingsPath, '/fake/settings.json');
  assert.equal(loadConfig({ VOICE_CONFIG_FILE: file, VOICE_SETTINGS_PATH: '/fake/override.json' }).settingsPath, '/fake/override.json');
  chmodSync(file, 0o644); assert.throws(() => loadConfig({ VOICE_CONFIG_FILE: file }));
  assert.throws(() => loadConfig({ ALLOW_TAILSCALE: '1' }), /TAILSCALE_HOST and ALLOWED_TAILSCALE_LOGIN/);
});

test('tailnet TLS configuration is default-off and validates bind, identity, port and timers', () => {
  const env = { VOICE_TAILNET_TLS: '1', VOICE_TAILNET_TLS_BIND: '100.64.0.1',
    TAILSCALE_HOST: 'voice.example.test', ALLOWED_TAILSCALE_LOGIN: 'USER@EXAMPLE.COM' };
  assert.equal(loadConfig({}).tailnetTls.enabled, false);
  assert.equal(loadConfig(env).tailnetTls.enabled, true);
  for (const bind of ['', '0.0.0.0', '::', '127.0.0.1', '192.168.1.1', '8.8.8.8', 'fd7a:115c:a1e0::1', '::ffff:100.64.0.1', 'example.ts.net']) {
    assert.throws(() => loadConfig({ ...env, VOICE_TAILNET_TLS_BIND: bind }));
  }
  for (const flag of ['', 'true', '2']) assert.throws(() => loadConfig({ VOICE_TAILNET_TLS: flag }));
  for (const key of ['TAILSCALE_HOST', 'ALLOWED_TAILSCALE_LOGIN']) assert.throws(() => loadConfig({ ...env, [key]: '' }));
  for (const [key, values] of Object.entries({ VOICE_TAILNET_TLS_PORT: ['', '-1', '65536', '1.5', 'no'],
    VOICE_TAILNET_WHOIS_TIMEOUT_MS: ['199', '10001'], VOICE_TAILNET_WHOIS_CACHE_TTL_MS: ['999', '60001'] })) {
    for (const value of values) assert.throws(() => loadConfig({ ...env, [key]: value }));
  }
  const config = loadConfig({ ...env, VOICE_TAILNET_TLS_PORT: '0', VOICE_TAILNET_TLS_CERT: '/fake/cert',
    VOICE_TAILNET_TLS_KEY: '/fake/key', VOICE_TAILSCALE_BIN: '/fake/tailscale',
    VOICE_TAILNET_WHOIS_TIMEOUT_MS: '200', VOICE_TAILNET_WHOIS_CACHE_TTL_MS: '60000' });
  assert.deepEqual(config.tailnetTls, { enabled: true, bindHost: '100.64.0.1', port: 0, certPath: '/fake/cert', keyPath: '/fake/key',
    tailscaleBin: '/fake/tailscale', whoisTimeoutMs: 200, whoisCacheTtlMs: 60000 });
  assert.equal(config.allowTailscale, false);
});

test('forwarded header is rejected by both internal hook and client authorization', () => {
  const token = 'obviously-fake-internal-hook-token';
  for (const headerName of ['forwarded', 'Forwarded']) {
    assert.equal(authorizeInternalHook(
      { socket: { remoteAddress: '127.0.0.1' }, headers: { authorization: `Bearer ${token}`, [headerName]: 'for=192.0.2.1' } },
      token,
    ).ok, false);
    assert.equal(authorizeClientRequest(
      { method: 'GET', socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'localhost:4791', [headerName]: 'for=192.0.2.1' } },
      config,
    ).ok, false);
    assert.equal(authorizeClientRequest(
      { method: 'GET', socket: { remoteAddress: '127.0.0.1' }, headers: { host: tailHost, 'tailscale-user-login': 'user@example.com', [headerName]: 'for=192.0.2.1' } },
      config,
    ).ok, false);
  }
});

test('voice package dependencies use exact semver pins', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.ok(pkg.dependencies && typeof pkg.dependencies === 'object');
  for (const [name, version] of Object.entries(pkg.dependencies as Record<string, string>)) {
    assert.match(version, /^\d+\.\d+\.\d+$/, `${name} must use an exact semver pin`);
  }
});
