import http from 'node:http';
import { authorizeInternalHook } from '../../voice/src/auth.mjs';

export function createWatcherServer({ watcher, token }) {
  const server = http.createServer(async (req, res) => {
    const reply = (status, value) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (!authorizeInternalHook(req, token).ok) { reply(401, { error: 'unauthorized' }); return; }
    if (req.method !== 'POST') { reply(405, { error: 'method_not_allowed' }); return; }
    try {
      let text = '';
      for await (const chunk of req) { text += chunk; if (Buffer.byteLength(text) > 64 * 1024) { reply(413, { error: 'too_large' }); return; } }
      const body = JSON.parse(text);
      switch (req.url) {
        case '/internal/report-delivered': watcher.ack(body.taskId, 'hc_send_delivered'); break;
        case '/internal/spool-enqueue': watcher.enqueue(body); break;
        case '/internal/spool-claim':
          if (watcher.retryMode !== 'B') { reply(409, { error: 'mode_a' }); return; }
          reply(200, { items: watcher.claim() }); return;
        case '/internal/orch-hook': watcher.hook(body); break;
        default: reply(404, { error: 'not_found' }); return;
      }
      reply(200, { ok: true });
    } catch { reply(400, { error: 'invalid_request' }); }
  });
  server.requestTimeout = 1000; server.headersTimeout = 1000;
  return server;
}
