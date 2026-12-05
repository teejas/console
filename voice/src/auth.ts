import { timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import { isIPv6 } from 'node:net';
import type { AuthResult, TailnetWhois } from './tailnet-whois.ts';

export interface AuthRequestLike {
  method?: string;
  headers?: IncomingHttpHeaders;
  socket?: { remoteAddress?: string; remotePort?: number } | null;
}

export interface ClientAuthConfig {
  port: number;
  allowTailscale?: boolean;
  allowedTailscaleLogin?: string;
  tailscaleHost?: string;
}

export interface TailnetAuthOptions {
  tailscaleHost: string;
  bindHost: string;
  port: number;
  whois: TailnetWhois;
}

const loopback = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const hasForwardedHeader = (headers: IncomingHttpHeaders): boolean =>
  Object.keys(headers).some(key => key.toLowerCase() === 'forwarded');
const hasAnyProxyHeader = (headers: IncomingHttpHeaders): boolean =>
  Object.keys(headers).some(key => {
    const name = key.toLowerCase();
    return name.startsWith('tailscale-user-') || name.startsWith('x-forwarded-') || name === 'forwarded';
  });

export function authorizeInternalHook(req: AuthRequestLike, hookToken: string): AuthResult {
  const forbidden: AuthResult = { ok: false, status: 403, reason: 'forbidden' };
  if (!loopback.has(req.socket?.remoteAddress ?? '') || typeof hookToken !== 'string' || !hookToken) return forbidden;
  const headers = req.headers ?? {};
  if (hasAnyProxyHeader(headers) || typeof headers.authorization !== 'string') return forbidden;
  const supplied = Buffer.from(headers.authorization), expected = Buffer.from(`Bearer ${hookToken}`);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected) ? { ok: true, via: 'internal' } : forbidden;
}

export function authorizeClientRequest(req: AuthRequestLike, config: ClientAuthConfig): AuthResult {
  const forbidden: AuthResult = { ok: false, status: 403, reason: 'forbidden' };
  if (!loopback.has(req.socket?.remoteAddress ?? '')) return forbidden;
  const headers = req.headers ?? {};
  if (hasForwardedHeader(headers)) return forbidden;
  const hasProxyHeaders = hasAnyProxyHeader(headers);
  const host = headers.host;
  const origin = headers.origin;
  const localHosts = [`localhost:${config.port}`, `127.0.0.1:${config.port}`];
  if (!hasProxyHeaders && typeof host === 'string' && localHosts.includes(host)) {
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

export async function authorizeTailnetRequest(req: AuthRequestLike, { tailscaleHost, bindHost, port, whois }: TailnetAuthOptions): Promise<AuthResult> {
  const deny = (reason: string): AuthResult => ({ ok: false, status: 403, kind: 'denied', reason });
  const headers = req.headers ?? {};
  if (hasAnyProxyHeader(headers)) return deny('proxy_header_rejected');
  const bases = [tailscaleHost, isIPv6(bindHost) ? `[${bindHost}]` : bindHost];
  const hosts = port === 443 ? [...bases, ...bases.map(host => `${host}:443`)] : bases.map(host => `${host}:${port}`);
  const origins = bases.map(host => `https://${host}${port === 443 ? '' : `:${port}`}`);
  if (typeof headers.host !== 'string' || !hosts.includes(headers.host.toLowerCase())) return deny('host_mismatch');
  if (req.method !== 'GET' && req.method !== 'HEAD'
      && (typeof headers.origin !== 'string' || !origins.includes(headers.origin.toLowerCase()))) return deny('origin_mismatch');
  const result = await whois.lookup(req.socket?.remoteAddress ?? '', req.socket?.remotePort ?? 0);
  return result.ok ? { ok: true, via: 'tailnet_whois' } : { ...result, status: 403 };
}
