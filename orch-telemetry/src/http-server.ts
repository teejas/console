import type { HcWatcher } from './hc-watcher.ts';
export type WatcherEndpoints = { [K in 'ack' | 'enqueue' | 'claim' | 'hook']: (...args: Parameters<HcWatcher[K]>) => unknown } & { lookupCanvasAction?: (id: string) => unknown };
import http from 'node:http';
import { SpoolError } from './canvas-spool.ts';
import { authorizeInternalHook } from '../../voice/src/auth.ts';

export function createWatcherServer({ watcher, token }: { watcher: WatcherEndpoints; token: string }) {
  const server = http.createServer(async (req, res) => {
    const reply = (status: number, value: unknown, headers: http.OutgoingHttpHeaders = {}) => { res.writeHead(status, { 'Content-Type': 'application/json', ...headers }); res.end(JSON.stringify(value)); };
    if (!authorizeInternalHook(req, token).ok) { reply(401, { error: 'unauthorized' }); return; }
    if (req.method === 'GET') {
      const match = /^\/internal\/canvas-action\/([^/?#]+)$/.exec(req.url ?? '');
      if (!match) { reply(405, { error: 'method_not_allowed' }); return; }
      try {
        reply(200, watcher.lookupCanvasAction!(decodeURIComponent(match[1])));
      } catch (error) {
        if (error instanceof SpoolError) reply(error.status, { ok: false, error: error.status === 400 ? 'invalid_request' : error.message });
        else reply(400, { error: 'invalid_request' });
      }
      return;
    }
    if (req.method !== 'POST') { reply(405, { error: 'method_not_allowed' }); return; }
    try {
      let text = '';
      for await (const chunk of req) { text += chunk; if (Buffer.byteLength(text) > 64 * 1024) { reply(413, { error: 'too_large' }); return; } }
      const body = JSON.parse(text);
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('invalid_request');
      switch (req.url) {
        case '/internal/report-delivered': watcher.ack(body.taskId, 'hc_send_delivered'); break;
        case '/internal/spool-enqueue': reply(200, watcher.enqueue(body) ?? { ok: true }); return;
        case '/internal/spool-claim':
          reply(200, { items: watcher.claim() }); return;
        case '/internal/orch-hook': watcher.hook(body); break;
        default: reply(404, { error: 'not_found' }); return;
      }
      reply(200, { ok: true });
    } catch (error) {
      if (error instanceof SpoolError) reply(error.status, { ok: false, error: error.status === 400 ? 'invalid_request' : error.message },
        error.retryAfterSec ? { 'Retry-After': String(error.retryAfterSec) } : {});
      else reply(400, { error: 'invalid_request' });
    }
  });
  server.requestTimeout = 1000; server.headersTimeout = 1000;
  return server;
}
