import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createParser } from 'eventsource-parser';
import { computePanelLayout, createCanvasWindowLayout, DEFAULT_PANEL_WIDTH, normalizePanelWidth } from './canvas-layout.mjs';
import {
  CANVAS_FRAME_CSP,
  CANVAS_HOST_CSP,
  CANVAS_HOST_URL,
  installCanvasSessionGuards,
  installCanvasViewGuards,
  isTrustedCanvasIpc,
  isValidCanvasId,
  isValidCanvasInstanceId,
  parseCanvasFrameUrl,
  validateCanvasActionStatus,
  validateCanvasInteractionEvent,
  validateCanvasInteractionMeta,
  validateCanvasInteractionsMeta,
  wrapCanvasFrameHtml,
} from './canvas-security.mjs';

export const CANVAS_DRAG_TIMEOUT_MS = 10_000;
export const CANVAS_NAVIGATION_TIMEOUT_MS = 2500;
const SCRIM_CSS = 'html::after { content: ""; position: fixed; inset: 0; z-index: 2147483647; background: rgba(0, 0, 0, 0.12); pointer-events: none; }';

export { COLLAPSED_WIDTH, DETACHED_RAIL_WIDTH, MIN_PANEL_WIDTH, MAX_PANEL_WIDTH, computePanelLayout } from './canvas-layout.mjs';

export function computeCanvasBounds({ width, height, openCount, collapsed }) {
  const { canvasVisible, canvasBounds } = computePanelLayout({ width, height, openCount, collapsed });
  return { visible: canvasVisible, bounds: canvasBounds };
}

export function createSseParser(onEvent) {
  const parser = createParser({
    onEvent: ({ event, data }) => onEvent({ event: event || 'message', data }),
  });
  return {
    push(chunk) { parser.feed(chunk); },
    // EOF discards an incomplete event; only a blank line dispatches it.
    end() { parser.reset(); },
  };
}

function normalizeCanvasRecord(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (!isValidCanvasId(raw.id) || typeof raw.html !== 'string') return null;
  if (raw.instanceId !== undefined && !isValidCanvasInstanceId(raw.instanceId)) return null;
  const title = typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim().slice(0, 160) : raw.id;
  const htmlRevision = Number.isInteger(raw.htmlRevision) && raw.htmlRevision >= 1 ? raw.htmlRevision : 1;
  const dataRevision = Number.isInteger(raw.dataRevision) && raw.dataRevision >= 0 ? raw.dataRevision : 0;
  const hasManifest = raw.hasManifest === true
    && Number.isInteger(raw.pageCount) && raw.pageCount >= 1 && raw.pageCount <= 200;
  return {
    id: raw.id,
    instanceId: raw.instanceId ?? null,
    revision: Number.isSafeInteger(raw.revision) && raw.revision >= 1 ? raw.revision : htmlRevision + dataRevision,
    title,
    html: raw.html,
    data: raw.data === undefined ? null : raw.data,
    pinned: raw.pinned === true,
    htmlRevision,
    dataRevision,
    hasManifest,
    pageCount: hasManifest ? raw.pageCount : 0,
    interactions: validateCanvasInteractionsMeta(raw.interactions),
    createdAtMs: Number.isFinite(raw.createdAtMs) ? raw.createdAtMs : 0,
    updatedAtMs: Number.isFinite(raw.updatedAtMs) ? raw.updatedAtMs : 0,
    expiresAtMs: Number.isFinite(raw.expiresAtMs) ? raw.expiresAtMs : 0,
  };
}

export async function loadCanvasHostAssets(baseUrl = import.meta.url) {
  const [html, css, js] = await Promise.all([
    readFile(new URL('./canvas-host.html', baseUrl), 'utf8'),
    readFile(new URL('./canvas-host.css', baseUrl), 'utf8'),
    readFile(new URL('./canvas-host.js', baseUrl), 'utf8'),
  ]);
  return new Map([
    [CANVAS_HOST_URL, {
      body: html,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': CANVAS_HOST_CSP,
        'X-Content-Type-Options': 'nosniff',
        'X-DNS-Prefetch-Control': 'off',
        'Cache-Control': 'no-store',
      },
    }],
    [`${CANVAS_HOST_URL}index.html`, {
      body: html,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': CANVAS_HOST_CSP,
        'X-Content-Type-Options': 'nosniff',
        'X-DNS-Prefetch-Control': 'off',
        'Cache-Control': 'no-store',
      },
    }],
    [`${CANVAS_HOST_URL}canvas-host.css`, {
      body: css,
      headers: {
        'Content-Type': 'text/css; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
      },
    }],
    [`${CANVAS_HOST_URL}canvas-host.js`, {
      body: js,
      headers: {
        'Content-Type': 'text/javascript; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
      },
    }],
  ]);
}

export function createCanvasProtocolHandler({ getHostAssets, getCanvasHtml }) {
  return request => {
    const assets = getHostAssets();
    const asset = assets?.get(request.url);
    if (asset) return new Response(asset.body, { status: 200, headers: asset.headers });
    const frame = parseCanvasFrameUrl(request.url);
    if (frame) {
      const html = getCanvasHtml(frame.id, frame.rev);
      if (typeof html !== 'string') return new Response('Not found', { status: 404 });
      return new Response(wrapCanvasFrameHtml(html), {
        status: 200,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': CANVAS_FRAME_CSP,
          'X-Content-Type-Options': 'nosniff',
          'X-DNS-Prefetch-Control': 'off',
          'Cache-Control': 'no-store',
          'Referrer-Policy': 'no-referrer',
        },
      });
    }
    return new Response('Not found', { status: 404 });
  };
}

export function createCanvasClient({
  origin,
  fetchImpl = fetch,
  onSnapshot = (_list, _actionStatuses = null) => {},
  getOpenCanvases = null,
  onRender = () => {},
  onSetData = () => {},
  onNavigate = (_navigation) => {},
  onActionStatus = (_status) => {},
  onClose = () => {},
  onMissing = () => {},
  onError = () => {},
  retryBaseMs = 1000,
  retryMaxMs = 15_000,
  missingRetryMs = 30_000,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
}) {
  let stopped = false;
  let running = false;
  let controller = null;
  let retryTimer;
  let retryDelayMs = retryBaseMs;
  let connectionGeneration = 0;
  let viewId = null;
  let queuedOpenKey = null;
  let openReports = Promise.resolve(true);

  function reportOpenCanvases(canvases, { force = false } = {}) {
    const lease = viewId;
    if (stopped || !lease || !controller) return Promise.resolve(false);
    const body = JSON.stringify({ viewId: lease, canvases });
    if (!force && body === queuedOpenKey) return openReports;
    queuedOpenKey = body;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]);
    // Serialize inventory changes so a late open report cannot undo a newer close.
    openReports = openReports.then(async () => {
      if (stopped || viewId !== lease) return false;
      try {
        const response = await fetchImpl(`${origin}/api/canvas/open`, {
          method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin },
          body, redirect: 'error', cache: 'no-store', signal,
        });
        void response.body?.cancel?.().catch(() => {});
        if (response.ok) return true;
      } catch {}
      if (!stopped && viewId === lease) {
        // Reconnect refreshes the connection-bound inventory after a transient failure.
        controller?.abort();
        scheduleRetry(retryBaseMs);
      }
      return false;
    });
    return openReports;
  }

  function scheduleRetry(delayMs) {
    if (stopped) return;
    clearTimer(retryTimer);
    retryTimer = setTimer(() => {
      retryTimer = undefined;
      void connect();
    }, delayMs);
    retryTimer?.unref?.();
  }

  function handleSseEvent({ event, data }, generation) {
    if (stopped || generation !== connectionGeneration || controller?.signal.aborted) return;
    let payload;
    try { payload = JSON.parse(data); } catch { return; }
    if (!payload || typeof payload !== 'object') return;
    if (event === 'snapshot' && Array.isArray(payload.canvases)) {
      viewId = typeof payload.viewId === 'string' && /^[a-f0-9]{32}$/.test(payload.viewId) ? payload.viewId : null;
      queuedOpenKey = null;
      onSnapshot(payload.canvases, Array.isArray(payload.actionStatuses) ? payload.actionStatuses : null);
      if (typeof getOpenCanvases === 'function') void reportOpenCanvases(getOpenCanvases());
      if (Array.isArray(payload.navigations)) {
        for (const navigation of payload.navigations) onNavigate(navigation);
      }
      if (Array.isArray(payload.actionStatuses)) {
        for (const status of payload.actionStatuses) onActionStatus(status);
      }
    } else if (event === 'render' && payload.canvas) {
      onRender(payload.canvas, payload.evicted || null);
    } else if (event === 'set-data' && isValidCanvasId(payload.id)) {
      onSetData(payload);
    } else if (event === 'navigate') {
      onNavigate(payload);
    } else if (event === 'action-status') {
      onActionStatus(payload);
    } else if (event === 'close' && isValidCanvasId(payload.id)) {
      onClose(payload.id);
    }
  }

  async function readSseBody(body, generation) {
    const decoder = new TextDecoder();
    const parser = createSseParser(event => handleSseEvent(event, generation));
    if (typeof body.getReader === 'function') {
      const reader = body.getReader();
      try {
        while (!stopped && generation === connectionGeneration) {
          const { done, value } = await reader.read();
          if (done) break;
          parser.push(typeof value === 'string' ? value : decoder.decode(value, { stream: true }));
        }
      } finally {
        try { reader.releaseLock(); } catch {}
      }
    } else if (Symbol.asyncIterator in body) {
      for await (const chunk of body) {
        if (stopped || generation !== connectionGeneration) break;
        parser.push(typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true }));
      }
    }
    const tail = decoder.decode();
    if (tail) parser.push(tail);
    parser.end();
  }

  async function connect() {
    if (stopped || running) return;
    running = true;
    controller = new AbortController();
    const signal = controller.signal;
    const generation = ++connectionGeneration;
    try {
      const eventsRes = await fetchImpl(`${origin}/api/canvas/events`, {
        method: 'GET',
        headers: { Accept: 'text/event-stream' },
        redirect: 'error',
        cache: 'no-store',
        signal,
      });
      if (stopped || signal.aborted || generation !== connectionGeneration) {
        await eventsRes.body?.cancel?.().catch(() => {});
        return;
      }
      if (eventsRes.status === 404) {
        await eventsRes.body?.cancel?.().catch(() => {});
        retryDelayMs = retryBaseMs;
        onMissing();
        scheduleRetry(missingRetryMs);
        return;
      }
      if (!eventsRes.ok || !eventsRes.body) {
        await eventsRes.body?.cancel?.().catch(() => {});
        throw new Error(`Canvas events returned ${eventsRes.status}`);
      }
      retryDelayMs = retryBaseMs;
      await readSseBody(eventsRes.body, generation);
      if (!stopped) scheduleRetry(retryBaseMs);
    } catch (error) {
      if (!stopped && error?.name !== 'AbortError') {
        onError(error);
        const delay = retryDelayMs;
        retryDelayMs = Math.min(retryMaxMs, retryDelayMs * 2);
        scheduleRetry(delay);
      }
    } finally {
      viewId = null;
      queuedOpenKey = null;
      running = false;
    }
  }

  return Object.freeze({
    start() {
      if (stopped) return;
      void connect();
    },
    stop() {
      stopped = true;
      connectionGeneration += 1;
      clearTimer(retryTimer);
      retryTimer = undefined;
      controller?.abort();
      controller = null;
    },
    reportOpenCanvases,
    reportState(state) {
      if (stopped) return Promise.resolve(false);
      return fetchImpl(`${origin}/api/canvas/state`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: origin,
        },
        body: JSON.stringify(state),
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.timeout(5000),
      }).then(res => {
        void res.body?.cancel?.().catch(() => {});
        return res.ok;
      }).catch(() => false);
    },
    async submitAction(canvasId, body) {
      if (stopped || !isValidCanvasId(canvasId)) {
        return { ok: false, status: 'unavailable', canvasId, reason: stopped ? 'client_stopped' : 'invalid_id' };
      }
      try {
        const res = await fetchImpl(`${origin}/api/canvas/${canvasId}/action`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Origin: origin,
          },
          body: JSON.stringify(body),
          redirect: 'error',
          cache: 'no-store',
          signal: AbortSignal.timeout(5000),
        });
        let parsed = null;
        try { parsed = await res.json(); } catch {}
        if (res.ok && parsed?.ok === true) {
          return {
            ok: true,
            status: typeof parsed.status === 'string' ? parsed.status : 'queued',
            canvasId,
            ...(typeof parsed.actionId === 'string' ? { actionId: parsed.actionId } : {}),
            ...(typeof parsed.instanceId === 'string' ? { instanceId: parsed.instanceId } : {}),
            ...(typeof parsed.eventId === 'string' ? { eventId: parsed.eventId } : {}),
            ...(typeof parsed.reason === 'string' ? { reason: parsed.reason } : {}),
          };
        }
        const reason = typeof parsed?.reason === 'string' ? parsed.reason
          : (res.status === 503 ? 'spool_unavailable' : res.status === 429 ? 'rate_limited' : 'action_rejected');
        return {
          ok: false,
          status: res.status === 503 ? 'unavailable' : 'rejected',
          canvasId,
          reason,
        };
      } catch {
        // Network drop / timeout after sending may have persisted in watcher: surface honest uncertain state.
        return { ok: false, status: 'uncertain', canvasId, reason: 'network_error' };
      }
    },
  });
}

export function validateCanvasStatePayload(payload, getOwnedRecord) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  for (const key of Object.keys(payload)) {
    if (key !== 'id' && key !== 'htmlRevision' && key !== 'page' && key !== 'navSeq' && key !== 'autoNarrate') return null;
  }
  const autoNarrate = payload.autoNarrate === undefined ? false : payload.autoNarrate;
  if (typeof autoNarrate !== 'boolean') return null;
  if (payload.id === null) {
    if ((payload.htmlRevision !== undefined && payload.htmlRevision !== null)
        || (payload.page !== undefined && payload.page !== null)
        || (payload.navSeq !== undefined && payload.navSeq !== null)) return null;
    return { id: null, htmlRevision: null, page: null, navSeq: null, autoNarrate: false, record: null };
  }
  if (!isValidCanvasId(payload.id)) return null;
  const record = getOwnedRecord(payload.id);
  if (!record) return null;
  if (!Number.isSafeInteger(payload.htmlRevision) || payload.htmlRevision !== record.htmlRevision) return null;
  const page = payload.page === undefined ? null : payload.page;
  if (page !== null) {
    if (!Number.isSafeInteger(page) || page < 1 || !record.hasManifest || page > record.pageCount) return null;
  }
  const navSeq = payload.navSeq === undefined ? null : payload.navSeq;
  if (navSeq !== null && (!Number.isSafeInteger(navSeq) || navSeq < 0)) return null;
  return { id: record.id, htmlRevision: record.htmlRevision, page, navSeq, autoNarrate, record };
}

// App-scoped ownership and transport registration. Hosts own only their presentation.
export function createCanvasManager({ canvasSession, ipcMain, loadHostAssets = loadCanvasHostAssets }) {
  const canvases = new Map();
  const presentations = new Map();
  const localPins = new Map();
  const listeners = new Set();
  const hosts = new Map();
  const placementChannels = new Set(['detach', 'reattach', 'focus', 'transfer-ready', 'retry']);
  const channels = ['collapse', 'resize', 'pin', 'close', 'state', ...placementChannels];
  const ipcListeners = new Map();
  const pageByKey = new Map();
  const detachedNarration = new Map();
  const inFlightActions = new Set();
  const actionStatuses = new Map();
  const RESOLVED_ACTION_STATUSES = new Set(['applied', 'rejected', 'canceled', 'superseded', 'expired']);
  let placementHandlers = null;
  let detachedNavigateHandler = null;
  let actionSubmitter = null;
  let stateObserver = null;
  let focusSeq = 0;
  let attachedWindowVisible = true;
  let attachedNarration = { eligible: false, activeId: null, focusSeq: 0, navSeq: null, autoNarrate: false };
  let currentTarget = null;
  let hostAssets = new Map();
  let initPromise;
  let destroyed = false;
  let nextHostGeneration = 0;
  let nextPlacementGeneration = 0;
  let attachedHost = null;

  function pageKey(record) {
    return `${record.id}:${record.instanceId ?? 'legacy'}:${record.htmlRevision}`;
  }
  function isTargetEligible(target) {
    if (!target) return false;
    if (target.kind === 'attached') {
      return attachedNarration.eligible && attachedWindowVisible && !!attachedNarration.activeId
        && presentations.get(attachedNarration.activeId)?.placement === 'attached'
        && canvases.has(attachedNarration.activeId);
    }
    const entry = detachedNarration.get(target.id);
    return !!entry?.eligible && presentations.get(target.id)?.placement === 'detached' && canvases.has(target.id);
  }
  function pickBestEligibleTarget() {
    const candidates = [];
    if (isTargetEligible({ kind: 'attached' })) {
      candidates.push({ target: { kind: 'attached' }, seq: attachedNarration.focusSeq });
    }
    for (const [id, entry] of detachedNarration.entries()) {
      if (isTargetEligible({ kind: 'detached', id })) {
        candidates.push({ target: { kind: 'detached', id }, seq: entry.focusSeq });
      }
    }
    candidates.sort((a, b) => b.seq - a.seq);
    return candidates[0]?.target ?? null;
  }
  function computeArbitratedState() {
    if (!isTargetEligible(currentTarget)) currentTarget = pickBestEligibleTarget();
    if (!currentTarget) return { id: null, htmlRevision: null, page: null, navSeq: null, autoNarrate: false };
    if (currentTarget.kind === 'attached') {
      const record = canvases.get(attachedNarration.activeId);
      const page = record?.hasManifest ? (pageByKey.get(pageKey(record)) ?? null) : null;
      return { id: record.id, htmlRevision: record.htmlRevision, page, navSeq: attachedNarration.navSeq, autoNarrate: attachedNarration.autoNarrate };
    }
    const entry = detachedNarration.get(currentTarget.id);
    const record = canvases.get(currentTarget.id);
    const page = record?.hasManifest ? (pageByKey.get(pageKey(record)) ?? null) : null;
    return { id: record.id, htmlRevision: record.htmlRevision, page, navSeq: entry.navSeq, autoNarrate: entry.autoNarrate };
  }
  function emitArbitratedState({ force = false } = {}) {
    if (destroyed || !stateObserver) return;
    stateObserver(computeArbitratedState(), { force });
  }

  function notify(change) {
    for (const listener of listeners) listener(change);
  }
  function remove(id) {
    presentations.delete(id);
    localPins.delete(id);
    detachedNarration.delete(id);
    actionStatuses.delete(id);
    canvases.delete(id);
  }
  function trustedHost(event) {
    const host = hosts.get(event?.sender?.id);
    return host && isTrustedCanvasIpc(event, host.contents) ? host : null;
  }
  function isOwner(contents, id) {
    const presentation = presentations.get(id), host = hosts.get(contents?.id);
    return !!host && host.contents === contents && presentation?.ownerHostId === contents.id
      && presentation.ownerGeneration === host.generation;
  }
  function isTransferTarget(contents, id, rev = null) {
    const presentation = presentations.get(id), record = canvases.get(id), host = hosts.get(contents?.id);
    const transfer = presentation?.transfer;
    if (!host || host.contents !== contents || host.contents.isDestroyed?.() || !record || !transfer) return false;
    if (transfer.phase !== 'preparing' || transfer.targetHostId !== contents.id
        || transfer.targetGeneration !== host.generation) return false;
    if (transfer.instanceId !== record.instanceId || transfer.htmlRevision !== record.htmlRevision) return false;
    return rev === null || record.htmlRevision === rev;
  }
  function canLoadFrame(contents, id, rev = null) {
    const host = hosts.get(contents?.id);
    if (!host || host.contents !== contents || host.frameBlocked) return false;
    const record = presentations.has(id) ? canvases.get(id) : undefined;
    if (!record || (rev !== null && record.htmlRevision !== rev)) return false;
    return isOwner(contents, id) || isTransferTarget(contents, id, rev);
  }
  function visibleCanvases(contents = null) {
    return [...presentations.entries()].filter(([id]) => !contents || isOwner(contents, id))
      .map(([id, presentation]) => {
        const record = canvases.get(id);
        return {
          ...record,
          pinned: localPins.get(id) ?? record.pinned,
          moving: Boolean(presentation.transfer),
          pendingActionStatus: actionStatuses.get(id) ?? null,
        };
      })
      .sort((a, b) => Number(b.pinned) - Number(a.pinned));
  }
  function detachedCanvases() {
    return [...presentations.entries()].filter(([, presentation]) => presentation.placement === 'detached')
      .map(([id, presentation]) => {
        const record = canvases.get(id);
        return {
          id,
          instanceId: record.instanceId,
          title: record.title,
          pinned: localPins.get(id) ?? record.pinned,
          moving: Boolean(presentation.transfer),
        };
      })
      .sort((a, b) => Number(b.pinned) - Number(a.pinned));
  }
  const manager = {
    getSession() { return canvasSession; },
    // Shared canonical cache; never sent to a renderer (HTML stays in the protocol).
    getRecord(id) { return presentations.has(id) ? canvases.get(id) : undefined; },
    isOwner,
    isTransferTarget,
    canLoadFrame,
    getHostGeneration(contents) {
      const host = hosts.get(contents?.id);
      return host && host.contents === contents ? host.generation : null;
    },
    getAttachedHost() {
      return attachedHost && !attachedHost.contents.isDestroyed?.()
        ? { contents: attachedHost.contents, generation: attachedHost.generation } : null;
    },
    getPresentation(id) {
      const item = presentations.get(id);
      return item ? { ...item, transfer: item.transfer ? { ...item.transfer } : null } : null;
    },
    getActionStatus(id) {
      return actionStatuses.get(id) ?? null;
    },
    visibleCanvases,
    detachedCanvases,
    getOpenCanvases() { return visibleCanvases().map(({ id, htmlRevision }) => ({ id, htmlRevision })); },
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    setPlacementHandlers(handlers) { placementHandlers = handlers || null; },
    setDetachedNavigateHandler(handler) { detachedNavigateHandler = typeof handler === 'function' ? handler : null; },
    setActionSubmitter(submitter) { actionSubmitter = typeof submitter === 'function' ? submitter : null; },
    routeDetachedNavigate(payload) {
      return detachedNavigateHandler ? detachedNavigateHandler(payload) : false;
    },
    setStateObserver(observer) { stateObserver = typeof observer === 'function' ? observer : null; },
    getCachedPage(record) {
      return record?.hasManifest ? (pageByKey.get(pageKey(record)) ?? null) : null;
    },
    getNarrationTarget() { return currentTarget ? { ...currentTarget } : null; },
    getNarrationState() { return computeArbitratedState(); },
    reportAttachedWindow({ visible = undefined, focused = false } = {}) {
      if (destroyed) return;
      if (typeof visible === 'boolean') attachedWindowVisible = visible;
      if (focused) {
        if (isTargetEligible({ kind: 'attached' })) {
          attachedNarration.focusSeq = ++focusSeq;
          currentTarget = { kind: 'attached' };
          emitArbitratedState();
        }
        // When the dashboard gains focus while no attached canvas is eligible, retain the last eligible target.
        return;
      }
      if (currentTarget?.kind === 'attached' && !isTargetEligible(currentTarget)) {
        emitArbitratedState();
      } else if (!currentTarget && isTargetEligible({ kind: 'attached' })) {
        attachedNarration.focusSeq = Math.max(attachedNarration.focusSeq, ++focusSeq);
        currentTarget = { kind: 'attached' };
        emitArbitratedState();
      }
    },
    reportAttachedState({ eligible = false, activeId = null, page = undefined, navSeq = null, autoNarrate = false, fromStateIpc = false, force = false } = {}) {
      if (destroyed) return;
      if (activeId && page !== undefined) {
        const record = canvases.get(activeId);
        if (record?.hasManifest) {
          if (page === null) pageByKey.delete(pageKey(record));
          else pageByKey.set(pageKey(record), page);
        }
      }
      attachedNarration = {
        eligible: Boolean(eligible),
        activeId,
        focusSeq: attachedNarration.focusSeq,
        navSeq,
        autoNarrate,
      };
      if (fromStateIpc) {
        if (activeId === null) {
          // Ignore background null/blur reports when a detached window is the active target.
          if (currentTarget?.kind === 'detached' && isTargetEligible(currentTarget)) return;
          if (currentTarget?.kind === 'attached') currentTarget = null;
          emitArbitratedState({ force });
          return;
        }
        if (isTargetEligible({ kind: 'attached' })) {
          if (!currentTarget || currentTarget.kind === 'attached' || !isTargetEligible(currentTarget)) {
            attachedNarration.focusSeq = ++focusSeq;
            currentTarget = { kind: 'attached' };
            emitArbitratedState({ force });
          } else if (force) {
            emitArbitratedState({ force: true });
          }
        }
        return;
      }
      if (currentTarget?.kind === 'attached' && !isTargetEligible(currentTarget)) {
        emitArbitratedState({ force });
      } else if (force && (!currentTarget || currentTarget.kind === 'attached')) {
        emitArbitratedState({ force: true });
      }
    },
    reportDetachedState(id, { eligible = undefined, focused = false, page = undefined, navSeq = undefined, autoNarrate = undefined, fromStateIpc = false, force = false } = {}) {
      if (destroyed || !isValidCanvasId(id)) return;
      const record = canvases.get(id);
      if (record && page !== undefined && record.hasManifest) {
        if (page === null) pageByKey.delete(pageKey(record));
        else pageByKey.set(pageKey(record), page);
      }
      const prev = detachedNarration.get(id) || { eligible: false, focusSeq: 0, navSeq: null, autoNarrate: false };
      const next = {
        eligible: eligible === undefined ? prev.eligible : Boolean(eligible),
        focusSeq: focused ? ++focusSeq : prev.focusSeq,
        navSeq: navSeq === undefined ? prev.navSeq : navSeq,
        autoNarrate: autoNarrate === undefined ? prev.autoNarrate : autoNarrate,
      };
      if (!next.eligible && !presentations.has(id)) detachedNarration.delete(id);
      else detachedNarration.set(id, next);
      if (focused && isTargetEligible({ kind: 'detached', id })) {
        currentTarget = { kind: 'detached', id };
        emitArbitratedState({ force });
        return;
      }
      if (fromStateIpc) {
        if (currentTarget?.kind === 'detached' && currentTarget.id === id && isTargetEligible(currentTarget)) {
          emitArbitratedState({ force });
        } else if (!currentTarget && isTargetEligible({ kind: 'detached', id })) {
          next.focusSeq = Math.max(next.focusSeq, ++focusSeq);
          currentTarget = { kind: 'detached', id };
          emitArbitratedState({ force });
        }
        return;
      }
      if (currentTarget?.kind === 'detached' && currentTarget.id === id && !isTargetEligible(currentTarget)) {
        emitArbitratedState({ force });
      } else if (!currentTarget && isTargetEligible({ kind: 'detached', id })) {
        next.focusSeq = Math.max(next.focusSeq, ++focusSeq);
        currentTarget = { kind: 'detached', id };
        emitArbitratedState({ force });
      }
    },
    notifyPrepareFailed(contents, id, reason) {
      const host = hosts.get(contents?.id);
      if (!host || host.contents !== contents) return;
      placementHandlers?.prepareFailed?.(host, id, reason);
    },
    attachDirect(id, { revealMain = false } = {}) {
      if (destroyed) return false;
      const presentation = presentations.get(id), record = canvases.get(id);
      if (!presentation || !record) return false;
      presentation.placement = 'attached';
      presentation.ownerHostId = attachedHost?.contents.id ?? null;
      presentation.ownerGeneration = attachedHost?.generation ?? null;
      presentation.placementGeneration = ++nextPlacementGeneration;
      presentation.transfer = null;
      detachedNarration.delete(id);
      notify({ type: 'transfer-commit', id, direction: 'reattach', revealMain: Boolean(revealMain), record });
      if (currentTarget?.kind === 'detached' && currentTarget.id === id) {
        currentTarget = null;
        emitArbitratedState();
      }
      return true;
    },
    rebindDetachedHost(id, contents, { frameBlocked = false } = {}) {
      if (destroyed) return false;
      const presentation = presentations.get(id);
      const host = hosts.get(contents?.id);
      if (!presentation || presentation.placement !== 'detached' || !host || host.contents !== contents || host.role !== 'detached') {
        return false;
      }
      host.frameBlocked = Boolean(frameBlocked);
      presentation.ownerHostId = contents.id;
      presentation.ownerGeneration = host.generation;
      presentation.placementGeneration = ++nextPlacementGeneration;
      return true;
    },
    setHostFrameBlocked(contents, blocked) {
      const host = hosts.get(contents?.id);
      if (!host || host.contents !== contents) return false;
      host.frameBlocked = Boolean(blocked);
      return true;
    },
    beginTransfer(id, { direction = '', targetHostId = null, targetGeneration = null, revealMain = false } = {}) {
      if (destroyed) return null;
      const presentation = presentations.get(id), record = canvases.get(id);
      if (!presentation || !record || presentation.transfer) return null;
      if (direction === 'detach' && presentation.placement !== 'attached') return null;
      if (direction === 'reattach' && presentation.placement !== 'detached') return null;
      if (direction !== 'detach' && direction !== 'reattach') return null;
      const generation = ++nextPlacementGeneration;
      presentation.transfer = {
        generation,
        direction,
        targetHostId,
        targetGeneration,
        instanceId: record.instanceId,
        htmlRevision: record.htmlRevision,
        revealMain: Boolean(revealMain),
        phase: 'preparing',
      };
      const copy = { ...presentation.transfer };
      notify({ type: 'transfer-start', id, transfer: copy });
      return copy;
    },
    setTransferTarget(id, generation, { targetHostId, targetGeneration }) {
      const presentation = presentations.get(id);
      if (destroyed || presentation?.transfer?.generation !== generation) return false;
      presentation.transfer.targetHostId = targetHostId;
      presentation.transfer.targetGeneration = targetGeneration;
      return true;
    },
    commitTransfer(id, generation) {
      if (destroyed) return { ok: false, reason: 'destroyed' };
      const presentation = presentations.get(id), record = canvases.get(id);
      const transfer = presentation?.transfer;
      if (!presentation || !record || !transfer || transfer.generation !== generation) {
        return { ok: false, reason: 'stale_transfer' };
      }
      if (record.instanceId !== transfer.instanceId || record.htmlRevision !== transfer.htmlRevision) {
        return { ok: false, reason: 'content_changed' };
      }
      const targetHost = hosts.get(transfer.targetHostId);
      if (!targetHost || targetHost.generation !== transfer.targetGeneration || targetHost.contents.isDestroyed?.()) {
        return { ok: false, reason: 'target_unavailable' };
      }
      presentation.placement = transfer.direction === 'detach' ? 'detached' : 'attached';
      presentation.ownerHostId = targetHost.contents.id;
      presentation.ownerGeneration = targetHost.generation;
      presentation.placementGeneration = transfer.generation;
      presentation.transfer = null;
      if (transfer.direction === 'reattach') detachedNarration.delete(id);
      notify({
        type: 'transfer-commit',
        id,
        direction: transfer.direction,
        revealMain: transfer.revealMain,
        record,
      });
      if (transfer.direction === 'reattach' && currentTarget?.kind === 'detached' && currentTarget.id === id) {
        currentTarget = null;
        emitArbitratedState();
      }
      return { ok: true, direction: transfer.direction, revealMain: transfer.revealMain, record };
    },
    rollbackTransfer(id, generation, reason = 'failed') {
      const presentation = presentations.get(id);
      if (!presentation || presentation.transfer?.generation !== generation) return false;
      const direction = presentation.transfer.direction;
      presentation.transfer = null;
      notify({ type: 'transfer-rollback', id, direction, reason });
      return true;
    },
    registerHost(contents, handlers, { role = 'host', canvasId = null } = {}) {
      if (destroyed) throw new Error('Canvas manager is destroyed');
      const host = { contents, handlers, role, canvasId, generation: ++nextHostGeneration };
      hosts.set(contents.id, host);
      if (role === 'attached') {
        const prevAttached = attachedHost;
        if (prevAttached) {
          if (prevAttached.contents.id !== contents.id) hosts.delete(prevAttached.contents.id);
          notify({
            type: 'host-removed',
            role: 'attached',
            hostId: prevAttached.contents.id,
            generation: prevAttached.generation,
            canvasId: null,
          });
        }
        attachedHost = host;
        for (const presentation of presentations.values()) {
          if (presentation.placement !== 'attached') continue;
          presentation.ownerHostId = contents.id;
          presentation.ownerGeneration = host.generation;
          presentation.placementGeneration = ++nextPlacementGeneration;
        }
        notify({ type: 'host', role: 'attached', hostId: contents.id, generation: host.generation });
      }
      return () => {
        if (hosts.get(contents.id)?.generation !== host.generation) return;
        hosts.delete(contents.id);
        if (attachedHost === host) attachedHost = null;
        notify({ type: 'host-removed', role: host.role, hostId: contents.id, generation: host.generation, canvasId: host.canvasId });
      };
    },
    init() {
      if (destroyed) return Promise.resolve();
      if (initPromise) return initPromise;
      initPromise = (async () => {
        hostAssets = await loadHostAssets();
        if (destroyed) return;
        await installCanvasSessionGuards(canvasSession, {
          allowRequest(details) {
            const host = hosts.get(details?.webContentsId);
            if (!host || host.contents.isDestroyed()) return false;
            const frame = parseCanvasFrameUrl(details.url);
            if (!frame) return true; // Static host assets already pass the URL allowlist.
            return canLoadFrame(host.contents, frame.id, frame.rev);
          },
        });
        if (destroyed) return;
        canvasSession.protocol.handle('app', createCanvasProtocolHandler({
          getHostAssets: () => hostAssets,
          getCanvasHtml: (id, rev) => {
            const record = manager.getRecord(id);
            return record?.htmlRevision === rev ? record.html : null;
          },
        }));
        ipcMain.handle('canvas:snapshot', event => {
          const host = trustedHost(event);
          if (!host) throw new Error('Untrusted canvas frame');
          return host.handlers.snapshot(event);
        });
        ipcMain.handle('canvas:interaction', async (event, rawEvent, rawMeta = undefined) => {
          const host = trustedHost(event);
          if (!host) throw new Error('Untrusted canvas frame');
          const canvasId = host.role === 'detached' ? host.canvasId : host.handlers.getActiveCanvasId?.();
          if (!isValidCanvasId(canvasId) || !isOwner(host.contents, canvasId) || host.frameBlocked) {
            return { ok: false, status: 'rejected', reason: 'not_owner' };
          }
          const presentation = presentations.get(canvasId);
          const record = canvases.get(canvasId);
          if (!presentation || !record || presentation.transfer) {
            return { ok: false, status: 'rejected', canvasId, reason: 'canvas_busy' };
          }
          if (!record.interactions?.enabled) {
            return { ok: false, status: 'rejected', canvasId, reason: 'interactions_disabled' };
          }
          const cleanEvent = validateCanvasInteractionEvent(rawEvent);
          if (!cleanEvent || !record.interactions.allowedTypes.includes(cleanEvent.type)) {
            return { ok: false, status: 'rejected', canvasId, reason: 'invalid_interaction' };
          }
          if (!record.instanceId) {
            return { ok: false, status: 'rejected', canvasId, eventId: cleanEvent.eventId, reason: 'missing_instance' };
          }
          if (rawMeta !== undefined && rawMeta !== null) {
            const cleanMeta = validateCanvasInteractionMeta(rawMeta);
            if (!cleanMeta) {
              return { ok: false, status: 'rejected', canvasId, eventId: cleanEvent.eventId, reason: 'invalid_interaction' };
            }
            if (cleanMeta.instanceId !== undefined && cleanMeta.instanceId !== record.instanceId) {
              return { ok: false, status: 'rejected', canvasId, eventId: cleanEvent.eventId, reason: 'stale_instance' };
            }
            if (cleanMeta.htmlRevision !== undefined && cleanMeta.htmlRevision !== record.htmlRevision) {
              return { ok: false, status: 'rejected', canvasId, eventId: cleanEvent.eventId, reason: 'stale_revision' };
            }
          }
          if (inFlightActions.has(canvasId)) {
            return { ok: false, status: 'rejected', canvasId, eventId: cleanEvent.eventId, reason: 'move_pending' };
          }
          if (!actionSubmitter) {
            return { ok: false, status: 'unavailable', canvasId, eventId: cleanEvent.eventId, reason: 'spool_unavailable' };
          }
          const body = {
            action: 'send_to_orch',
            htmlRevision: record.htmlRevision,
            nonce: randomUUID(),
            payload: { ...cleanEvent, instanceId: record.instanceId },
          };
          inFlightActions.add(canvasId);
          try {
            const result = await actionSubmitter({ canvasId, body });
            const status = typeof result?.status === 'string' ? result.status : (result?.ok === true ? 'queued' : 'unavailable');
            const receipt = {
              ok: result?.ok === true,
              status,
              canvasId,
              instanceId: record.instanceId,
              eventId: cleanEvent.eventId,
              ...(typeof result?.actionId === 'string' ? { actionId: result.actionId } : {}),
              ...(typeof result?.reason === 'string' ? { reason: result.reason } : {}),
            };
            if (status === 'queued' || status === 'delivered' || status === 'uncertain') {
              const cached = validateCanvasActionStatus({
                canvasId,
                instanceId: record.instanceId,
                eventId: cleanEvent.eventId,
                status,
                ...(receipt.actionId ? { actionId: receipt.actionId } : {}),
                ...(receipt.reason ? { reason: receipt.reason } : {}),
              });
              if (cached) actionStatuses.set(canvasId, cached);
            }
            return receipt;
          } catch {
            const cached = validateCanvasActionStatus({
              canvasId,
              instanceId: record.instanceId,
              eventId: cleanEvent.eventId,
              status: 'uncertain',
              reason: 'network_error',
            });
            if (cached) actionStatuses.set(canvasId, cached);
            return { ok: false, status: 'uncertain', canvasId, instanceId: record.instanceId, eventId: cleanEvent.eventId, reason: 'network_error' };
          } finally {
            inFlightActions.delete(canvasId);
          }
        });
        for (const channel of channels) {
          const isPlacement = placementChannels.has(channel);
          const listener = (event, payload) => {
            const host = trustedHost(event);
            if (!host) return;
            if (isPlacement) placementHandlers?.[channel]?.(host, payload);
            else host.handlers[channel]?.(event, payload);
          };
          ipcListeners.set(channel, listener);
          ipcMain.on(`canvas:${channel}`, listener);
        }
      })();
      return initPromise;
    },
    applySnapshot(list, snapshotActionStatuses = null) {
      if (destroyed || !Array.isArray(list)) return;
      const seen = new Set();
      for (const raw of list) {
        const record = normalizeCanvasRecord(raw);
        if (!record) continue;
        seen.add(record.id);
        const prev = canvases.get(record.id);
        // A snapshot may reconcile an open incarnation, never open its replacement.
        if (prev && prev.instanceId !== record.instanceId) {
          presentations.delete(record.id);
          localPins.delete(record.id);
          detachedNarration.delete(record.id);
          actionStatuses.delete(record.id);
        } else if (prev && prev.instanceId === record.instanceId && record.htmlRevision > prev.htmlRevision) {
          const presentation = presentations.get(record.id);
          if (presentation?.transfer) presentation.transfer = null;
        }
        if (!prev || prev.instanceId !== record.instanceId || record.revision >= prev.revision) {
          canvases.set(record.id, record);
        }
      }
      for (const id of canvases.keys()) if (!seen.has(id)) remove(id);
      if (Array.isArray(snapshotActionStatuses)) {
        // Reconcile cached pending action statuses against the authoritative snapshot so a missed
        // terminal SSE event during reconnect can never replay stale 'queued' status on detach.
        const nextStatuses = new Map();
        for (const rawStatus of snapshotActionStatuses) {
          const valid = validateCanvasActionStatus(rawStatus);
          if (!valid || !presentations.has(valid.canvasId) || RESOLVED_ACTION_STATUSES.has(valid.status)) continue;
          const record = canvases.get(valid.canvasId);
          if (valid.instanceId && record?.instanceId && valid.instanceId !== record.instanceId) continue;
          nextStatuses.set(valid.canvasId, valid);
        }
        actionStatuses.clear();
        for (const [id, st] of nextStatuses.entries()) actionStatuses.set(id, st);
      }
      notify({ type: 'snapshot' });
      if (currentTarget && !isTargetEligible(currentTarget)) emitArbitratedState();
    },
    applyRender(raw, evictedId = null) {
      if (destroyed) return;
      const record = normalizeCanvasRecord(raw);
      if (!record) return;
      const prev = canvases.get(record.id);
      if (prev?.instanceId === record.instanceId && record.revision <= prev.revision) return;
      const evicted = evictedId && isValidCanvasId(evictedId) && canvases.has(evictedId) ? evictedId : null;
      if (evicted) remove(evicted);
      let abortedTransfer = null;
      if (prev && prev.instanceId !== record.instanceId) {
        const prevPresentation = presentations.get(record.id);
        if (prevPresentation?.transfer) abortedTransfer = { ...prevPresentation.transfer };
        localPins.delete(record.id);
        detachedNarration.delete(record.id);
        actionStatuses.delete(record.id);
        presentations.delete(record.id);
      } else if (prev && prev.instanceId === record.instanceId && record.htmlRevision > prev.htmlRevision) {
        const currentPresentation = presentations.get(record.id);
        if (currentPresentation?.transfer) {
          abortedTransfer = { ...currentPresentation.transfer };
          currentPresentation.transfer = null;
        }
      }
      canvases.set(record.id, record);
      if (!presentations.has(record.id) || prev?.instanceId !== record.instanceId) {
        presentations.set(record.id, {
          canvasId: record.id,
          instanceId: record.instanceId,
          placement: 'attached',
          ownerHostId: attachedHost?.contents.id ?? null,
          ownerGeneration: attachedHost?.generation ?? null,
          placementGeneration: ++nextPlacementGeneration,
          transfer: null,
        });
      }
      notify({ type: 'render', record, prev, evictedId: evicted, abortedTransfer });
      if (currentTarget && !isTargetEligible(currentTarget)) emitArbitratedState();
    },
    applySetData(payload) {
      if (destroyed || !isValidCanvasId(payload?.id)) return;
      const record = canvases.get(payload.id);
      if (!record || record.instanceId !== (payload.instanceId ?? null)
          || !Number.isSafeInteger(payload.dataRevision) || payload.dataRevision <= record.dataRevision) return;
      const revision = payload.revision ?? record.htmlRevision + payload.dataRevision;
      if (!Number.isSafeInteger(revision) || revision <= record.revision) return;
      record.data = payload.data === undefined ? null : payload.data;
      record.dataRevision = payload.dataRevision;
      record.revision = revision;
      if (Number.isFinite(payload.updatedAtMs)) record.updatedAtMs = payload.updatedAtMs;
      if (Number.isFinite(payload.expiresAtMs)) record.expiresAtMs = payload.expiresAtMs;
      const cachedStatus = actionStatuses.get(record.id);
      const dataObj = record.data && typeof record.data === 'object' && !Array.isArray(record.data) ? record.data : null;
      if (cachedStatus && dataObj && (
        (cachedStatus.eventId && (dataObj.lastEventId === cachedStatus.eventId || dataObj.rejectedEventId === cachedStatus.eventId || dataObj.canceledEventId === cachedStatus.eventId))
        || (cachedStatus.actionId && (dataObj.appliedActionId === cachedStatus.actionId || dataObj.canceledActionId === cachedStatus.actionId))
      )) {
        actionStatuses.delete(record.id);
      }
      if (presentations.has(record.id)) notify({ type: 'set-data', record });
    },
    applyActionStatus(raw) {
      if (destroyed) return;
      const status = validateCanvasActionStatus(raw);
      if (!status || !presentations.has(status.canvasId)) return;
      const record = canvases.get(status.canvasId);
      if (status.instanceId && record?.instanceId && status.instanceId !== record.instanceId) return;
      if (RESOLVED_ACTION_STATUSES.has(status.status)) {
        actionStatuses.delete(status.canvasId);
      } else {
        actionStatuses.set(status.canvasId, status);
      }
      notify({ type: 'action-status', status });
    },
    applyClose(id) {
      if (destroyed || !isValidCanvasId(id)) return;
      const hadTarget = currentTarget !== null;
      remove(id);
      notify({ type: 'close', id });
      if (hadTarget && !isTargetEligible(currentTarget)) emitArbitratedState();
    },
    applyMissing() {
      if (destroyed) return;
      canvases.clear(); presentations.clear(); localPins.clear(); detachedNarration.clear(); actionStatuses.clear();
      currentTarget = null;
      notify({ type: 'missing' });
    },
    dismiss(id) {
      if (destroyed || !presentations.delete(id)) return;
      actionStatuses.delete(id);
      const hadTarget = currentTarget !== null;
      detachedNarration.delete(id);
      notify({ type: 'close', id });
      if (hadTarget && !isTargetEligible(currentTarget)) emitArbitratedState();
    },
    togglePin(id) {
      const record = manager.getRecord(id);
      if (!record || destroyed) return;
      localPins.set(id, !(localPins.get(id) ?? record.pinned));
      notify({ type: 'pin', id });
    },
    async reloadAssets() {
      const assets = await loadHostAssets();
      if (!destroyed) hostAssets = assets;
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      placementHandlers = null;
      detachedNavigateHandler = null;
      actionSubmitter = null;
      stateObserver = null;
      currentTarget = null;
      inFlightActions.clear();
      hosts.clear(); listeners.clear(); canvases.clear(); presentations.clear(); localPins.clear();
      pageByKey.clear(); detachedNarration.clear();
      if (ipcListeners.size) {
        ipcMain.removeHandler?.('canvas:snapshot');
        ipcMain.removeHandler?.('canvas:interaction');
        for (const [channel, listener] of ipcListeners) ipcMain.removeListener(`canvas:${channel}`, listener);
        canvasSession.protocol.unhandle?.('app');
      }
    },
  };
  return Object.freeze(manager);
}

export function createCanvasViewController({
  parentWindow,
  manager: sharedManager = null,
  canvasSession,
  WebContentsViewClass,
  voiceView,
  screen,
  panelWidth: initialPanelWidth = DEFAULT_PANEL_WIDTH,
  fullScreen: initialFullScreen = false,
  onPanelWidthChange = (_width, _fullScreen) => {},
  onStateChange = /** @type {(state: any) => any} */ (_state => {}),
  onOpenChange = /** @type {(canvases: any[]) => any} */ (_canvases => {}),
  stateRetryBaseMs = 1000,
  stateRetryMaxMs = 15_000,
  maxStateRetries = 5,
  preloadPath,
  ipcMain,
  loadHostAssets = loadCanvasHostAssets,
  getAppMetrics = null,
  subframePollMs = 2000,
  onLog = () => {},
  onClientEvent = /** @type {(errorClass: string) => void} */ (_errorClass => {}),
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  setIntervalImpl = setInterval,
  clearIntervalImpl = clearInterval,
}) {
  const manager = sharedManager || createCanvasManager({ canvasSession, ipcMain, loadHostAssets });
  const canvases = {
    get: id => manager.isOwner(view?.webContents, id) ? manager.getRecord(id) : undefined,
    has: id => manager.isOwner(view?.webContents, id),
  };
  let unregisterHost = () => {};
  let unsubscribeManager = () => {};
  const subframeRecoveries = new Map();
  let containerView = null;
  let view = null;
  let panelWidth = normalizePanelWidth(initialPanelWidth);
  let fullScreen = initialFullScreen === true;
  let drag = null;
  let lastDragId = 0;
  let dragTimer;
  let scrimVisible = false;
  let scrimKey = null;
  let scrimGeneration = 0;
  let collapsed = false;
  let activeId = null;
  let forceSelectId = null;
  let destroyed = false;
  let initialized = false;
  let recoveryTimer;
  let subframeTimer;
  let recentCrashCount = 0;
  let lastCrashAtMs = 0;
  let recentRealCrashCount = 0;
  let lastRealCrashAtMs = 0;
  let currentState = null;
  let currentStateInstanceId = null;
  let syncedStateKey = null;
  let inFlightStateKey = null;
  let stateSyncGeneration = 0;
  let stateRetryTimer;
  let stateRetryCount = 0;
  let lastNavigationSeq = 0;
  let pendingNavigation = null;
  let navigationDeadlineMs = 0;
  let navigationTimer;

  function clearPendingNavigation() {
    clearTimer(navigationTimer);
    navigationTimer = undefined;
    pendingNavigation = null;
  }

  function clearStateRetry() {
    clearTimer(stateRetryTimer);
    stateRetryTimer = undefined;
  }

  function isCurrentStateStillValid() {
    if (!currentState) return false;
    if (currentState.id === null) return manager.getNarrationState().id === null;
    const presentation = manager.getPresentation(currentState.id);
    if (!presentation) return false;
    if (presentation.placement === 'attached' && collapsed) return false;
    const record = manager.getRecord(currentState.id);
    if (!record || record.instanceId !== currentStateInstanceId || record.htmlRevision !== currentState.htmlRevision) return false;
    if (currentState.page !== null && (!record.hasManifest || currentState.page > record.pageCount)) return false;
    return true;
  }

  function scheduleStateRetry(generation) {
    if (destroyed || stateRetryCount >= maxStateRetries) return;
    const delayMs = Math.min(stateRetryMaxMs, stateRetryBaseMs * (2 ** stateRetryCount));
    stateRetryCount += 1;
    clearStateRetry();
    stateRetryTimer = setTimer(() => {
      stateRetryTimer = undefined;
      if (destroyed || generation !== stateSyncGeneration || !isCurrentStateStillValid()) return;
      emitState(currentState, { force: true, isRetry: true });
    }, delayMs);
    stateRetryTimer?.unref?.();
  }

  function emitState(next, { force = false, isRetry = false, allowRetry = true } = {}) {
    currentState = next;
    currentStateInstanceId = next.id === null ? null : manager.getRecord(next.id)?.instanceId ?? null;
    const key = JSON.stringify([currentStateInstanceId, next]);
    if (!force && (key === syncedStateKey || key === inFlightStateKey)) return;
    clearStateRetry();
    if (!isRetry) stateRetryCount = 0;
    const generation = ++stateSyncGeneration;
    inFlightStateKey = key;
    const finish = ok => {
      if (destroyed || generation !== stateSyncGeneration) return;
      inFlightStateKey = null;
      if (ok === false) {
        syncedStateKey = null;
        if (allowRetry) scheduleStateRetry(generation);
      } else {
        syncedStateKey = key;
        stateRetryCount = 0;
      }
    };
    try {
      const result = onStateChange(next);
      if (result && typeof result.then === 'function') {
        void result.then(
          ok => finish(ok !== false),
          () => finish(false),
        );
      } else {
        finish(result !== false);
      }
    } catch {
      finish(false);
    }
  }

  function syncAttachedEligibility({ force = false } = {}) {
    const list = visibleCanvases();
    const eligible = !collapsed && list.length > 0 && Boolean(activeId) && list.some(item => item.id === activeId);
    manager.reportAttachedState({
      eligible,
      activeId: eligible ? activeId : null,
      fromStateIpc: false,
      force,
    });
  }

  function clearStateIfEmpty() {
    syncAttachedEligibility();
    if ((collapsed || visibleCanvases().length === 0) && manager.getNarrationTarget() === null) {
      emitState({ id: null, htmlRevision: null, page: null, navSeq: null, autoNarrate: false });
    }
  }

  function visibleCanvases() {
    return (view ? manager.visibleCanvases(view.webContents) : []).map(({ html: _html, ...record }) => record);
  }

  function snapshotPayload() {
    const list = visibleCanvases();
    const detached = manager.detachedCanvases();
    if (pendingNavigation && now() >= navigationDeadlineMs) clearPendingNavigation();
    if (!list.some(item => item.id === activeId)) {
      activeId = list.length > 0 ? list[0].id : null;
    }
    if (pendingNavigation && !list.some(item => item.id === pendingNavigation.id
        && item.htmlRevision === pendingNavigation.htmlRevision)) clearPendingNavigation();
    const selectActive = forceSelectId !== null && forceSelectId === activeId;
    return {
      type: 'snapshot',
      hostRole: 'attached',
      canvases: list,
      detached,
      activeId,
      ...(selectActive ? { selectActive: true } : {}),
      collapsed,
      ...layoutPayload(),
      ...(pendingNavigation ? { navigation: { type: 'navigate', ...pendingNavigation } } : {}),
    };
  }

  function getContentDimensions() {
    const contentBounds = parentWindow?.getContentBounds?.() || parentWindow?.getBounds?.() || { width: 0, height: 0 };
    return { width: contentBounds.width, height: contentBounds.height };
  }

  function displayedWidth() {
    const { width } = getContentDimensions();
    return normalizePanelWidth(drag?.width ?? (fullScreen ? width : panelWidth), width, { snap: false });
  }

  function layoutPayload() {
    return { panelWidth: displayedWidth(), preferredWidth: panelWidth, fullScreen,
      windowWidth: getContentDimensions().width, dragging: drag !== null };
  }

  function removeScrim(key) {
    const wc = voiceView.webContents;
    if (key && !wc.isDestroyed()) void wc.removeInsertedCSS(key).catch(() => {});
  }

  function setScrim(visible) {
    if (scrimVisible === visible) return;
    scrimVisible = visible;
    const generation = ++scrimGeneration;
    removeScrim(scrimKey);
    scrimKey = null;
    const wc = voiceView.webContents;
    if (!visible || wc.isDestroyed()) return;
    // Draw in the dashboard renderer so no native layer can intercept clicks.
    void wc.insertCSS(SCRIM_CSS).then(key => {
      if (destroyed || generation !== scrimGeneration) removeScrim(key);
      else scrimKey = key;
    }).catch(() => {});
  }

  const onVoiceLoad = () => {
    const visible = scrimVisible;
    setScrim(false);
    setScrim(visible);
  };

  function clearDrag(notify = false) {
    if (!drag) return;
    const id = drag.id;
    drag = null;
    clearTimer(dragTimer);
    dragTimer = undefined;
    if (notify) sendToHost({ type: 'drag-ended', dragId: id });
  }

  function cancelDrag() {
    if (!drag) return;
    clearDrag(true);
    updateLayout();
  }

  function armDragTimeout() {
    clearTimer(dragTimer);
    dragTimer = setTimer(cancelDrag, CANVAS_DRAG_TIMEOUT_MS);
    dragTimer?.unref?.();
  }

  const windowLayout = createCanvasWindowLayout({
    parentWindow,
    applyLayout({ canvasVisible, voiceBounds, canvasBounds, dimmed }) {
      voiceView.setBounds(voiceBounds);
      setScrim(canvasVisible && dimmed && !fullScreen);
      if (view) {
        // Only the temporary drag capture layer needs a full-window native view.
        view.setBounds(drag && canvasVisible ? voiceBounds : canvasBounds);
        view.setVisible(canvasVisible);
      }
    },
  });

  function updateLayout({ closing = false } = {}) {
    if ((destroyed && !closing) || !parentWindow || parentWindow.isDestroyed?.()) return;
    const openCount = closing ? 0 : visibleCanvases().length;
    const detachedCount = closing ? 0 : manager.detachedCanvases().length;
    if (!openCount || collapsed) clearDrag(true);
    // Resizing changes display bounds only, never the preference or mode.
    windowLayout.update({ openCount, detachedCount, collapsed, panelWidth: displayedWidth() });
    sendToHost({ type: 'layout', ...layoutPayload() });
    reconcileSubframeMonitor(openCount);
  }

  function sendToHost(payload) {
    const wc = view?.webContents;
    if (!wc || wc.isDestroyed?.() || wc.getURL?.() !== CANVAS_HOST_URL) return false;
    wc.send('canvas:update', payload);
    return true;
  }

  function requestSubframeRecovery(id, reason) {
    const record = canvases.get(id);
    if (!record) return false;
    const key = `${record.id}:${record.instanceId}:${record.htmlRevision}`;
    const count = subframeRecoveries.get(key) || 0;
    if (count >= 3) return false;
    subframeRecoveries.set(key, count + 1);
    onLog(`canvas iframe recovery id=${id} reason=${reason}`);
    onClientEvent('canvas_subframe_recovery');
    return sendToHost({ type: 'recover-frame', id });
  }

  function checkSubframeHealth() {
    if (destroyed || !view || collapsed) return false;
    const wc = view.webContents;
    if (!wc || wc.isDestroyed?.()) return false;
    const frames = wc.mainFrame?.frames;
    if (!Array.isArray(frames) || frames.length === 0) return false;
    let livePids = null;
    if (typeof getAppMetrics === 'function') {
      try {
        const metrics = getAppMetrics();
        if (Array.isArray(metrics)) {
          livePids = new Set(metrics.map(m => m?.pid).filter(pid => Number.isInteger(pid) && pid > 0));
        }
      } catch {}
    }
    let recovered = false;
    for (const frame of frames) {
      let frameUrl = '';
      try { frameUrl = frame?.url || ''; } catch { continue; }
      const parsed = parseCanvasFrameUrl(frameUrl);
      if (!parsed || !canvases.has(parsed.id)) continue;
      let isDead = false;
      try {
        if (typeof frame.isDestroyed === 'function' && frame.isDestroyed()) isDead = true;
        else if (livePids && Number.isInteger(frame.osProcessId) && frame.osProcessId > 0 && !livePids.has(frame.osProcessId)) {
          isDead = true;
        }
      } catch {
        isDead = true;
      }
      if (isDead && requestSubframeRecovery(parsed.id, 'subframe_process_gone')) {
        recovered = true;
      }
    }
    return recovered;
  }

  function stopSubframeMonitor() {
    if (!subframeTimer) return;
    clearIntervalImpl(subframeTimer);
    subframeTimer = undefined;
  }

  function reconcileSubframeMonitor(openCount) {
    if (destroyed || !view || openCount <= 0 || collapsed || !subframePollMs || subframePollMs <= 0) {
      stopSubframeMonitor();
      return;
    }
    if (subframeTimer) return;
    subframeTimer = setIntervalImpl(() => { checkSubframeHealth(); }, subframePollMs);
    subframeTimer?.unref?.();
  }

  function publishSnapshot() {
    updateLayout();
    const sent = sendToHost(snapshotPayload());
    if (sent && forceSelectId && forceSelectId === activeId) forceSelectId = null;
    onOpenChange(manager.getOpenCanvases());
  }

  function detachView() {
    stopSubframeMonitor();
    clearDrag();
    setScrim(false);
    if (!view) return;
    const oldView = view;
    unregisterHost();
    view = null;
    try {
      if (parentWindow && !parentWindow.isDestroyed?.()) {
        (containerView || parentWindow.contentView)?.removeChildView?.(oldView);
      }
    } catch {}
    if (!oldView.webContents.isDestroyed?.()) oldView.webContents.close?.();
  }

  function mountView() {
    if (destroyed || !parentWindow || parentWindow.isDestroyed?.()) return null;
    detachView();
    const nextView = new WebContentsViewClass({
      webPreferences: {
        session: manager.getSession(),
        preload: preloadPath,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        webSecurity: true,
        allowRunningInsecureContent: false,
        webviewTag: false,
      },
    });
    const wc = nextView.webContents;
    nextView.setBackgroundColor?.('#00000000');
    installCanvasViewGuards(wc, { hasCanvasId: id => manager.canLoadFrame(wc, id) });
    wc.on('did-finish-load', () => {
      if (view !== nextView || destroyed) return;
      clearDrag(true);
      lastDragId = 0;
      publishSnapshot();
    });
    wc.on('did-fail-load', (_event, code, _description, validatedURL, isMainFrame) => {
      if (view !== nextView || destroyed || isMainFrame || code === -3) return;
      const parsed = parseCanvasFrameUrl(validatedURL);
      if (parsed) {
        if (manager.isTransferTarget(wc, parsed.id)) manager.notifyPrepareFailed(wc, parsed.id, `did_fail_load_${code}`);
        else requestSubframeRecovery(parsed.id, `did_fail_load_${code}`);
      }
    });
    wc.on('render-process-gone', (_event, details) => {
      if (view !== nextView || destroyed) return;
      const reason = details?.reason || 'unknown';
      onLog(`canvas renderer gone reason=${reason}`);
      detachView();
      const ts = now();
      if (ts - lastCrashAtMs > 30_000) recentCrashCount = 0;
      lastCrashAtMs = ts;
      recentCrashCount++;
      if (reason !== 'clean-exit') {
        if (ts - lastRealCrashAtMs > 30_000) recentRealCrashCount = 0;
        lastRealCrashAtMs = ts;
        recentRealCrashCount++;
        onClientEvent('canvas_renderer_gone');
        if (recentRealCrashCount === 3) onClientEvent('canvas_crash_loop');
      }
      const delayMs = recentCrashCount === 1 ? 0 : Math.min(5000, recentCrashCount * 500);
      clearTimer(recoveryTimer);
      recoveryTimer = setTimer(() => {
        recoveryTimer = undefined;
        if (!destroyed) mountView();
      }, delayMs);
      recoveryTimer?.unref?.();
    });
    wc.on('unresponsive', () => { if (view === nextView && !destroyed) cancelDrag(); });
    lastDragId = 0;
    view = nextView;
    unregisterHost = manager.registerHost(wc, {
      snapshot: handleSnapshotIpc, collapse: handleCollapseIpc, resize: handleResizeIpc,
      pin: handlePinIpc, close: handleCloseIpc, state: handleStateIpc,
      getActiveCanvasId: () => (collapsed ? null : activeId),
    }, { role: 'attached' });
    (containerView || parentWindow.contentView)?.addChildView?.(nextView);
    updateLayout();
    void Promise.resolve(wc.loadURL(CANVAS_HOST_URL)).catch(() => {});
    return nextView;
  }

  const onResize = () => updateLayout();
  const onParentFocus = () => {
    syncAttachedEligibility();
    manager.reportAttachedWindow({ visible: true, focused: true });
  };
  const onParentShow = () => {
    syncAttachedEligibility();
    manager.reportAttachedWindow({ visible: true, focused: false });
  };
  const onParentHide = () => {
    manager.reportAttachedWindow({ visible: false, focused: false });
  };
  const onParentMinimize = () => {
    manager.reportAttachedWindow({ visible: false, focused: false });
  };
  const onParentRestore = () => {
    syncAttachedEligibility();
    manager.reportAttachedWindow({ visible: true, focused: false });
  };
  const windowEvents = ['resize', 'move', 'maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen', 'restore'];
  const displayEvents = ['display-metrics-changed', 'display-removed'];
  const handleSnapshotIpc = event => {
    if (!isTrustedCanvasIpc(event, view?.webContents)) throw new Error('Untrusted canvas frame');
    return snapshotPayload();
  };
  const handleCollapseIpc = (event, payload) => {
    if (!isTrustedCanvasIpc(event, view?.webContents)) return;
    if (typeof payload?.collapsed !== 'boolean') return;
    collapsed = payload.collapsed;
    const retired = collapsed && pendingNavigation !== null;
    if (retired) clearPendingNavigation();
    publishSnapshot();
    syncAttachedEligibility({ force: retired });
    if (!retired && collapsed && manager.getNarrationTarget() === null) {
      emitState({ id: null, htmlRevision: null, page: null, navSeq: null, autoNarrate: false });
    }
  };
  const handleResizeIpc = (event, payload) => {
    if (!isTrustedCanvasIpc(event, view?.webContents) || collapsed || visibleCanvases().length === 0) return;
    if (!Number.isFinite(payload?.width)) return;
    if (payload.dragging !== undefined && typeof payload.dragging !== 'boolean') return;
    if (payload.toggleFullScreen !== undefined && typeof payload.toggleFullScreen !== 'boolean') return;
    if (payload.dragId !== undefined && (!Number.isSafeInteger(payload.dragId) || payload.dragId < 1)) return;
    const windowWidth = getContentDimensions().width;
    if (payload.toggleFullScreen) {
      clearDrag(true);
      fullScreen = !fullScreen;
    } else if (payload.dragging === true) {
      if (drag ? drag.id !== payload.dragId : !payload.dragId || payload.dragId <= lastDragId) return;
      if (!drag) {
        drag = { id: payload.dragId, width: displayedWidth() };
        lastDragId = payload.dragId;
      }
      drag.width = normalizePanelWidth(payload.width, windowWidth, { snap: false });
      armDragTimeout();
      updateLayout();
      return;
    } else if (payload.dragging === false) {
      // A drag ID prevents queued events from restarting a cancelled gesture.
      if (payload.dragId !== undefined ? drag?.id !== payload.dragId : drag !== null) return;
      const width = normalizePanelWidth(payload.width, windowWidth);
      const snapToFull = width === windowWidth;
      clearDrag();
      if (!snapToFull) panelWidth = width;
      fullScreen = snapToFull;
    } else return;
    updateLayout();
    onPanelWidthChange(panelWidth, fullScreen);
  };
  const handlePinIpc = (event, payload) => {
    if (!isTrustedCanvasIpc(event, view?.webContents)) return;
    if (!isValidCanvasId(payload?.id) || !manager.isOwner(view?.webContents, payload.id)) return;
    manager.togglePin(payload.id);
  };
  const handleCloseIpc = (event, payload) => {
    if (!isTrustedCanvasIpc(event, view?.webContents)) return;
    if (!isValidCanvasId(payload?.id) || !manager.isOwner(view?.webContents, payload.id)) return;
    manager.dismiss(payload.id);
  };
  const handleStateIpc = (event, payload) => {
    if (!isTrustedCanvasIpc(event, view?.webContents)) return;
    const parsed = validateCanvasStatePayload(payload, id => (manager.isOwner(view?.webContents, id) ? manager.getRecord(id) : null));
    if (!parsed) return;
    if (parsed.id === null) {
      const retired = pendingNavigation !== null;
      clearPendingNavigation();
      manager.reportAttachedState({ eligible: false, activeId: null, fromStateIpc: true, force: retired });
      return;
    }
    if (collapsed) return;
    activeId = parsed.id;
    const retiredByManualState = pendingNavigation !== null && parsed.navSeq === null;
    if (retiredByManualState || (pendingNavigation?.id === parsed.id && pendingNavigation.htmlRevision === parsed.htmlRevision
        && pendingNavigation.page === parsed.page && pendingNavigation.navSeq === parsed.navSeq)) clearPendingNavigation();
    manager.reportAttachedState({
      eligible: true,
      activeId: parsed.id,
      page: parsed.page,
      navSeq: parsed.navSeq,
      autoNarrate: parsed.autoNarrate,
      fromStateIpc: true,
      force: retiredByManualState,
    });
  };

  return Object.freeze({
    async init() {
      if (initialized || destroyed) return;
      initialized = true;
      await manager.init();
      if (destroyed) return;
      containerView = parentWindow.contentView;
      manager.setStateObserver((next, opts) => {
        if (!destroyed) emitState(next, opts);
      });
      manager.reportAttachedWindow({
        visible: typeof parentWindow.isVisible === 'function' ? parentWindow.isVisible() !== false : true,
        focused: false,
      });
      unsubscribeManager = manager.subscribe(change => {
        if (change.type === 'host-removed') return;
        if (change.type === 'render' && change.prev?.instanceId !== change.record.instanceId) clearPendingNavigation();
        if (change.type === 'render' && (!change.prev || change.prev.instanceId !== change.record.instanceId
            || change.record.htmlRevision > change.prev.htmlRevision)) {
          if (manager.isOwner(view?.webContents, change.record.id)) {
            activeId = change.record.id;
            collapsed = false;
          }
        }
        if (change.type === 'transfer-commit' && change.direction === 'reattach') {
          activeId = change.id;
          forceSelectId = change.id;
          if (change.revealMain) {
            collapsed = false;
            if (parentWindow && !parentWindow.isDestroyed?.()) {
              if (parentWindow.isMinimized?.()) parentWindow.restore?.();
              parentWindow.show?.();
              parentWindow.focus?.();
            }
          }
        }
        if (change.type === 'set-data') {
          const record = change.record;
          if (!manager.isOwner(view?.webContents, record.id)) return;
          sendToHost({ type: 'set-data', id: record.id, instanceId: record.instanceId,
            revision: record.revision, data: record.data, dataRevision: record.dataRevision });
          return;
        }
        if (change.type === 'action-status') {
          if (manager.isOwner(view?.webContents, change.status.canvasId)) {
            sendToHost({ type: 'action-status', ...change.status });
          }
          return;
        }
        publishSnapshot();
        if (change.type === 'snapshot') {
          syncedStateKey = null;
          clearStateRetry();
          stateRetryCount = 0;
          if (isCurrentStateStillValid()) emitState(currentState, { force: true });
          else if (currentState) { currentState = null; clearStateIfEmpty(); }
        } else if (change.type !== 'host' && change.type !== 'transfer-start' && change.type !== 'transfer-rollback') {
          clearStateIfEmpty();
        }
      });
      parentWindow.on('blur', cancelDrag);
      parentWindow.on('focus', onParentFocus);
      parentWindow.on('show', onParentShow);
      parentWindow.on('hide', onParentHide);
      parentWindow.on('minimize', onParentMinimize);
      parentWindow.on('restore', onParentRestore);
      voiceView.webContents.on('did-finish-load', onVoiceLoad);
      for (const name of windowEvents) parentWindow.on(name, onResize);
      for (const name of displayEvents) screen.on(name, onResize);
      mountView();
    },
    applySnapshot: manager.applySnapshot,
    applyRender: manager.applyRender,
    applyNavigate(payload) {
      if (destroyed || !payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return { ok: false, error: 'invalid_navigation' };
      }
      if (Object.keys(payload).some(key => !['id', 'htmlRevision', 'page', 'navSeq'].includes(key))) {
        return { ok: false, error: 'invalid_navigation' };
      }
      if (!isValidCanvasId(payload.id) || !Number.isSafeInteger(payload.htmlRevision)) {
        return { ok: false, error: 'invalid_navigation' };
      }
      const record = manager.getRecord(payload.id);
      const presentation = manager.getPresentation(payload.id);
      if (!record || !presentation) return { ok: false, error: 'canvas_not_open' };
      if (!record.hasManifest || record.htmlRevision !== payload.htmlRevision
          || !Number.isSafeInteger(payload.page) || payload.page < 1 || payload.page > record.pageCount
          || !Number.isSafeInteger(payload.navSeq) || payload.navSeq <= lastNavigationSeq) {
        return { ok: false, error: 'invalid_navigation' };
      }
      if (presentation.placement === 'detached') {
        const routed = manager.routeDetachedNavigate({
          id: record.id,
          htmlRevision: record.htmlRevision,
          page: payload.page,
          navSeq: payload.navSeq,
        });
        if (!routed) return { ok: false, error: 'canvas_not_open' };
        lastNavigationSeq = payload.navSeq;
        return { ok: true, placement: 'detached' };
      }
      if (!canvases.has(record.id)) return { ok: false, error: 'canvas_not_open' };
      lastNavigationSeq = payload.navSeq;
      clearPendingNavigation();
      pendingNavigation = { id: record.id, htmlRevision: record.htmlRevision, page: payload.page, navSeq: payload.navSeq };
      navigationDeadlineMs = now() + CANVAS_NAVIGATION_TIMEOUT_MS;
      navigationTimer = setTimer(clearPendingNavigation, CANVAS_NAVIGATION_TIMEOUT_MS);
      navigationTimer?.unref?.();
      activeId = record.id;
      collapsed = false;
      publishSnapshot();
      sendToHost({ type: 'navigate', id: record.id, htmlRevision: record.htmlRevision, page: payload.page, navSeq: payload.navSeq });
      return { ok: true, placement: 'attached' };
    },
    applySetData: manager.applySetData,
    applyClose: manager.applyClose,
    applyMissing: manager.applyMissing,
    async reloadAssets() {
      if (destroyed) return;
      await manager.reloadAssets();
      if (destroyed) return;
      const wc = view?.webContents;
      if (wc && !wc.isDestroyed?.()) { cancelDrag(); wc.reloadIgnoringCache?.(); }
    },
    checkSubframeHealth,
    clearStateForShutdown() {
      if (destroyed) return;
      if (currentState && currentState.id !== null) {
        emitState({ id: null, htmlRevision: null, page: null, navSeq: null, autoNarrate: false }, { allowRetry: false });
      }
    },
    revealCanvas(id) {
      if (destroyed || !canvases.has(id)) return false;
      activeId = id;
      forceSelectId = id;
      collapsed = false;
      if (parentWindow && !parentWindow.isDestroyed?.()) {
        if (parentWindow.isMinimized?.()) parentWindow.restore?.();
        parentWindow.show?.();
        parentWindow.focus?.();
      }
      publishSnapshot();
      syncAttachedEligibility();
      manager.reportAttachedWindow({ visible: true, focused: true });
      return true;
    },
    getView() { return view; },
    getVoiceView() { return voiceView; },
    getSnapshot() { return snapshotPayload(); },
    getOpenCanvases() { return manager.getOpenCanvases(); },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      updateLayout({ closing: true });
      clearTimer(recoveryTimer);
      recoveryTimer = undefined;
      clearStateRetry();
      clearPendingNavigation();
      stateSyncGeneration += 1;
      stopSubframeMonitor();
      if (initialized) {
        manager.setStateObserver(null);
        parentWindow.removeListener('blur', cancelDrag);
        parentWindow.removeListener('focus', onParentFocus);
        parentWindow.removeListener('show', onParentShow);
        parentWindow.removeListener('hide', onParentHide);
        parentWindow.removeListener('minimize', onParentMinimize);
        parentWindow.removeListener('restore', onParentRestore);
        voiceView.webContents.removeListener('did-finish-load', onVoiceLoad);
        for (const name of windowEvents) parentWindow.removeListener(name, onResize);
        for (const name of displayEvents) screen.removeListener(name, onResize);
      }
      unsubscribeManager();
      detachView();
      if (!sharedManager) manager.destroy();
      if (voiceView && parentWindow && !parentWindow.isDestroyed?.()) {
        const { width, height } = getContentDimensions();
        voiceView.setBounds?.({ x: 0, y: 0, width, height });
      }
    },
  });
}
