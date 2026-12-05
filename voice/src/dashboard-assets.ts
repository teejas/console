import { createHash } from 'node:crypto';
import { readFileSync, watch } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// The dashboard's CSS and JS are inline: index.html is the only served asset.
export class DashboardAssets {
  /** @param {{ file?: string | URL, debounceMs?: number, heartbeatMs?: number, watchImpl?: typeof watch }} [options] */
  constructor({ file, debounceMs = 150, heartbeatMs = 15_000, watchImpl = watch } = {}) {
    this.file = file instanceof URL ? fileURLToPath(file) : file;
    this.debounceMs = debounceMs; this.heartbeatMs = heartbeatMs; this.watchImpl = watchImpl;
    this.clients = new Set(); this.watcher = null; this.timer = null; this.heartbeat = null;
  }

  read() {
    const content = readFileSync(this.file);
    return { content, hash: createHash('sha256').update(content).digest('hex') };
  }

  html() {
    const { content, hash } = this.read();
    return content.toString('utf8').replace('</head>', () => `<meta id="dashboardVersion" name="console-voice-version" content="${hash}">\n</head>`);
  }

  send(client, hash) {
    if (client.hash === hash || client.res.destroyed || client.res.writableEnded) return;
    client.hash = hash;
    client.res.write(`event: version\ndata: ${JSON.stringify({ hash })}\n\n`);
  }

  subscribe(res) {
    let hash;
    ({ hash } = this.read());
    if (!this.watcher) {
      this.watcher = this.watchImpl(path.dirname(this.file), { persistent: false }, (_event, filename) => {
        // Watch the directory so atomic editor replacements keep working.
        if (filename !== null && filename !== undefined && filename.toString() !== path.basename(this.file)) return;
        clearTimeout(this.timer);
        this.timer = setTimeout(() => {
          this.timer = null;
          try {
            const next = this.read().hash;
            for (const client of this.clients) this.send(client, next);
          } catch {} // An incomplete save is retried on the next file event.
        }, this.debounceMs);
        this.timer.unref?.();
      });
      this.watcher.on('error', () => this.close());
    }
    res.socket?.setTimeout?.(0);
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.flushHeaders?.();
    const client = { res, hash: null }; this.clients.add(client);
    const remove = () => { this.clients.delete(client); if (!this.clients.size) this.stopWatching(); };
    res.once('close', remove); res.once('error', remove);
    this.send(client, hash);
    if (!this.heartbeat) {
      this.heartbeat = setInterval(() => {
        for (const { res: stream } of this.clients) if (!stream.destroyed && !stream.writableEnded) stream.write(': keep-alive\n\n');
      }, this.heartbeatMs);
      this.heartbeat.unref?.();
    }
  }

  stopWatching() {
    clearTimeout(this.timer); this.timer = null;
    clearInterval(this.heartbeat); this.heartbeat = null;
    this.watcher?.close(); this.watcher = null;
  }

  close() {
    for (const { res } of this.clients) res.end();
    this.clients.clear(); this.stopWatching();
  }
}
