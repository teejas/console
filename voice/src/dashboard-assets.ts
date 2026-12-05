import { createHash } from 'node:crypto';
import { readFileSync, watch, type FSWatcher } from 'node:fs';
import type { ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export type TimerHandle = ReturnType<typeof setTimeout> | number;

export interface DashboardAssetsOptions {
  file?: string | URL;
  debounceMs?: number;
  heartbeatMs?: number;
  maxSseClients?: number;
  watchImpl?: typeof watch;
  setTimer?: (fn: () => void, ms: number) => TimerHandle;
  clearTimer?: (id: TimerHandle | undefined) => void;
}

export interface DashboardRenderResult {
  html: string;
  hash: string;
  scriptSha256: string | null;
}

interface SseClient {
  res: ServerResponse;
  hash: string | null;
}

export class DashboardAssets {
  file: string;
  debounceMs: number;
  heartbeatMs: number;
  maxSseClients: number;
  watchImpl: typeof watch;
  setTimer: (fn: () => void, ms: number) => TimerHandle;
  clearTimer: (id: TimerHandle | undefined) => void;
  clients: Set<SseClient>;
  watcher: FSWatcher | null;
  timer: TimerHandle | null;
  heartbeat: ReturnType<typeof setInterval> | null;

  constructor({
    file = '',
    debounceMs = 150,
    heartbeatMs = 15_000,
    maxSseClients = 32,
    watchImpl = watch,
    setTimer = setTimeout,
    clearTimer = clearTimeout,
  }: DashboardAssetsOptions = {}) {
    this.file = file instanceof URL ? fileURLToPath(file) : file;
    this.debounceMs = debounceMs; this.heartbeatMs = heartbeatMs; this.maxSseClients = maxSseClients; this.watchImpl = watchImpl;
    this.setTimer = setTimer; this.clearTimer = clearTimer;
    this.clients = new Set(); this.watcher = null; this.timer = null; this.heartbeat = null;
  }

  read(): { content: Buffer; hash: string } {
    const content = readFileSync(this.file);
    return { content, hash: createHash('sha256').update(content).digest('hex') };
  }

  render(): DashboardRenderResult {
    const { content, hash } = this.read();
    const html = content.toString('utf8').replace('</head>', () => `<meta id="dashboardVersion" name="console-voice-version" content="${hash}">\n</head>`);
    const scriptMatch = /<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/i.exec(html);
    const scriptSha256 = scriptMatch ? createHash('sha256').update(scriptMatch[1], 'utf8').digest('base64') : null;
    return { html, hash, scriptSha256 };
  }

  html(): string {
    return this.render().html;
  }

  send(client: SseClient, hash: string): void {
    if (client.hash === hash || client.res.destroyed || client.res.writableEnded) return;
    client.hash = hash;
    client.res.write(`event: version\ndata: ${JSON.stringify({ hash })}\n\n`);
  }

  subscribe(res: ServerResponse): void {
    if (this.clients.size >= this.maxSseClients) {
      res.writeHead(503, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(JSON.stringify({ error: 'Too many asset event streams' }));
      return;
    }
    const { hash } = this.read();
    if (!this.watcher) {
      this.watcher = this.watchImpl(path.dirname(this.file), { persistent: false }, (_event, filename) => {
        if (filename !== null && filename !== undefined && filename.toString() !== path.basename(this.file)) return;
        if (this.timer !== null) this.clearTimer(this.timer);
        this.timer = this.setTimer(() => {
          this.timer = null;
          try {
            const next = this.read().hash;
            for (const client of this.clients) this.send(client, next);
          } catch {}
        }, this.debounceMs);
        if (typeof this.timer === 'object' && this.timer !== null) this.timer.unref?.();
      });
      this.watcher.on('error', () => this.close());
    }
    res.socket?.setTimeout?.(0);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders?.();
    const client: SseClient = { res, hash: null }; this.clients.add(client);
    const remove = (): void => { this.clients.delete(client); if (!this.clients.size) this.stopWatching(); };
    res.once('close', remove); res.once('error', remove);
    this.send(client, hash);
    if (!this.heartbeat) {
      this.heartbeat = setInterval(() => {
        for (const { res: stream } of this.clients) if (!stream.destroyed && !stream.writableEnded) stream.write(': keep-alive\n\n');
      }, this.heartbeatMs);
      this.heartbeat.unref?.();
    }
  }

  stopWatching(): void {
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
    this.watcher?.close(); this.watcher = null;
  }

  close(): void {
    for (const { res } of this.clients) res.end();
    this.clients.clear(); this.stopWatching();
  }
}
