import type { EventEmitter } from 'node:events';
interface TlsOptions { dir: string; host: string; ip: string; opensslBin?: string; passphraseFile?: string }
interface RogueServer extends EventEmitter { listen: (port: number, ip: string, ready: () => void) => unknown; close: () => unknown; closeAllConnections: () => unknown }
type RogueServerFactory = (options: { key: string; cert: string; minVersion: 'TLSv1.2' }, handler: (req: { resume: () => unknown }, res: { end: (text: string) => unknown }) => void) => RogueServer;
import { execFileSync } from 'node:child_process';
import { X509Certificate, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadPrivateFile } from '../src/config.ts';
import { ensureStateDirectory, writePrivateText } from '../src/private-state.ts';
import { isTailscaleIpv4 } from '../src/tailnet-whois.ts';

const caName = 'Console Voice Local CA';

function validateNames(host: string, ip: string) {
  if (typeof host !== 'string' || host.length > 253
      || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/i.test(host)) throw new Error('Expected a literal FQDN');
  if (!isTailscaleIpv4(ip)) throw new Error('Expected a literal Tailscale IPv4 address');
}

function openssl(bin: string, args: string[], passphraseFile?: string) {
  try {
    return execFileSync(bin, args, { encoding: 'utf8', stdio: [passphraseFile ? 'ignore' : 'inherit', 'pipe', 'pipe'], maxBuffer: 1024 * 1024 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('openssl binary not found; install OpenSSL or set VOICE_OPENSSL_BIN');
    throw new Error('OpenSSL command failed; check certificate inputs and passphrase or set VOICE_OPENSSL_BIN');
  }
}

const passIn = (passphraseFile?: string) => passphraseFile ? ['-passin', `file:${passphraseFile}`] : [];
function temporary<T>(run: (temp: string) => T): T {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'console-voice-tls-'));
  try { return run(temp); } finally { rmSync(temp, { recursive: true, force: true }); }
}

function mintLeaf({ dir, host, san, leafDays, temp, opensslBin = 'openssl', passphraseFile }: Omit<TlsOptions, 'ip'> & { san: string; leafDays: number; temp: string }) {
  if (!Number.isInteger(leafDays) || leafDays < 1 || leafDays > 90) throw new Error('Leaf lifetime must be 1..90 days');
  const key = openssl(opensslBin, ['ecparam', '-name', 'prime256v1', '-param_enc', 'named_curve', '-genkey', '-noout']);
  const keyFile = path.join(temp, 'leaf.key'), csr = path.join(temp, 'leaf.csr'), ext = path.join(temp, 'leaf.cnf');
  writePrivateText(keyFile, key);
  writePrivateText(ext, `[req]\nprompt = no\ndistinguished_name = dn\n[dn]\nCN = ${host}\n[leaf]\nbasicConstraints = critical, CA:false\nkeyUsage = critical, digitalSignature\nextendedKeyUsage = serverAuth\nsubjectAltName = ${san}\n`);
  openssl(opensslBin, ['req', '-new', '-sha256', '-key', keyFile, '-config', ext, '-out', csr]);
  const cert = openssl(opensslBin, ['x509', '-req', '-sha256', '-in', csr, '-CA', path.join(dir, 'ca.pem'),
    ...passIn(passphraseFile), '-CAkey', path.join(dir, 'ca.key'), '-set_serial', `0x${randomBytes(16).toString('hex')}`,
    '-days', String(leafDays), '-extfile', ext, '-extensions', 'leaf'], passphraseFile);
  return { key, cert };
}

export function initCa({ dir, host, ip, caDays = 1825, leafDays = 90, opensslBin = process.env.VOICE_OPENSSL_BIN || 'openssl', encryptCaKey = true, passphraseFile }: TlsOptions & { caDays?: number; leafDays?: number; encryptCaKey?: boolean }) {
  validateNames(host, ip);
  if (!Number.isInteger(caDays) || caDays < 1 || caDays > 1825) throw new Error('CA lifetime must be 1..1825 days');
  ensureStateDirectory(dir);
  if (['ca.key', 'ca.pem', 'ca.cer', 'leaf.key', 'leaf.pem'].some(file => existsSync(path.join(dir, file)))) throw new Error('TLS material already exists; use renew');
  temporary(temp => {
    const keyFile = path.join(temp, 'ca.key'), config = path.join(temp, 'ca.cnf'), der = path.join(temp, 'ca.cer');
    writePrivateText(config, `[req]\nprompt = no\ndistinguished_name = dn\nx509_extensions = ca\n[dn]\nCN = ${caName}\n[ca]\nbasicConstraints = critical, CA:true, pathlen:0\nkeyUsage = critical, keyCertSign, cRLSign\nnameConstraints = critical, permitted;DNS:${host}, permitted;IP:${ip}/255.255.255.255\n`);
    const encryption = encryptCaKey ? ['-aes256', ...(passphraseFile ? ['-pass', `file:${passphraseFile}`] : [])] : [];
    openssl(opensslBin, ['genpkey', '-algorithm', 'EC', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-pkeyopt', 'ec_param_enc:named_curve', ...encryption, '-out', keyFile], passphraseFile);
    const cert = openssl(opensslBin, ['req', '-new', '-x509', '-sha256', ...(encryptCaKey ? passIn(passphraseFile) : []), '-key', keyFile, '-days', String(caDays), '-config', config], passphraseFile);
    writePrivateText(path.join(dir, 'ca.key'), readFileSync(keyFile));
    writePrivateText(path.join(dir, 'ca.pem'), cert); chmodSync(path.join(dir, 'ca.pem'), 0o644);
    openssl(opensslBin, ['x509', '-in', path.join(dir, 'ca.pem'), '-outform', 'DER', '-out', der]);
    writePrivateText(path.join(dir, 'ca.cer'), readFileSync(der)); chmodSync(path.join(dir, 'ca.cer'), 0o644);
  });
  issueLeaf({ dir, host, ip, leafDays, opensslBin, passphraseFile });
  return verifyChain({ dir, host, ip, opensslBin });
}

export function issueLeaf({ dir, host, ip, leafDays = 90, opensslBin = process.env.VOICE_OPENSSL_BIN || 'openssl', passphraseFile }: TlsOptions & { leafDays?: number }) {
  validateNames(host, ip);
  ensureStateDirectory(dir, { create: false });
  loadPrivateFile(path.join(dir, 'ca.key'), { exactMode: 0o600, requireOwner: true });
  temporary(temp => {
    const { key, cert } = mintLeaf({ dir, host, leafDays, opensslBin, passphraseFile, temp, san: `DNS:${host}, IP:${ip}` });
    const candidate = path.join(temp, 'leaf.pem'); writePrivateText(candidate, cert);
    openssl(opensslBin, ['verify', '-CAfile', path.join(dir, 'ca.pem'), candidate]);
    writePrivateText(path.join(dir, 'leaf.key'), key);
    writePrivateText(path.join(dir, 'leaf.pem'), cert);
  });
}

export function verifyChain({ dir, host, ip, opensslBin = process.env.VOICE_OPENSSL_BIN || 'openssl', now = Date.now }: TlsOptions & { now?: () => number }) {
  validateNames(host, ip);
  ensureStateDirectory(dir, { create: false });
  if ((lstatSync(dir).mode & 0o777) !== 0o700) throw new Error('TLS directory must be mode 0700');
  for (const file of ['ca.key', 'leaf.key', 'leaf.pem']) loadPrivateFile(path.join(dir, file), { exactMode: 0o600, requireOwner: true });
  openssl(opensslBin, ['verify', '-CAfile', path.join(dir, 'ca.pem'), path.join(dir, 'leaf.pem')]);
  const ca = new X509Certificate(readFileSync(path.join(dir, 'ca.pem')));
  const leaf = new X509Certificate(readFileSync(path.join(dir, 'leaf.pem')));
  if (!ca.ca || ca.subject !== `CN=${caName}` || leaf.ca || !leaf.checkHost(host, { subject: 'never', wildcards: false })
      || !leaf.checkIP(ip) || !leaf.keyUsage?.includes('1.3.6.1.5.5.7.3.1')
      || Date.parse(leaf.validTo) <= now() || Date.parse(leaf.validFrom) > now()) throw new Error('Invalid CA or leaf certificate');
  const text = openssl(opensslBin, ['x509', '-in', path.join(dir, 'ca.pem'), '-noout', '-text']);
  if (!/X509v3 Name Constraints: critical/.test(text) || !text.includes(`DNS:${host}`)
      || !text.includes(`IP:${ip}/255.255.255.255`) || !text.includes('CA:TRUE, pathlen:0')) throw new Error('Missing CA name constraints');
  return { validToMs: Date.parse(leaf.validTo) };
}

export function runRogueTest({ dir, ip, port = 4793, opensslBin = process.env.VOICE_OPENSSL_BIN || 'openssl', passphraseFile,
  createServerImpl = https.createServer, print = console.log }: Omit<TlsOptions, 'host'> & { port?: number; createServerImpl?: RogueServerFactory; print?: (text: string) => void }) {
  if (!isTailscaleIpv4(ip) || !Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid rogue-test bind address or port');
  ensureStateDirectory(dir, { create: false });
  loadPrivateFile(path.join(dir, 'ca.key'), { exactMode: 0o600, requireOwner: true });
  const temp = mkdtempSync(path.join(os.tmpdir(), 'console-voice-rogue-'));
  try {
    const { key, cert } = mintLeaf({ dir, host: 'example.com', san: `IP:${ip}, DNS:example.com`, leafDays: 1, temp, opensslBin, passphraseFile });
    const server = createServerImpl({ key, cert, minVersion: 'TLSv1.2' }, (req, res) => {
      req.resume(); res.end('Safari must reject this certificate. Stop this test after checking.');
    });
    const cleanup = () => {
      process.removeListener('SIGINT', close); process.removeListener('SIGTERM', close);
      rmSync(temp, { recursive: true, force: true });
    };
    const close = () => { server.close(); server.closeAllConnections(); cleanup(); };
    server.once('close', cleanup);
    server.once('error', close);
    process.once('SIGINT', close); process.once('SIGTERM', close);
    server.listen(port, ip, () => { print(`Open https://${ip}:${port}/ in Safari; expect a certificate error. Press Ctrl-C to stop.`); });
    return { server, close, temp };
  } catch (error) { rmSync(temp, { recursive: true, force: true }); throw error; }
}

export function runCli(argv: string[], env: NodeJS.ProcessEnv, commands: Record<string, (options: TlsOptions) => unknown> = { init: initCa, renew: issueLeaf, verify: verifyChain, 'rogue-test': runRogueTest }) {
  if (argv.length !== 1 || !['init', 'renew', 'verify', 'rogue-test'].includes(argv[0])) throw new Error('Usage: tailnet-tls.ts init|renew|verify|rogue-test');
  const options = { dir: env.VOICE_TAILNET_TLS_DIR || path.join(env.VOICE_STATE_DIR || path.join(os.homedir(), '.config/console-voice'), 'tls'),
    host: env.TAILSCALE_HOST || '', ip: env.VOICE_TAILNET_TLS_BIND || '', opensslBin: env.VOICE_OPENSSL_BIN || 'openssl' };
  return commands[argv[0]](options);
}

if (process.argv[1] && [import.meta.url, new URL('./tailnet-tls.mjs', import.meta.url).href].includes(pathToFileURL(path.resolve(process.argv[1])).href)) {
  try { runCli(process.argv.slice(2), process.env); }
  catch (error) { process.stderr.write(`${(error as Error).message}\n`); process.exitCode = 1; }
}
