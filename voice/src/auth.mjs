import { timingSafeEqual } from 'node:crypto';
import { isIPv6 } from 'node:net';

const loopback = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

export function authorizeInternalHook(req, hookToken) {
  const forbidden = { ok: false, status: 403, reason: 'forbidden' };
  if (!loopback.has(req.socket?.remoteAddress) || typeof hookToken !== 'string' || !hookToken) return forbidden;
  const headers = req.headers || {};
  if (Object.keys(headers).some(name => name.startsWith('tailscale-user-') || name.startsWith('x-forwarded-'))
      || typeof headers.authorization !== 'string') return forbidden;
  const supplied = Buffer.from(headers.authorization), expected = Buffer.from(`Bearer ${hookToken}`);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected) ? { ok: true, via: 'internal' } : forbidden;
}

export function authorizeClientRequest(req, config) {
  const forbidden = { ok: false, status: 403, reason: 'forbidden' };
  if (!loopback.has(req.socket?.remoteAddress)) return forbidden;
  const headers = req.headers || {};
  const hasProxyHeaders = Object.keys(headers).some(name =>
    name.startsWith('tailscale-user-') || name.startsWith('x-forwarded-'));
  const host = headers.host;
  const origin = headers.origin;
  const localHosts = [`localhost:${config.port}`, `127.0.0.1:${config.port}`];
  if (!hasProxyHeaders && localHosts.includes(host)) {
    if (req.method === 'POST' && !localHosts.some(value => origin === `http://${value}`)) {
      return forbidden;
    }
    return { ok: true, via: 'localhost' };
  }
  const login = headers['tailscale-user-login'];
  if (config.allowTailscale === true && typeof login === 'string'
      && login.trim().toLowerCase() === config.allowedTailscaleLogin
      && (host === config.tailscaleHost || host === `${config.tailscaleHost}:443`)) {
    if (req.method === 'POST' && origin !== `https://${config.tailscaleHost}`) return forbidden;
    return { ok: true, via: 'tailscale' };
  }
  return forbidden;
}

/**
 * @param {import('node:http').IncomingMessage} req
 * @param {{ tailscaleHost: string, bindHost: string, port: number, whois: import('./tailnet-whois.mjs').TailnetWhois }} options
 * @returns {Promise<import('./tailnet-whois.mjs').AuthResult>}
 */
export async function authorizeTailnetRequest(req, { tailscaleHost, bindHost, port, whois }) {
  const deny = reason => ({ ok: false, status: 403, kind: /** @type {const} */ ('denied'), reason });
  if (Object.keys(req.headers).some(key => {
    const name = key.toLowerCase();
    return name.startsWith('tailscale-user-') || name.startsWith('x-forwarded-') || name === 'forwarded';
  })) return deny('proxy_header_rejected');
  const bases = [tailscaleHost, isIPv6(bindHost) ? `[${bindHost}]` : bindHost];
  const hosts = port === 443 ? [...bases, ...bases.map(host => `${host}:443`)] : bases.map(host => `${host}:${port}`);
  const origins = bases.map(host => `https://${host}${port === 443 ? '' : `:${port}`}`);
  if (typeof req.headers.host !== 'string' || !hosts.includes(req.headers.host.toLowerCase())) return deny('host_mismatch');
  if (req.method !== 'GET' && req.method !== 'HEAD'
      && (typeof req.headers.origin !== 'string' || !origins.includes(req.headers.origin.toLowerCase()))) return deny('origin_mismatch');
  const result = await whois.lookup(req.socket?.remoteAddress, req.socket?.remotePort);
  return result.ok ? { ok: true, via: 'tailnet_whois' } : { ...result, status: 403 };
}
