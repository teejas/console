import { timingSafeEqual } from 'node:crypto';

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
