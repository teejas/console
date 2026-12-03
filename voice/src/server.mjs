import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { unlinkSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { authorizeClientRequest, authorizeInternalHook } from './auth.mjs';
import { ensureHookToken, loadApiKey, loadConfig, loadPrivateFile } from './config.mjs';
import { BlockedAlerts } from './blocked-alerts.mjs';
import { createJsonlLogger } from './log.mjs';
import { writePrivateJson } from './private-state.mjs';
import { VoiceBridge } from './bridge.mjs';
import { OrchestratorTransport } from './orchestrator-transport.mjs';
import { attachSideband, buildSessionPayload, createLiveWebRTCSession, InvalidSessionInput, UpstreamError } from './openai-live.mjs';

const indexUrl = new URL('../public/index.html', import.meta.url);
const maxBodyBytes = 64 * 1024;
const csp = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; media-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function readJson(req) {
  if (Number(req.headers['content-length']) > maxBodyBytes) {
    req.resume();
    throw new RequestError(413, 'Request body too large');
  }
  const chunks = [];
  let size = 0;
  // Avoid destroying the socket on overflow so the client can receive the 413.
  await new Promise((resolve, reject) => {
    req.on('data', chunk => {
      size += chunk.length;
      if (size > maxBodyBytes) {
        chunks.length = 0;
        reject(new RequestError(413, 'Request body too large'));
      } else {
        chunks.push(chunk);
      }
    });
    req.once('end', resolve);
    req.once('error', () => reject(new RequestError(400, 'Invalid request body')));
    req.once('aborted', () => reject(new RequestError(400, 'Invalid request body')));
  });
  try {
    const result = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error();
    return result;
  } catch {
    throw new RequestError(400, 'Invalid JSON body');
  }
}

function json(res, status, body, extraHeaders = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...extraHeaders });
  res.end(JSON.stringify(body));
}

export function createAppServer({ config, apiKey, fetchImpl = fetch, WebSocketImpl = WebSocket,
  transport, hookToken, stateDir = config.stateDir, now = Date.now, closeTimeoutMs = 10_000,
  closeRetryMs = 10_000, statusRetentionMs = 30_000, readOrchestratorStatus,
  log = createJsonlLogger(config) }) {
  if (config.host !== '127.0.0.1') throw new Error('Server must bind to 127.0.0.1');
  const clientMode = config.mode === 'client';
  const token = clientMode ? (hookToken ?? ensureHookToken(stateDir)) : null;
  const orchestrator = clientMode ? (transport ?? new OrchestratorTransport({ hcBin: config.hcBin, terminal: config.orchestratorTerminal, redactValues: [apiKey, token, stateDir] })) : null;
  const pendingPath = clientMode ? path.join(stateDir, 'pending-request.json') : null;
  let active = null, creating = null, stopping = false;
  const sessions = new Map();
  const record = (event, sessionId, status = 200) => log({ ts: new Date().toISOString(), event, sessionId, status, ms: 0 });

  function clearPending(session) {
    if (!session.pendingId) return;
    try {
      const pending = JSON.parse(loadPrivateFile(pendingPath, { exactMode: 0o600, requireOwner: true }));
      if (pending.id === session.pendingId) unlinkSync(pendingPath);
    } catch {}
    session.pendingId = null;
  }

  function recordUsage(session) {
    if (session.usageLogged || !Number.isFinite(session.usageSeconds) || session.usageSeconds < 0) return;
    session.usageLogged = true;
    log({ ts: new Date().toISOString(), event: 'session.usage', sessionId: session.id,
      reason: session.reason || 'closed', usageSeconds: session.usageSeconds,
      estUsd: Math.round(session.usageSeconds / 60 * config.liveUsdPerMinute * 1e8) / 1e8 });
  }

  function forgetSession(session) {
    recordUsage(session);
    clearTimeout(session.capTimer); clearTimeout(session.retryTimer); clearTimeout(session.pruneTimer);
    const key = encodeURIComponent(session.id);
    if (sessions.get(key) === session) {
      sessions.delete(key);
      record('session.pruned', session.id, session.confirmed ? 200 : 504);
    }
  }

  function finishSession(session, confirmed) {
    clearTimeout(session.capTimer); clearTimeout(session.retryTimer); clearTimeout(session.pruneTimer);
    session.alerts?.stop();
    session.ended = true; session.confirmed = confirmed || session.confirmed;
    session.bridge?.onSidebandEvent({ type: 'session.closed' });
    session.bridge = null;
    session.sideband?.dispose(); session.sideband = null;
    if (active === session) active = null;
    if (session.confirmed) {
      recordUsage(session);
      // Briefly retain ended status for the browser's one-second poll.
      if (stopping) forgetSession(session);
      else {
        session.pruneTimer = setTimeout(() => forgetSession(session), statusRetentionMs);
        session.pruneTimer.unref?.();
      }
    }
  }

  function openSideband(session) {
    session.sideband = attachSideband({ sessionId: session.id, apiKey, WebSocketImpl, sessionStarted: session.started,
      onEvent: event => {
        if (event.type === 'session.started') { session.started = true; session.alerts?.start(); }
        if (Number.isFinite(event.usage?.seconds) && event.usage.seconds >= 0) session.usageSeconds = event.usage.seconds;
        session.bridge?.onSidebandEvent(event);
        if (event.type === 'session.closed') {
          session.reason ||= ['close_requested', 'connection_lost', 'session_limit'].includes(event.reason) ? event.reason : 'closed';
          session.resolveClosed(true); finishSession(session, true);
        }
      },
      onError: () => {
        record('sideband.error', session.id, 502);
        if (active === session && !session.closing) void closeSession(session, 'sideband_lost');
      },
      onClose: () => {
        if (active === session && !session.confirmed && !session.closing) void closeSession(session, 'sideband_lost');
      },
    });
    return session.sideband.ready;
  }

  async function closeSession(session = active, reason = 'close_requested') {
    if (!session || session.confirmed) return true;
    if (session.closePromise) return session.closePromise;
    if (session.closeAttempts && now() >= session.retryDeadlineMs) {
      finishSession(session, false); forgetSession(session); return false;
    }
    session.closePromise = (async () => {
      session.closeAttempts++;
      session.closing = true; session.reason ||= reason;
      clearTimeout(session.capTimer); clearTimeout(session.retryTimer);
      record('session.close_requested', session.id);
      session.bridge?.onSidebandEvent({ type: 'session.closed' });
      const attempt = (async () => {
        if (!session.sideband || session.sideband.socket.readyState !== 1) {
          session.sideband?.dispose();
          await openSideband(session);
        }
        session.sideband?.requestClose();
        return session.whenClosed;
      })().catch(() => false);
      let timer;
      const result = await Promise.race([attempt,
        new Promise(resolve => { timer = setTimeout(() => resolve(false), closeTimeoutMs); })]);
      const confirmed = session.confirmed || result;
      clearTimeout(timer); finishSession(session, confirmed);
      record(confirmed ? 'session.closed' : 'session.close_unconfirmed', session.id, confirmed ? 200 : 504);
      // Keep failed closure retryable without retaining a dead active bridge.
      const remaining = session.retryDeadlineMs - now();
      if (!confirmed && remaining <= 0) forgetSession(session);
      else if (!confirmed && !stopping) {
        session.retryTimer = setTimeout(() => { void closeSession(session, session.reason); }, Math.min(closeRetryMs, remaining));
        session.retryTimer.unref?.();
      }
      return confirmed;
    })().finally(() => { session.closing = false; session.closePromise = null; });
    return session.closePromise;
  }

  async function attachSession(id, sessionStartMs) {
    const session = { id, confirmed: false, closing: false, ended: false, started: false, pendingId: null,
      closeAttempts: 0, retryDeadlineMs: sessionStartMs + config.maxSessionMs };
    session.whenClosed = new Promise(resolve => { session.resolveClosed = resolve; });
    session.bridge = new VoiceBridge({ sessionId: id, config: { ...config, sessionStartMs }, now,
      sendSideband: event => { if (!session.sideband?.send(event)) throw new Error('Sideband unavailable'); },
      sendToOrchestrator: request => orchestrator.send(request),
      writePendingRequest: value => { writePrivateJson(pendingPath, value); session.pendingId = value.id; },
      clearPendingRequest: () => clearPending(session),
      log: entry => log({ ts: new Date().toISOString(), ...entry }),
      notifyBlocked: kind => session.alerts?.observe({ state: 'blocked', kind }, { notify: true }),
    });
    let alertSequence = 0;
    session.alerts = new BlockedAlerts({ now, pollMs: config.blockedPollMs, repeatMs: config.blockedRepeatMs,
      readStatus: readOrchestratorStatus || (options => orchestrator.inspectStatus?.(options) || Promise.resolve({ state: 'unavailable' })),
      log: entry => log({ ts: new Date().toISOString(), sessionId: session.id, ...entry }),
      speak: (message, state) => session.sideband?.send({ type: 'session.instructions.append', delegation_id: null,
        event_id: `orch_alert_${++alertSequence}`, content: state === 'clear'
          ? `The orchestrator is no longer blocked. Immediately tell the caller: ${message}. Do not repeat older blocked notices.`
          : `Immediately tell the caller: ${message} Then pause and listen. Notify only; never answer the question or approve the permission prompt.` }),
    });
    active = session; sessions.set(encodeURIComponent(id), session);
    session.capTimer = setTimeout(() => { void closeSession(session, 'session_limit'); }, Math.max(0, session.retryDeadlineMs - now()));
    session.capTimer.unref?.();
    try {
      await openSideband(session);
      if (session.ended) throw new Error('Session closed during attachment');
    } catch {
      await closeSession(session, 'setup_failed');
      throw new UpstreamError(502, 'Voice sideband connection failed');
    }
  }

  async function shutdown() {
    stopping = true;
    if (creating) { try { await creating; } catch {} }
    const tracked = [...sessions.values()];
    for (const session of tracked) { clearTimeout(session.retryTimer); clearTimeout(session.pruneTimer); }
    const results = await Promise.all(tracked.map(session => closeSession(session, 'server_shutdown')));
    for (const session of tracked) forgetSession(session);
    orchestrator?.close?.();
    return results.every(Boolean);
  }

  const server = http.createServer(async (req, res) => {
    const started = performance.now();
    let sessionId = null;
    let upstreamDetails = {};
    let quietStatusPoll = false;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.once('finish', () => {
      if (quietStatusPoll && res.statusCode === 200) return;
      log({ ts: new Date().toISOString(), event: 'request.completed', sessionId,
        status: res.statusCode, ms: Math.round(performance.now() - started), ...upstreamDetails });
    });
    try {
      const pathname = new URL(req.url, 'http://localhost').pathname;
      if (pathname === '/internal/hook/stop') {
        if (!clientMode || !authorizeInternalHook(req, token).ok) {
          req.resume(); json(res, 403, { error: 'forbidden' }); return;
        }
        if (req.method !== 'POST') { req.resume(); json(res, 405, { error: 'Method not allowed' }, { Allow: 'POST' }); return; }
        const body = await readJson(req);
        if (typeof body.id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(body.id) || typeof body.message !== 'string') {
          throw new RequestError(400, 'Invalid hook reply');
        }
        let pending;
        try { pending = JSON.parse(loadPrivateFile(pendingPath, { exactMode: 0o600, requireOwner: true })); } catch {}
        const inFlight = active?.bridge?.inFlight;
        const age = pending ? now() - pending.sentAtMs : Infinity;
        if (!active || active.closing || !inFlight || pending?.id !== body.id || inFlight.requestId !== body.id
            || pending.sentAtMs !== inFlight.sentAtMs || !Number.isFinite(age) || age < 0 || age >= config.replyTimeoutMs) {
          const knownId = pending?.id === body.id || active?.bridge?.deliveredIds.has(body.id)
            || active?.bridge?.supersededIds.has(body.id) || inFlight?.requestId === body.id;
          const reason = !active || active.closing ? 'session_unavailable' : !inFlight ? 'no_in_flight'
            : !pending ? 'pending_missing' : pending.id !== body.id || inFlight.requestId !== body.id ? 'id_mismatch'
              : pending.sentAtMs !== inFlight.sentAtMs ? 'timestamp_mismatch' : 'pending_not_fresh';
          log({ ts: new Date().toISOString(), event: 'hook_rejected', sessionId: active?.id ?? null,
            requestId: knownId ? body.id : null, reason });
          json(res, 409, { ok: false, accepted: false, error: 'No matching fresh pending request' }); return;
        }
        sessionId = active.id;
        const result = active.bridge.onHookReply({ id: body.id, message: body.message,
          hookEvent: body.hookEvent, failed: body.failed === true });
        json(res, 200, { ok: true, ...result }); return;
      }
      const requestConfig = { ...config, port: config.port || server.address()?.port };
      if (!authorizeClientRequest(req, requestConfig).ok) {
        req.resume(); json(res, 403, { error: 'forbidden' }); return;
      }
      const closeMatch = pathname.match(/^\/api\/session\/([^/]+)\/(close|status)$/);
      if (closeMatch) {
        const method = closeMatch[2] === 'status' ? 'GET' : 'POST';
        if (req.method !== method) { req.resume(); json(res, 405, { error: 'Method not allowed' }, { Allow: method }); return; }
        req.resume();
        if (!clientMode) { json(res, 409, { error: 'Sideband control requires client mode' }); return; }
        const session = sessions.get(closeMatch[1]);
        if (!session) { json(res, 404, { error: 'Session not found' }); return; }
        sessionId = session.id;
        if (method === 'GET') {
          quietStatusPoll = true;
          json(res, 200, { ok: true, state: session.ended ? 'ended' : session.closing ? 'closing' : 'active',
            closed: session.confirmed, reason: session.reason || null, usageSeconds: session.usageSeconds,
            orchestrator: session.alerts?.snapshot() }); return;
        }
        const confirmed = await closeSession(session);
        json(res, confirmed ? 200 : 504, { ok: confirmed, closed: confirmed }); return;
      }
      const methods = { '/': 'GET', '/api/health': 'GET', '/api/session': 'POST' };
      if (!Object.hasOwn(methods, pathname)) {
        req.resume(); json(res, 404, { error: 'Not found' });
      } else if (req.method !== methods[pathname]) {
        req.resume(); json(res, 405, { error: 'Method not allowed' }, { Allow: methods[pathname] });
      } else if (pathname === '/') {
        const html = await readFile(indexUrl);
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': csp }); res.end(html);
      } else if (pathname === '/api/health') {
        json(res, 200, { ok: true, mode: config.mode, voice: config.voice, liveUsdPerMinute: config.liveUsdPerMinute, maxSessionMs: config.maxSessionMs });
      } else {
        const { sdp } = await readJson(req);
        buildSessionPayload({ mode: config.mode, sdp, config });
        if (stopping) { json(res, 503, { error: 'Server is shutting down' }); return; }
        if (creating) { json(res, 409, { error: 'Session creation already in progress' }); return; }
        creating = (async () => {
          if (clientMode && !await closeSession()) throw new RequestError(503, 'Previous session closure is unconfirmed');
          const sessionStartMs = now();
          const result = await createLiveWebRTCSession({ apiKey, mode: config.mode, sdp, config, fetchImpl });
          sessionId = result.session.id;
          if (clientMode) await attachSession(sessionId, sessionStartMs);
          return result;
        })();
        try {
          const result = await creating;
          if (clientMode && (stopping || res.destroyed)) { await closeSession(); if (!res.destroyed) json(res, 503, { error: 'Session closed during setup' }); }
          else json(res, 201, result);
        } finally { creating = null; }
      }
    } catch (error) {
      if (res.destroyed || res.writableEnded) return;
      if (error instanceof RequestError || error instanceof InvalidSessionInput) {
        json(res, error.status || 400, { error: error.message });
      } else if (error instanceof UpstreamError) {
        upstreamDetails = Object.fromEntries(Object.entries({ upstreamStatus: error.upstreamStatus,
          upstreamCode: error.upstreamCode, type: error.type, requestId: error.requestId }).filter(([, value]) => value !== undefined));
        json(res, error.status === 504 ? 504 : 502, { error: error.message,
          upstreamStatus: error.upstreamStatus, upstreamCode: error.upstreamCode });
      } else json(res, 500, { error: 'Internal server error' });
    }
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;
  server.shutdown = shutdown;
  server.once('close', () => { void shutdown(); });
  return server;
}

export function main() {
  const config = loadConfig();
  const apiKey = loadApiKey(config.keyPath);
  const log = createJsonlLogger(config);
  const server = createAppServer({ config, apiKey, log });
  let shuttingDown = false;
  const stop = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    server.close();
    const confirmed = await server.shutdown();
    server.closeAllConnections();
    if (!confirmed) process.exitCode = 1;
  };
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  server.once('close', () => { process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop); });
  server.once('error', () => {
    process.stderr.write('Voice server could not listen on loopback\n');
    process.exitCode = 1;
  });
  server.listen(config.port, config.host, () => {
    log({ ts: new Date().toISOString(), event: 'server.listening',
      sessionId: null, status: 200, ms: 0, host: config.host, port: server.address().port });
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { main(); } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
