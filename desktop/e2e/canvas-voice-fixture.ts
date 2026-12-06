import http from 'node:http';
import { authorizeClientRequest } from '../../voice/src/auth.ts';
import { CanvasStore, createCanvasHandler, ensureCanvasToken } from '../../voice/src/canvas.mjs';
import { createWatcherSpoolAdapter } from '../../voice/src/canvas-actions.mjs';

interface FixtureActionItem {
  actionId: string;
  canvasId: string;
  htmlRevision: number;
  payload: unknown;
  [key: string]: unknown;
}

interface FixtureActionSink {
  (item: FixtureActionItem): Promise<{ ok?: boolean } | null | undefined>;
  lookupStatus: (actionId: string) => Promise<unknown>;
}

const port = Number(process.env.PORT || 4799);
const stateDir = process.env.VOICE_STATE_DIR;
const watcherPort = Number(process.env.ORCH_WATCH_PORT);
const watcherStateDir = process.env.ORCH_WATCH_STATE_DIR;

if (!stateDir || !watcherStateDir || !Number.isInteger(watcherPort)) {
  process.stderr.write('Missing fixture env vars\n');
  process.exit(2);
}

const token = ensureCanvasToken(stateDir);
const store = new CanvasStore({ stateDir });
const createAdapter = createWatcherSpoolAdapter as unknown as (options: {
  watcherPort: number;
  watcherStateDir: string;
  callbackPort: number;
}) => FixtureActionSink;
const baseAdapter = createAdapter({
  watcherPort,
  watcherStateDir,
  callbackPort: port,
});

let faultMode: string | null = null;
const streams = new Set<http.ServerResponse>();
process.on('message', (msg: unknown) => {
  if (!msg || typeof msg !== 'object') return;
  const record = msg as Record<string, unknown>;
  if (record.type === 'set-fault') {
    faultMode = typeof record.mode === 'string' ? record.mode : null;
    process.send?.({ type: 'fault-armed', mode: faultMode });
  } else if (record.type === 'drop-streams') {
    for (const stream of streams) stream.end();
    streams.clear();
    process.send?.({ type: 'streams-dropped' });
  }
});

const actionSink: FixtureActionSink = Object.assign(async (item: FixtureActionItem) => {
  if (faultMode === 'kill_before_enqueue') {
    faultMode = null;
    process.send?.({ type: 'ready-for-sigkill', stage: 'before_enqueue', actionId: item.actionId });
    await new Promise<void>(() => {});
  }
  const res = await baseAdapter(item);
  if (res?.ok === true && faultMode === 'kill_after_enqueue') {
    faultMode = null;
    process.send?.({ type: 'ready-for-sigkill', stage: 'after_enqueue', actionId: item.actionId });
    await new Promise<void>(() => {});
  }
  return res;
}, { lookupStatus: baseAdapter.lookupStatus });

const createHandler = createCanvasHandler as unknown as (options: {
  store: CanvasStore;
  canvasToken: string;
  heartbeatMs: number;
  waitCooldownMs: number;
  actionSink: FixtureActionSink;
  authorizeClient: (req: http.IncomingMessage) => unknown;
}) => {
  handleRequest: (req: http.IncomingMessage, res: http.ServerResponse, pathname: string) => Promise<boolean>;
  closeAllStreams: () => void;
};
const handler = createHandler({
  store,
  canvasToken: token,
  heartbeatMs: 0,
  waitCooldownMs: 25,
  actionSink,
  authorizeClient: (req: http.IncomingMessage) => authorizeClientRequest(req, { port, allowTailscale: false }),
});

const server = http.createServer((req, res) => {
  const pathname = new URL(req.url ?? '/', `http://127.0.0.1:${port}`).pathname;
  if (pathname === '/api/canvas/events') { streams.add(res); res.once('close', () => streams.delete(res)); }
  void handler.handleRequest(req, res, pathname).then((handled: boolean) => {
    if (!handled) { res.writeHead(404); res.end(); }
  });
});

server.listen(port, '127.0.0.1', () => {
  process.send?.({ type: 'listening', port, pid: process.pid });
});

process.on('SIGTERM', () => {
  handler.closeAllStreams();
  server.closeAllConnections();
  server.close(() => process.exit(0));
});
