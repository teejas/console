import { execFile } from 'node:child_process';
import { isIPv4, isIPv6 } from 'node:net';

/** @typedef {{ ok: boolean, via?: string, kind?: 'denied' | 'whois_failed', reason?: string, status?: number }} AuthResult */
/** @typedef {{ lookup: (address: string, port: number) => Promise<AuthResult>, clearCache: () => void }} TailnetWhois */

/** @param {unknown} raw @returns {string} */
export function normalizeIp(raw) {
  if (typeof raw !== 'string') return '';
  if (raw.toLowerCase().startsWith('::ffff:') && isIPv4(raw.slice(7))) return raw.slice(7);
  if (!isIPv6(raw) || raw.includes('%')) return raw;
  let ip = raw.toLowerCase();
  if (ip.includes('.')) {
    const colon = ip.lastIndexOf(':');
    const octets = ip.slice(colon + 1).split('.').map(Number);
    ip = `${ip.slice(0, colon)}:${((octets[0] << 8) | octets[1]).toString(16)}:${((octets[2] << 8) | octets[3]).toString(16)}`;
  }
  const [left, right] = ip.split('::');
  const head = left ? left.split(':') : [];
  const tail = right ? right.split(':') : [];
  const groups = right === undefined ? head : [...head, ...Array(8 - head.length - tail.length).fill('0'), ...tail];
  return groups.map(group => group.padStart(4, '0')).join(':');
}

/** Literal IPv4 only; mapped IPv6 is deliberately not accepted for a bind host. @param {unknown} raw */
export function isTailscaleIpv4(raw) {
  if (typeof raw !== 'string' || !isIPv4(raw)) return false;
  const [a, b] = raw.split('.').map(Number);
  return a === 100 && b >= 64 && b <= 127;
}

/** @param {unknown} raw */
export function isTailscaleIp(raw) {
  const ip = normalizeIp(raw);
  return isTailscaleIpv4(ip) || (isIPv6(ip) && !ip.includes('%') && ip.startsWith('fd7a:115c:a1e0:'));
}

/** @param {string} ip @param {number} port */
export function formatAddrPort(ip, port) {
  return isIPv6(ip) ? `[${ip}]:${port}` : `${ip}:${port}`;
}

/** @param {string} reason @returns {AuthResult} */
const denied = reason => ({ ok: false, kind: 'denied', reason });
/** @param {string} reason @returns {AuthResult} */
const failed = reason => ({ ok: false, kind: 'whois_failed', reason });

/**
 * @param {{ tailscaleBin: string, allowedLogin: string, timeoutMs: number, positiveTtlMs: number,
 * negativeTtlMs?: number, maxCacheEntries?: number, maxConcurrent?: number, now?: () => number,
 * execFileImpl?: typeof execFile }} options
 * @returns {TailnetWhois}
 */
export function createTailnetWhois({ tailscaleBin, allowedLogin, timeoutMs, positiveTtlMs,
  negativeTtlMs = 10_000, maxCacheEntries = 64, maxConcurrent = 4, now = Date.now, execFileImpl = execFile }) {
  /** @type {Map<string, { result: AuthResult, expires: number }>} */
  const cache = new Map();
  /** @type {Map<string, Promise<AuthResult>>} */
  const inFlight = new Map();
  let generation = 0;

  /** @param {string} ip @param {number} port @returns {Promise<AuthResult>} */
  async function query(ip, port) {
    return new Promise(resolve => {
      try {
        execFileImpl(tailscaleBin, ['whois', '--json', '--proto=tcp', formatAddrPort(ip, port)],
          { timeout: timeoutMs, maxBuffer: 256 * 1024, encoding: 'utf8', env: { ...process.env, TAILSCALE_BE_CLI: '1' } },
          (error, stdout) => {
            if (error) {
              resolve(failed(error.killed || error.signal === 'SIGTERM' || error.code === 'ETIMEDOUT'
                ? 'whois_timeout' : 'whois_exec_error'));
              return;
            }
            let value;
            try {
              value = JSON.parse(stdout);
              if (!value?.Node || typeof value.Node !== 'object' || Array.isArray(value.Node)
                  || !value.UserProfile || typeof value.UserProfile !== 'object' || Array.isArray(value.UserProfile)) throw new Error();
            } catch { resolve(failed('whois_parse_error')); return; }
            const node = value.Node, user = value.UserProfile;
            // Peer whois nodes can omit this field; only an explicit denial is authoritative.
            if (node.MachineAuthorized === false) resolve(denied('whois_unauthorized_node'));
            // Malformed tags must not accidentally grant access.
            else if (node.Tags != null && (!Array.isArray(node.Tags) || node.Tags.length > 0)) resolve(denied('whois_tagged_node'));
            else if (node.Hostinfo?.ShareeNode === true) resolve(denied('whois_sharee_node'));
            else if (!Array.isArray(node.Addresses) || !node.Addresses.some(cidr =>
              typeof cidr === 'string' && normalizeIp(cidr.split('/')[0]) === ip)) resolve(denied('whois_address_mismatch'));
            else if (typeof user.LoginName !== 'string' || !allowedLogin
                || user.LoginName.trim().toLowerCase() !== allowedLogin) resolve(denied('whois_login_mismatch'));
            else resolve({ ok: true, via: 'tailnet_whois' });
          });
      } catch { resolve(failed('whois_exec_error')); }
    });
  }

  return {
    async lookup(remoteAddress, remotePort) {
      const ip = normalizeIp(remoteAddress);
      if (!isTailscaleIp(ip) || !Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65535) return denied('non_tailscale_peer');
      const cached = cache.get(ip);
      if (cached && cached.expires > now()) return cached.result;
      cache.delete(ip);
      if (inFlight.has(ip)) return inFlight.get(ip);
      if (inFlight.size >= maxConcurrent) return failed('whois_overloaded');
      const startedGeneration = generation;
      const pending = query(ip, remotePort).then(result => {
        if (result.kind !== 'whois_failed' && generation === startedGeneration) {
          cache.set(ip, { result, expires: now() + (result.ok ? positiveTtlMs : negativeTtlMs) });
          if (cache.size > maxCacheEntries) cache.delete(cache.keys().next().value);
        }
        return result;
      }).finally(() => { inFlight.delete(ip); });
      inFlight.set(ip, pending);
      return pending;
    },
    clearCache() { generation++; cache.clear(); },
  };
}
