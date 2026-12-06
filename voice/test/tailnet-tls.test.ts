import type { TestContext } from 'node:test';
import type { AddressInfo } from 'node:net';
import type { AuthRequestLike, TailnetAuthOptions } from '../src/auth.ts';
import type { TailnetWhois, TailnetWhoisOptions } from '../src/tailnet-whois.ts';
type WhoisExec = NonNullable<TailnetWhoisOptions['execFileImpl']>;
type WhoisArgs = [string, readonly string[], import('node:child_process').ExecFileOptions, (error: unknown, stdout: string, stderr?: string) => void];
interface PeerFixture { Node: { MachineAuthorized?: boolean; Addresses?: unknown; Tags?: unknown; Hostinfo?: unknown }; UserProfile: { LoginName?: string } }
interface FixtureExtras { leafDays?: number; throwWhois?: boolean; result?: import('../src/tailnet-whois.ts').AuthResult; telemetry?: Record<string, unknown>; options?: Record<string, unknown>; useMain?: boolean }
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { normalizeIp, isTailscaleIpv4, isTailscaleIp, formatAddrPort, createTailnetWhois } from '../src/tailnet-whois.ts';
import { authorizeTailnetRequest } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createAppServer, loadTailnetTlsCredentials, main } from '../src/server.ts';
import { VoiceInbox } from '../src/inbox.ts';
import { initCa, issueLeaf, verifyChain, runCli, runRogueTest } from '../scripts/tailnet-tls.ts';

const host = 'voice.example.test', ip = '100.64.0.1', login = 'user@example.com';
const token = 'fake-test-internal-token';
const peerWhoisFixture = JSON.parse(readFileSync(new URL('./fixtures/tailnet-peer-whois.json', import.meta.url), 'utf8'));
function tempDir(t: TestContext) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'voice-tls-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function peer(address = '100.64.0.2'): PeerFixture {
  return { Node: { MachineAuthorized: true, Addresses: [`${address}/32`] }, UserProfile: { LoginName: ' USER@EXAMPLE.COM ' } };
}
function whoisOptions(extra: Partial<TailnetWhoisOptions> = {}) {
  return { tailscaleBin: '/fake/tailscale', allowedLogin: login, timeoutMs: 2000, positiveTtlMs: 30000, ...extra };
}
function fakeWhois(value: unknown, extra: Partial<TailnetWhoisOptions> = {}) {
  const calls: WhoisArgs[] = [];
  const whois = createTailnetWhois(whoisOptions({ execFileImpl: ((...args: WhoisArgs) => {
    calls.push(args); (args.at(-1) as WhoisArgs[3])(null, JSON.stringify(value));
  }) as unknown as WhoisExec, ...extra }));
  return { whois, calls };
}

test('IP normalization and validation preserve the overlay-only boundary', () => {
  for (const value of ['100.64.0.1', '100.127.255.254', '::ffff:100.80.1.2', 'fd7a:115c:a1e0::1', 'FD7A:115C:A1E0:0:0:0:0:2']) assert.equal(isTailscaleIp(value), true, value);
  for (const value of ['0.0.0.0', '::', '::1', '127.0.0.1', '100.63.255.255', '100.128.0.0', '192.168.1.1', '8.8.8.8', 'fe80::1', '', undefined, '100.064.0.1', '100.64.0.999', 'fd7a:115c:a1e0::1%en0']) assert.equal(isTailscaleIp(value), false, String(value));
  assert.equal(isTailscaleIpv4('::ffff:100.64.0.1'), false);
  assert.equal(normalizeIp('::ffff:100.80.1.2'), '100.80.1.2');
  assert.equal(normalizeIp('fd7a:115c:a1e0::1'), 'fd7a:115c:a1e0:0000:0000:0000:0000:0001');
  assert.equal(normalizeIp('::'), '0000:0000:0000:0000:0000:0000:0000:0000');
  assert.equal(normalizeIp('::ffff:6440:1'), '0000:0000:0000:0000:0000:ffff:6440:0001');
  assert.equal(normalizeIp('fd7a:115c:a1e0::100.64.0.2'), 'fd7a:115c:a1e0:0000:0000:0000:6440:0002');
  assert.equal(formatAddrPort('fd7a:115c:a1e0::2', 54321), '[fd7a:115c:a1e0::2]:54321');
  assert.equal(formatAddrPort('100.64.0.2', 54321), '100.64.0.2:54321');
});

test('whois uses execFile with bounded output, timeout and CLI environment', async () => {
  const { whois, calls } = fakeWhois(peer());
  assert.deepEqual(await whois.lookup('::ffff:100.64.0.2', 54321), { ok: true, via: 'tailnet_whois' });
  assert.equal(calls[0][0], '/fake/tailscale');
  assert.deepEqual(calls[0][1], ['whois', '--json', '--proto=tcp', '100.64.0.2:54321']);
  assert.equal(calls[0][2].env!.TAILSCALE_BE_CLI, '1');
  assert.equal(calls[0][2].timeout, 2000); assert.equal(calls[0][2].maxBuffer, 256 * 1024);
  assert.equal(calls[0][2].encoding, 'utf8'); assert.equal(calls[0][2].shell, undefined);
  const v6 = fakeWhois(peer('fd7a:115c:a1e0::2'));
  assert.equal((await v6.whois.lookup('fd7a:115c:a1e0:0::2', 54321)).ok, true);
  assert.equal(v6.calls[0][1][3], '[fd7a:115c:a1e0:0000:0000:0000:0000:0002]:54321');
});

test('whois allows a matching peer with MachineAuthorized omitted', async () => {
  assert.equal(Object.hasOwn(peerWhoisFixture.Node, 'MachineAuthorized'), false);
  assert.deepEqual(await fakeWhois(peerWhoisFixture).whois.lookup('100.64.0.2', 54321),
    { ok: true, via: 'tailnet_whois' });
});

for (const [reason, mutate] of [
  ['whois_login_mismatch', p => { p.UserProfile.LoginName = 'other@example.com'; }],
  ['whois_login_mismatch', p => { delete p.UserProfile.LoginName; }],
  ['whois_tagged_node', p => { p.Node.Tags = ['tag:server']; }],
  ['whois_tagged_node', p => { p.Node.Tags = 'malformed'; }],
  ['whois_unauthorized_node', p => { p.Node.MachineAuthorized = false; }],
  ['whois_sharee_node', p => { p.Node.Hostinfo = { ShareeNode: true }; }],
  ['whois_address_mismatch', p => { p.Node.Addresses = [null, '100.64.0.99/32']; }],
  ['whois_address_mismatch', p => { delete p.Node.Addresses; }],
] as [string, (p: PeerFixture) => void][]) test(`whois denies ${reason}: ${mutate}`, async () => {
  const value = structuredClone(peerWhoisFixture); mutate(value);
  assert.deepEqual(await fakeWhois(value).whois.lookup('100.64.0.2', 54321), { ok: false, kind: 'denied', reason });
});

test('whois rejects non-overlay peers and invalid ports without spawning', async () => {
  const { whois, calls } = fakeWhois(peer());
  for (const address of ['127.0.0.1', '192.168.1.5', undefined]) assert.equal((await whois.lookup(address as string, 54321)).reason, 'non_tailscale_peer');
  for (const port of [undefined, 0, -1, 65536, 1.5, '443']) assert.equal((await whois.lookup('100.64.0.2', port as number)).reason, 'non_tailscale_peer');
  assert.equal(calls.length, 0);
  assert.equal((await createTailnetWhois(whoisOptions()).lookup('127.0.0.1', 443)).ok, false);
  assert.equal((await fakeWhois(peer(), { allowedLogin: '' }).whois.lookup('100.64.0.2', 443)).reason, 'whois_login_mismatch');
});

test('whois permits absent, empty and null tags but never malformed identity objects', async () => {
  for (const Tags of [[], null]) {
    const value = peer(); value.Node.Tags = Tags;
    assert.equal((await fakeWhois(value).whois.lookup('100.64.0.2', 443)).ok, true);
  }
  for (const value of [null, {}, { Node: [] }, { Node: {}, UserProfile: [] }, { Node: 'bad', UserProfile: {} }, { Node: {}, UserProfile: 'bad' }]) {
    assert.equal((await fakeWhois(value).whois.lookup('100.64.0.2', 443)).reason, 'whois_parse_error');
  }
});

test('whois errors fail closed, discard stderr and are never cached', async () => {
  for (const [error, stdout, reason] of [
    [{ code: 1 }, '', 'whois_exec_error'], [{ killed: true }, '', 'whois_timeout'],
    [{ signal: 'SIGTERM' }, '', 'whois_timeout'], [{ code: 'ETIMEDOUT' }, '', 'whois_timeout'],
    [null, '{bad json', 'whois_parse_error'],
  ] as [unknown, string, string][]) {
    let calls = 0;
    const whois = createTailnetWhois(whoisOptions({ execFileImpl: ((...args: WhoisArgs) => { calls++; (args.at(-1) as WhoisArgs[3])(error, stdout, 'private peer data'); }) as unknown as WhoisExec }));
    assert.deepEqual(await whois.lookup('100.64.0.2', 443), { ok: false, kind: 'whois_failed', reason });
    await whois.lookup('100.64.0.2', 443); assert.equal(calls, 2);
  }
  const throwing = createTailnetWhois(whoisOptions({ execFileImpl: (() => { throw new Error('private message'); }) as unknown as WhoisExec }));
  assert.equal((await throwing.lookup('100.64.0.2', 443)).reason, 'whois_exec_error');
});

test('positive and negative TTLs, eviction, singleflight and subprocess cap are bounded', async () => {
  let now = 0;
  const allowed = fakeWhois(peer(), { now: () => now });
  await allowed.whois.lookup('100.64.0.2', 1234); now = 29999;
  await allowed.whois.lookup('100.64.0.2', 5678); assert.equal(allowed.calls.length, 1);
  now = 30000; await allowed.whois.lookup('100.64.0.2', 5678); assert.equal(allowed.calls.length, 2);
  const value = peer(); value.UserProfile.LoginName = 'other@example.com';
  const denied = fakeWhois(value, { now: () => now });
  await denied.whois.lookup('100.64.0.2', 1234); now += 9999;
  await denied.whois.lookup('100.64.0.2', 5678); assert.equal(denied.calls.length, 1);
  now++; await denied.whois.lookup('100.64.0.2', 5678); assert.equal(denied.calls.length, 2);
  allowed.whois.clearCache(); await allowed.whois.lookup('100.64.0.2', 1234); assert.equal(allowed.calls.length, 3);
  const evicted = fakeWhois(value);
  for (let n = 1; n <= 65; n++) await evicted.whois.lookup(`100.64.0.${n}`, 443);
  await evicted.whois.lookup('100.64.0.1', 443); assert.equal(evicted.calls.length, 66);
  const callbacks: WhoisArgs[3][] = [];
  const capped = createTailnetWhois(whoisOptions({ execFileImpl: ((...args: WhoisArgs) => { callbacks.push(args.at(-1) as WhoisArgs[3]); }) as unknown as WhoisExec }));
  const pending = [1, 2, 3, 4].map(n => capped.lookup(`100.64.0.${n}`, 443));
  const duplicate = capped.lookup('100.64.0.2', 5555);
  assert.equal(callbacks.length, 4);
  assert.equal((await capped.lookup('100.64.0.5', 443)).reason, 'whois_overloaded');
  capped.clearCache();
  callbacks.forEach((cb, n) => cb(null, JSON.stringify(peer(`100.64.0.${n + 1}`))));
  for (const result of await Promise.all([...pending, duplicate])) assert.equal(result.ok, true);
  const fresh = capped.lookup('100.64.0.2', 443); assert.equal(callbacks.length, 5);
  callbacks[4](null, JSON.stringify(peer())); await fresh;
});

function authRequest(headers: Record<string, unknown> = {}, method = 'GET'): AuthRequestLike {
  return { method, headers, socket: { remoteAddress: '100.64.0.2', remotePort: 54321 } } as AuthRequestLike;
}
test('tailnet authorization validates all Host, Origin and proxy-header paths before whois', async () => {
  let calls = 0;
  const whois = { lookup: async () => { calls++; return { ok: true }; } } as unknown as TailnetWhois;
  const options = { tailscaleHost: host, bindHost: ip, port: 4792, whois };
  for (const name of ['tailscale-user-login', 'tailscale-user-name', 'x-forwarded-for', 'x-forwarded-host', 'forwarded', 'Forwarded']) {
    assert.equal((await authorizeTailnetRequest(authRequest({ host: `${host}:4792`, [name]: '' }), options)).reason, 'proxy_header_rejected');
  }
  for (const badHost of [undefined, ['voice.example.test:4792'], host, `${host}:443`, `evil.example:4792`]) assert.equal((await authorizeTailnetRequest(authRequest({ host: badHost }), options)).reason, 'host_mismatch');
  for (const origin of [undefined, ['https://voice.example.test:4792'], `http://${host}:4792`, `https://evil.example:4792`]) {
    assert.equal((await authorizeTailnetRequest(authRequest({ host: `${host}:4792`, origin }, 'POST'), options)).reason, 'origin_mismatch');
  }
  assert.equal(calls, 0);
  for (const method of ['GET', 'HEAD', 'POST', 'DELETE']) assert.equal((await authorizeTailnetRequest(authRequest({ host: `${host.toUpperCase()}:4792`, origin: `https://${host}:4792` }, method), options)).ok, true);
  assert.equal((await authorizeTailnetRequest(authRequest({ host: `${ip}:4792` }), options)).ok, true);
  for (const authority of [host, `${host}:443`, ip, `${ip}:443`]) assert.equal((await authorizeTailnetRequest(authRequest({ host: authority, origin: `https://${host}` }, 'POST'), { ...options, port: 443 })).ok, true);
  assert.equal((await authorizeTailnetRequest(authRequest({ host: '[fd7a:115c:a1e0::1]:4792' }), { ...options, bindHost: 'fd7a:115c:a1e0::1' })).ok, true);
  assert.equal((await authorizeTailnetRequest(authRequest({ host: `${host}:4792` }), { ...options, whois: { lookup: async () => ({ ok: false, kind: 'whois_failed', reason: 'whois_exec_error' }) } as unknown as TailnetWhois })).status, 403);
});

function certs(t: TestContext, extra: Partial<Parameters<typeof initCa>[0]> = {}) {
  const dir = tempDir(t); initCa({ dir, host, ip, encryptCaKey: false, ...extra });
  return dir;
}
test('CA and rotated leaves have private modes, constrained names and unchanged CA identity', t => {
  const dir = certs(t), options = { dir, host, ip };
  assert.equal(lstatSync(dir).mode & 0o777, 0o700);
  for (const name of ['ca.key', 'leaf.key', 'leaf.pem']) assert.equal(lstatSync(path.join(dir, name)).mode & 0o777, 0o600);
  for (const name of ['ca.pem', 'ca.cer']) assert.equal(lstatSync(path.join(dir, name)).mode & 0o777, 0o644);
  const ca = readFileSync(path.join(dir, 'ca.pem')), caKey = readFileSync(path.join(dir, 'ca.key')), old = readFileSync(path.join(dir, 'leaf.key'));
  issueLeaf(options); assert.notDeepEqual(readFileSync(path.join(dir, 'leaf.key')), old);
  assert.deepEqual(readFileSync(path.join(dir, 'ca.pem')), ca); assert.deepEqual(readFileSync(path.join(dir, 'ca.key')), caKey);
  assert.ok(verifyChain(options).validToMs > Date.now());
  assert.throws(() => initCa({ ...options, encryptCaKey: false }), /already exists/);
  assert.throws(() => issueLeaf({ ...options, host: 'example.com' }), /OpenSSL command failed/);
  assert.ok(verifyChain(options));
  assert.throws(() => verifyChain({ ...options, now: () => Date.now() + 100 * 86400000 }), /Invalid CA or leaf/);
  assert.throws(() => verifyChain({ ...options, host: 'wrong.example.test' }), /Invalid CA or leaf/);
  assert.throws(() => verifyChain({ ...options, ip: '100.64.0.99' }), /Invalid CA or leaf/);
  chmodSync(dir, 0o500); assert.throws(() => verifyChain(options), /0700/); chmodSync(dir, 0o700);
  chmodSync(path.join(dir, 'leaf.key'), 0o644); assert.throws(() => verifyChain(options), /Cannot load/);
});

test('encrypted CA generation and renewal use a private passphrase file', t => {
  const dir = tempDir(t), passphraseFile = path.join(dir, 'passphrase');
  writeFileSync(passphraseFile, 'fixture-only-passphrase\n', { mode: 0o600 });
  const opensslBin = process.env.VOICE_OPENSSL_BIN || 'openssl';
  initCa({ dir, host, ip, passphraseFile, opensslBin });
  assert.match(readFileSync(path.join(dir, 'ca.key'), 'utf8'), /ENCRYPTED PRIVATE KEY/);
  issueLeaf({ dir, host, ip, passphraseFile, leafDays: 5, opensslBin });
  assert.ok(verifyChain({ dir, host, ip, opensslBin }));
});

test('certificate helpers reject unsafe inputs and missing OpenSSL', t => {
  const dir = tempDir(t);
  for (const badHost of ['localhost', '*.example.test', 'voice.example.test\n[evil]', '-bad.example.test', 'a'.repeat(64) + '.test']) assert.throws(() => initCa({ dir, host: badHost, ip, encryptCaKey: false }), /FQDN/);
  for (const badIp of ['127.0.0.1', 'fd7a:115c:a1e0::1', '0.0.0.0']) assert.throws(() => initCa({ dir, host, ip: badIp, encryptCaKey: false }), /IPv4/);
  for (const caDays of [0, 1826, 1.5]) assert.throws(() => initCa({ dir, host, ip, caDays, encryptCaKey: false }), /CA lifetime/);
  assert.throws(() => initCa({ dir, host, ip, encryptCaKey: false, opensslBin: '/missing/openssl' }), /openssl binary not found/);
  const ready = certs(t);
  for (const leafDays of [0, 91, 1.5]) assert.throws(() => issueLeaf({ dir: ready, host, ip, leafDays }), /Leaf lifetime/);
});

test('root constraints reject rogue DNS, IPv4, IPv6 and mixed SAN certificates', t => {
  const dir = certs(t);
  for (const san of ['DNS:example.com', 'IP:100.64.0.99', 'IP:2001:db8::1', `IP:${ip},DNS:example.com`]) {
    const ext = path.join(dir, 'rogue.cnf'), csr = path.join(dir, 'rogue.csr'), out = path.join(dir, 'rogue.pem');
    writeFileSync(ext, `[req]\nprompt=no\ndistinguished_name=dn\n[dn]\nCN=example.com\n[leaf]\nbasicConstraints=critical,CA:false\nsubjectAltName=${san}\n`);
    execFileSync('openssl', ['req', '-new', '-key', path.join(dir, 'leaf.key'), '-config', ext, '-out', csr]);
    execFileSync('openssl', ['x509', '-req', '-in', csr, '-CA', path.join(dir, 'ca.pem'), '-CAkey', path.join(dir, 'ca.key'), '-set_serial', '42', '-days', '1', '-extfile', ext, '-extensions', 'leaf', '-out', out], { stdio: 'pipe' });
    const result = spawnSync('openssl', ['verify', '-CAfile', path.join(dir, 'ca.pem'), out], { encoding: 'utf8' });
    assert.notEqual(result.status, 0, san); assert.match(result.stderr + result.stdout, /subtree|constraint/i);
  }
});

test('CLI dispatch is testable without prompting, and reports invalid commands', t => {
  const calls: { name: string; options: Parameters<typeof initCa>[0] }[] = [];
  const commands = Object.fromEntries(['init', 'renew', 'verify', 'rogue-test'].map(name => [name, (options: Parameters<typeof initCa>[0]) => { calls.push({ name, options }); }]));
  for (const command of Object.keys(commands)) runCli([command], {}, commands);
  assert.equal(calls.length, 4);
  runCli(['init'], { VOICE_TAILNET_TLS_DIR: '/fake/tls', TAILSCALE_HOST: host, VOICE_TAILNET_TLS_BIND: ip, VOICE_OPENSSL_BIN: '/fake/openssl' }, commands);
  assert.equal(calls.at(-1)!.options.opensslBin, '/fake/openssl');
  runCli(['init'], { VOICE_STATE_DIR: '/fake/state' }, commands); assert.equal(calls.at(-1)!.options.dir, '/fake/state/tls');
  for (const argv of [[], ['bad'], ['init', 'extra']]) assert.throws(() => runCli(argv, {}), /Usage/);
  const dir = certs(t), env = { VOICE_TAILNET_TLS_DIR: dir, TAILSCALE_HOST: host, VOICE_TAILNET_TLS_BIND: ip };
  runCli(['renew'], env); assert.ok(runCli(['verify'], env));
  const cli = spawnSync(process.execPath, ['voice/scripts/tailnet-tls.ts', 'bad'], { encoding: 'utf8' });
  assert.equal(cli.status, 1); assert.match(cli.stderr, /Usage/);
});

test('rogue-test binds only the overlay IP and cleans ephemeral material on close and error', t => {
  const dir = certs(t); let handler: Parameters<NonNullable<Parameters<typeof runRogueTest>[0]['createServerImpl']>>[1] | undefined, printed: string | undefined;
  class FakeServer extends EventEmitter {
    listen(port: number, address: string, cb: () => void) { assert.equal(port, 4793); assert.equal(address, ip); cb(); }
    close() { this.emit('close'); }
    closeAllConnections() {}
  }
  const createServerImpl: NonNullable<Parameters<typeof runRogueTest>[0]['createServerImpl']> = (options, requestHandler) => { handler = requestHandler; assert.match(options.cert, /CERTIFICATE/); return new FakeServer(); };
  const rogue = runRogueTest({ dir, ip, createServerImpl, print: text => { printed = text; } });
  assert.match(printed!, /https:\/\/100.64.0.1:4793/); assert.equal(existsSync(rogue.temp), true);
  let drained = false, body;
  handler!({ resume: () => { drained = true; } }, { end: text => { body = text; } });
  assert.equal(drained, true); assert.match(body!, /Safari must reject/);
  rogue.close(); assert.equal(existsSync(rogue.temp), false);
  const failed = runRogueTest({ dir, ip, createServerImpl, print: () => {} }); failed.server.emit('error', new Error('fake failure'));
  assert.equal(existsSync(failed.temp), false);
  assert.throws(() => runRogueTest({ dir, ip, opensslBin: '/missing/openssl' }), /not found/);
  for (const options of [{ ip: '127.0.0.1' }, { port: -1 }, { port: 65536 }, { port: 1.5 }]) assert.throws(() => runRogueTest({ dir, ip, ...options }), /Invalid rogue-test/);
});

class FakeSideband extends EventTarget {
  readyState = 0;
  constructor() { super(); queueMicrotask(() => { this.readyState = 1; this.dispatchEvent(new Event('open')); this.emit({ type: 'session.started' }); }); }
  emit(event: unknown) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(event) })); }
  send(text: string) { if (JSON.parse(text).type === 'session.close') queueMicrotask(() => this.emit({ type: 'session.closed' })); }
  close() { this.readyState = 3; }
}
async function fixture(t: TestContext, extra: FixtureExtras = {}) {
  const dir = certs(t, { leafDays: extra.leafDays ?? 90 });
  const stateDir = path.join(dir, 'state'); mkdirSync(stateDir, { mode: 0o700 });
  const config = loadConfig({ PORT: '0', VOICE_MODE: 'client', VOICE_STATE_DIR: stateDir, VOICE_SETTINGS_PATH: path.join(stateDir, 'settings.json'),
    VOICE_TAILNET_TLS: '1', VOICE_TAILNET_TLS_BIND: ip, VOICE_TAILNET_TLS_PORT: '0', TAILSCALE_HOST: host, ALLOWED_TAILSCALE_LOGIN: login,
    VOICE_TAILNET_TLS_CERT: path.join(dir, 'leaf.pem'), VOICE_TAILNET_TLS_KEY: path.join(dir, 'leaf.key') });
  config.tailnetTls.bindHost = '127.0.0.1';
  let calls = 0, cleared = 0;
  const logs: { event?: string; errorClass?: string; daysRemaining?: number }[] = [], events: [string, Record<string, unknown>][] = [];
  const options = { config, apiKey: 'fake-offline-api-key', hookToken: token, canvasToken: token, allowLoopbackTlsForTest: true,
    tailnetWhois: { lookup: async () => { calls++; if (extra.throwWhois) throw new Error('private whois failure'); return extra.result ?? { ok: true, via: 'tailnet_whois' }; }, clearCache: () => { cleared++; } },
    telemetry: { log: (...args: [string, Record<string, unknown>]) => events.push(args), counter: () => {}, close: () => {}, ...extra.telemetry } as unknown as import('../src/telemetry.ts').TelemetryClient,
    log: (entry: typeof logs[number]) => logs.push(entry), WebSocketImpl: FakeSideband as unknown as typeof WebSocket, transport: { send: async () => ({ status: 'sent' }) },
    readOrchestratorStatus: async () => ({ state: 'idle' }),
    fetchImpl: async () => new Response(JSON.stringify({ session: { id: 'live_tls_test' }, transport: { type: 'webrtc', sdp: 'v=0\r\ns=fake-answer\r\n' } }), { status: 201 }), ...extra.options };
  let server: Omit<ReturnType<typeof createAppServer>, 'tlsServer'> & { tlsServer: https.Server };
  if (extra.useMain) server = main({ config, apiKey: options.apiKey, log: options.log, createServer: () => createAppServer(options) }) as unknown as typeof server;
  else { server = createAppServer(options) as unknown as typeof server; server.listen(0, '127.0.0.1'); }
  t.after(async () => {
    await server.shutdown();
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  });
  await once(server, 'listening');
  if (!extra.useMain) server.tlsServer!.listen(0, '127.0.0.1');
  if (!server.tlsServer!.listening) await once(server.tlsServer, 'listening');
  const port = (server.tlsServer!.address() as AddressInfo).port, authority = `${host}:${port}`;
  const request = (url = '/api/health', { headers = {}, method = 'GET', body, sse = false }: { headers?: import('node:http').OutgoingHttpHeaders; method?: string; body?: string; sse?: boolean } = {}) => new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
    const req = https.request({ host: '127.0.0.1', port, path: url, method, servername: host,
      ca: readFileSync(path.join(dir, 'ca.pem')), rejectUnauthorized: true, agent: false,
      headers: { Host: authority, ...headers } }, res => {
      if (sse) { res.once('data', chunk => { resolve({ status: res.statusCode, body: String(chunk) }); res.destroy(); }); return; }
      let text = ''; res.on('data', chunk => { text += chunk; }); res.on('end', () => resolve({ status: res.statusCode, body: text }));
    });
    req.on('error', reject); req.end(body);
  });
  return { dir, config, server, logs, events, request, authority, calls: () => calls, cleared: () => cleared,
    local: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

test('verified TLS serves dashboard, health, canvas, SSE and session creation', async t => {
  const f = await fixture(t, { useMain: true });
  for (const url of ['/', '/api/health', '/api/canvas']) assert.equal((await f.request(url)).status, 200);
  const sse = await f.request('/api/canvas/events', { sse: true }); assert.equal(sse.status, 200); assert.match(sse.body, /event:/);
  const session = await f.request('/api/session', { method: 'POST', headers: { Origin: `https://${f.authority}` }, body: JSON.stringify({ sdp: 'v=0\r\ns=fake-offer\r\n' }) });
  assert.equal(session.status, 201); assert.match(session.body, /live_tls_test/);
  assert.ok(f.logs.some(row => row.event === 'server.tailnet_listening'));
  assert.equal(f.server.tlsServer!.requestTimeout, 30000); assert.equal(f.server.tlsServer!.headersTimeout, 15000);
});

test('TLS prechecks reject spoofed headers, Host, Origin and every internal route without whois', async t => {
  const f = await fixture(t);
  for (const headers of [{ 'tailscale-user-login': login }, { 'x-forwarded-for': ip }, { Forwarded: 'for=example' }, { Host: 'evil.example:4792' }]) assert.equal((await f.request('/api/health', { headers })).status, 403);
  for (const headers of [{}, { Origin: 'https://evil.example' }]) assert.equal((await f.request('/api/session', { method: 'POST', headers, body: '{}' })).status, 403);
  for (const url of ['/internal', '/internal/', '/internal/notice', '/internal/escalation-result', '/internal/question', '/internal/question/q-fixture/wait', '/internal/hook/state', '/internal/hook/stop', '/internal/canvas', '/internal/canvas/render', '/internal/canvas/close', '/internal/canvas/navigate', '/internal/canvas/action-status', '/internal/canvas/wait', '/internal%2fcanvas']) {
    assert.equal((await f.request(url, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: '{}' })).status, 403);
  }
  assert.equal(f.calls(), 0);
  for (const errorClass of ['proxy_header_rejected', 'host_mismatch', 'origin_mismatch', 'internal_route_blocked']) assert.ok(f.logs.some(row => row.event === 'auth.denied' && row.errorClass === errorClass));
  const local = await fetch(`${f.local}/api/health`); assert.equal(local.status, 200); await local.arrayBuffer();
  const hook = await fetch(`${f.local}/internal/hook/state`, { method: 'POST', headers: { Authorization: `Bearer ${token}` },
    body: JSON.stringify({ sessionId: 'fake-session', terminalId: 'orch', interactivePid: 42, hookEvent: 'Stop' }) });
  assert.equal(hook.status, 200); await hook.arrayBuffer();
  const canvas = await fetch(`${f.local}/internal/canvas`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(canvas.status, 200); await canvas.arrayBuffer();
  const authCount = f.events.filter(([name]) => name.startsWith('auth.')).length;
  await new Promise((resolve, reject) => {
    http.get(`${f.local}/api/health`, { headers: { Host: 'evil.example' } }, res => {
      assert.equal(res.statusCode, 403); res.resume(); res.once('end', resolve);
    }).once('error', reject);
  });
  assert.equal(f.events.filter(([name]) => name.startsWith('auth.')).length, authCount);
});

for (const [kind, reason, event] of [['denied', 'whois_login_mismatch', 'auth.denied'], ['whois_failed', 'whois_exec_error', 'auth.whois_failed']] as const) {
  test(`TLS fails closed and emits static telemetry for ${reason}`, async t => {
    const f = await fixture(t, { result: { ok: false, kind, reason } });
    assert.equal((await f.request()).status, 403);
    assert.deepEqual(f.events.filter(([name]) => name.startsWith('auth.')), [[event, { error_class: reason, 'http.status_code': 403 }]]);
    assert.ok(f.logs.some(row => row.event === event && row.errorClass === reason));
  });
}

test('unexpected authorization exceptions return a clean error without route execution', async t => {
  const f = await fixture(t, { throwWhois: true });
  const result = await f.request(); assert.equal(result.status, 500); assert.doesNotMatch(result.body, /private/);
});

test('credential loading rejects expired/future, insecure, symlinked and mismatched material', t => {
  const dir = certs(t), config = { tailnetTls: { keyPath: path.join(dir, 'leaf.key'), certPath: path.join(dir, 'leaf.pem') } };
  const x509 = new X509Certificate(readFileSync(config.tailnetTls.certPath));
  assert.throws(() => loadTailnetTlsCredentials(config, { now: () => Date.parse(x509.validTo) }), /expired/);
  assert.throws(() => loadTailnetTlsCredentials(config, { now: () => Date.parse(x509.validFrom) - 1 }), /not yet valid/);
  chmodSync(config.tailnetTls.keyPath, 0o644); assert.throws(() => loadTailnetTlsCredentials(config), /Cannot load/); chmodSync(config.tailnetTls.keyPath, 0o600);
  const link = path.join(dir, 'linked.key'); symlinkSync(config.tailnetTls.keyPath, link);
  assert.throws(() => loadTailnetTlsCredentials({ tailnetTls: { ...config.tailnetTls, keyPath: link } }), /Cannot load/);
  const key = execFileSync('openssl', ['ecparam', '-name', 'prime256v1', '-genkey', '-noout']);
  writeFileSync(config.tailnetTls.keyPath, key); assert.throws(() => loadTailnetTlsCredentials(config));
});

test('expiry warning runs at startup and daily, including expired certificates while running', async t => {
  let clock: number | undefined;
  t.mock.timers.enable({ apis: ['setInterval'] });
  const f = await fixture(t, { leafDays: 5, options: { now: () => clock ?? Date.now() } });
  clock = Date.now();
  assert.deepEqual(f.events[0], ['tls.cert_expiring', { error_class: 'cert_expiring_soon' }]);
  assert.ok(f.logs.some(row => row.daysRemaining !== undefined && row.daysRemaining <= 5));
  clock += 6 * 86400000; t.mock.timers.tick(86400000);
  assert.ok(f.events.some(([event, attrs]) => event === 'tls.cert_expiring' && attrs.error_class === 'cert_expired'));
  assert.ok(f.logs.some(row => row.errorClass === 'cert_expired' && row.daysRemaining === 0));
  await f.server.shutdown(); assert.equal(f.server.tlsServer!.listening, false); assert.ok(f.cleared() > 0);
});

test('factory refuses non-overlay binds, even with the narrow loopback test override', t => {
  const config = loadConfig({});
  for (const bindHost of ['0.0.0.0', '::', '192.168.1.1', '127.0.0.1']) assert.throws(() => createAppServer({ readManagedTerminalsImpl: async () => [], config: { ...config, tailnetTls: { enabled: true, bindHost } }, apiKey: 'fake', log: () => {} }), /must bind/);
  assert.throws(() => createAppServer({ readManagedTerminalsImpl: async () => [], config: { ...config, tailnetTls: { enabled: true, bindHost: '0.0.0.0' } }, apiKey: 'fake', log: () => {}, allowLoopbackTlsForTest: true }), /must bind/);
});

for (const listener of ['loopback', 'tailnet']) test(`fatal ${listener} listener errors tear down both listeners`, async t => {
  const f = await fixture(t);
  (listener === 'loopback' ? f.server : f.server.tlsServer).emit('error', new Error('fake listener error'));
  assert.equal(f.server.listening, false); assert.equal(f.server.tlsServer!.listening, false);
});

test('startup never binds TLS after inbox initialization fails', async t => {
  const dir = certs(t), stateDir = path.join(dir, 'state'); mkdirSync(stateDir, { mode: 0o700 });
  const config = { ...loadConfig({ PORT: '0', VOICE_MODE: 'client', VOICE_STATE_DIR: stateDir, VOICE_SETTINGS_PATH: path.join(stateDir, 'settings.json') }),
    tailnetTls: { enabled: true, bindHost: '127.0.0.1', port: 0, keyPath: path.join(dir, 'leaf.key'), certPath: path.join(dir, 'leaf.pem') } };
  t.mock.method(VoiceInbox.prototype, 'initialize', () => { throw new Error('fake inbox failure'); });
  let server: Omit<ReturnType<typeof createAppServer>, 'tlsServer'> & { tlsServer: https.Server };
  const previous = process.exitCode;
  t.after(() => { process.exitCode = previous; });
  server = main({ config, apiKey: 'fake', log: () => {}, createServer: options => createAppServer({ readManagedTerminalsImpl: async () => [], ...options, hookToken: token, canvasToken: token, allowLoopbackTlsForTest: true, tailnetWhois: { lookup: async () => ({ ok: true }), clearCache() {} }, transport: {} }) }) as unknown as typeof server;
  await new Promise(resolve => server.once('error', resolve));
  assert.equal(server.listening, false); assert.equal(server.tlsServer!.listening, false); assert.equal(process.exitCode, 1);
  await server.shutdown();
});

test('main signal shutdown closes both listeners', async t => {
  const f = await fixture(t, { useMain: true });
  const stop = process.listeners('SIGTERM').at(-1) as () => Promise<void>;
  await stop(); await stop(); assert.equal(f.server.listening, false); assert.equal(f.server.tlsServer!.listening, false);
});
