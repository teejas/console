import http from 'node:http';
import { authorizeClientRequest } from '../../voice/src/auth.ts';
import { CanvasStore, createCanvasHandler, ensureCanvasToken } from '../../voice/src/canvas.mjs';
import { createWatcherSpoolAdapter } from '../../voice/src/canvas-actions.mjs';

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
const baseAdapter = createWatcherSpoolAdapter({
  watcherPort,
  watcherStateDir,
  callbackPort: port,
});

// Optional fault-injection mode controlled by parent IPC for real-SIGKILL crash tests:
// 'kill_after_enqueue' | 'kill_before_enqueue' | null
let faultMode = null;
const streams = new Set();
process.on('message', msg => {
  if (msg && typeof msg === 'object' && msg.type === 'set-fault') {
    faultMode = msg.mode ?? null;
    process.send?.({ type: 'fault-armed', mode: faultMode });
  } else if (msg && typeof msg === 'object' && msg.type === 'drop-streams') {
    for (const stream of streams) stream.end();
    streams.clear();
    process.send?.({ type: 'streams-dropped' });
  }
});

const actionSink = async item => {
  if (faultMode === 'kill_before_enqueue') {
    faultMode = null;
    // Receipt is already persisted to disk (`phase: 'submitting'`). Signal parent to SIGKILL us now!
    process.send?.({ type: 'ready-for-sigkill', stage: 'before_enqueue', actionId: item.actionId });
    await new Promise(() => {});
  }
  const res = await baseAdapter(item);
  if (res?.ok === true && faultMode === 'kill_after_enqueue') {
    faultMode = null;
    // Watcher already persisted the move. Signal parent to SIGKILL us BEFORE HTTP 200 response!
    process.send?.({ type: 'ready-for-sigkill', stage: 'after_enqueue', actionId: item.actionId });
    await new Promise(() => {});
  }
  return res;
};
actionSink.lookupStatus = baseAdapter.lookupStatus;

const handler = createCanvasHandler({
  store,
  canvasToken: token,
  heartbeatMs: 0,
  waitCooldownMs: 25,
  actionSink,
  authorizeClient: req => authorizeClientRequest(req, { port, allowTailscale: false }),
});

const server = http.createServer((req, res) => {
  const pathname = new URL(req.url, `http://127.0.0.1:${port}`).pathname;
  if (pathname === '/api/canvas/events') { streams.add(res); res.once('close', () => streams.delete(res)); }
  void handler.handleRequest(req, res, pathname).then(handled => {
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
