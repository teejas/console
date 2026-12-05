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
  parseCanvasFrameUrl,
  wrapCanvasFrameHtml,
} from './canvas-security.mjs';

export const CANVAS_DRAG_TIMEOUT_MS = 10_000;
export const CANVAS_NAVIGATION_TIMEOUT_MS = 2500;
const SCRIM_CSS = 'html::after { content: ""; position: fixed; inset: 0; z-index: 2147483647; background: rgba(0, 0, 0, 0.12); pointer-events: none; }';

export { COLLAPSED_WIDTH, MIN_PANEL_WIDTH, MAX_PANEL_WIDTH, computePanelLayout } from './canvas-layout.mjs';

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
  const title = typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim().slice(0, 160) : raw.id;
  const htmlRevision = Number.isInteger(raw.htmlRevision) && raw.htmlRevision >= 1 ? raw.htmlRevision : 1;
  const dataRevision = Number.isInteger(raw.dataRevision) && raw.dataRevision >= 0 ? raw.dataRevision : 0;
  const hasManifest = raw.hasManifest === true
    && Number.isInteger(raw.pageCount) && raw.pageCount >= 1 && raw.pageCount <= 200;
  return {
    id: raw.id,
    title,
    html: raw.html,
    data: raw.data === undefined ? null : raw.data,
    pinned: raw.pinned === true,
    htmlRevision,
    dataRevision,
    hasManifest,
    pageCount: hasManifest ? raw.pageCount : 0,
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
      const html = getCanvasHtml(frame.id);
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
  onSnapshot = () => {},
  getOpenCanvases = null,
  onRender = () => {},
  onSetData = () => {},
  onNavigate = (_navigation) => {},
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
  let viewId = null;
  let queuedOpenKey = null;
  let openReports = Promise.resolve(true);

  function reportOpenCanvases(canvases) {
    const lease = viewId;
    if (stopped || !lease || !controller) return Promise.resolve(false);
    const body = JSON.stringify({ viewId: lease, canvases });
    if (body === queuedOpenKey) return openReports;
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

  function handleSseEvent({ event, data }) {
    let payload;
    try { payload = JSON.parse(data); } catch { return; }
    if (!payload || typeof payload !== 'object') return;
    if (event === 'snapshot' && Array.isArray(payload.canvases)) {
      viewId = typeof payload.viewId === 'string' && /^[a-f0-9]{32}$/.test(payload.viewId) ? payload.viewId : null;
      queuedOpenKey = null;
      onSnapshot(payload.canvases);
      if (typeof getOpenCanvases === 'function') void reportOpenCanvases(getOpenCanvases());
      if (Array.isArray(payload.navigations)) {
        for (const navigation of payload.navigations) onNavigate(navigation);
      }
    } else if (event === 'render' && payload.canvas) {
      onRender(payload.canvas, payload.evicted || null);
    } else if (event === 'set-data' && isValidCanvasId(payload.id)) {
      onSetData(payload);
    } else if (event === 'navigate') {
      onNavigate(payload);
    } else if (event === 'close' && isValidCanvasId(payload.id)) {
      onClose(payload.id);
    }
  }

  async function readSseBody(body) {
    const decoder = new TextDecoder();
    const parser = createSseParser(handleSseEvent);
    if (typeof body.getReader === 'function') {
      const reader = body.getReader();
      try {
        while (!stopped) {
          const { done, value } = await reader.read();
          if (done) break;
          parser.push(typeof value === 'string' ? value : decoder.decode(value, { stream: true }));
        }
      } finally {
        try { reader.releaseLock(); } catch {}
      }
    } else if (Symbol.asyncIterator in body) {
      for await (const chunk of body) {
        if (stopped) break;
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
    try {
      const listRes = await fetchImpl(`${origin}/api/canvas`, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        redirect: 'error',
        cache: 'no-store',
        signal,
      });
      if (listRes.status === 404) {
        await listRes.body?.cancel?.().catch(() => {});
        retryDelayMs = retryBaseMs;
        onMissing();
        scheduleRetry(missingRetryMs);
        return;
      }
      if (!listRes.ok) {
        await listRes.body?.cancel?.().catch(() => {});
        throw new Error(`Canvas list returned ${listRes.status}`);
      }
      const listPayload = await listRes.json();
      if (Array.isArray(listPayload?.canvases)) {
        onSnapshot(listPayload.canvases);
      }

      const eventsRes = await fetchImpl(`${origin}/api/canvas/events`, {
        method: 'GET',
        headers: { Accept: 'text/event-stream' },
        redirect: 'error',
        cache: 'no-store',
        signal,
      });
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
      await readSseBody(eventsRes.body);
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
  });
}

export function createCanvasViewController({
  parentWindow,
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
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  setIntervalImpl = setInterval,
  clearIntervalImpl = clearInterval,
}) {
  const canvases = new Map();
  const openedIds = new Set();
  const dismissedRevisions = new Map();
  const localPins = new Map();
  const subframeRecoveries = new Map();
  let hostAssets = new Map();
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
  let destroyed = false;
  let initialized = false;
  let recoveryTimer;
  let subframeTimer;
  let recentCrashCount = 0;
  let lastCrashAtMs = 0;
  let currentState = null;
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
    if (currentState.id === null) return collapsed || visibleCanvases().length === 0;
    if (collapsed) return false;
    const record = canvases.get(currentState.id);
    if (!record || record.htmlRevision !== currentState.htmlRevision) return false;
    const dismissedRev = dismissedRevisions.get(record.id);
    if (dismissedRev !== undefined && dismissedRev >= record.htmlRevision) return false;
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

  function emitState(next, { force = false, isRetry = false } = {}) {
    currentState = next;
    const key = JSON.stringify(next);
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
        scheduleStateRetry(generation);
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

  function clearStateIfEmpty() {
    if (collapsed || visibleCanvases().length === 0) {
      emitState({ id: null, htmlRevision: null, page: null, navSeq: null, autoNarrate: false });
    }
  }

  function visibleCanvases() {
    const items = [];
    for (const record of canvases.values()) {
      const dismissedRev = dismissedRevisions.get(record.id);
      if (dismissedRev !== undefined && dismissedRev >= record.htmlRevision) continue;
      const pinned = localPins.has(record.id) ? localPins.get(record.id) : record.pinned;
      items.push({
        id: record.id,
        title: record.title,
        pinned,
        htmlRevision: record.htmlRevision,
        dataRevision: record.dataRevision,
        data: record.data,
        hasManifest: record.hasManifest,
        pageCount: record.pageCount,
        updatedAtMs: record.updatedAtMs,
      });
    }
    items.sort((a, b) => Number(b.pinned) - Number(a.pinned));
    return items;
  }

  function snapshotPayload() {
    const list = visibleCanvases();
    if (pendingNavigation && now() >= navigationDeadlineMs) clearPendingNavigation();
    if (!list.some(item => item.id === activeId)) {
      activeId = list.length > 0 ? list[0].id : null;
    }
    if (pendingNavigation && !list.some(item => item.id === pendingNavigation.id
        && item.htmlRevision === pendingNavigation.htmlRevision)) clearPendingNavigation();
    return { type: 'snapshot', canvases: list, activeId, collapsed, ...layoutPayload(),
      ...(pendingNavigation ? { navigation: { type: 'navigate', ...pendingNavigation } } : {}) };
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
    if (!openCount || collapsed) clearDrag(true);
    // Resizing changes display bounds only, never the preference or mode.
    windowLayout.update({ openCount, collapsed, panelWidth: displayedWidth() });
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
    const key = `${record.id}:${record.htmlRevision}`;
    const count = subframeRecoveries.get(key) || 0;
    if (count >= 3) return false;
    subframeRecoveries.set(key, count + 1);
    onLog(`canvas iframe recovery id=${id} reason=${reason}`);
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
    sendToHost(snapshotPayload());
    onOpenChange(visibleCanvases().map(({ id, htmlRevision }) => ({ id, htmlRevision })));
  }

  function detachView() {
    stopSubframeMonitor();
    clearDrag();
    setScrim(false);
    if (!view) return;
    const oldView = view;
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
        session: canvasSession,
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
    installCanvasViewGuards(wc, { hasCanvasId: id => canvases.has(id) });
    wc.on('did-finish-load', () => {
      if (view !== nextView || destroyed) return;
      clearDrag(true);
      lastDragId = 0;
      publishSnapshot();
    });
    wc.on('did-fail-load', (_event, code, _description, validatedURL, isMainFrame) => {
      if (view !== nextView || destroyed || isMainFrame || code === -3) return;
      const parsed = parseCanvasFrameUrl(validatedURL);
      if (parsed) requestSubframeRecovery(parsed.id, `did_fail_load_${code}`);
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
    (containerView || parentWindow.contentView)?.addChildView?.(nextView);
    updateLayout();
    void Promise.resolve(wc.loadURL(CANVAS_HOST_URL)).catch(() => {});
    return nextView;
  }

  const onResize = () => updateLayout();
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
    if (retired) emitState({ id: null, htmlRevision: null, page: null, navSeq: null, autoNarrate: false }, { force: true });
    else clearStateIfEmpty();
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
    if (!isValidCanvasId(payload?.id) || !canvases.has(payload.id)) return;
    const current = localPins.has(payload.id) ? localPins.get(payload.id) : canvases.get(payload.id).pinned;
    localPins.set(payload.id, !current);
    publishSnapshot();
  };
  const handleCloseIpc = (event, payload) => {
    if (!isTrustedCanvasIpc(event, view?.webContents)) return;
    if (!isValidCanvasId(payload?.id) || !canvases.has(payload.id)) return;
    const record = canvases.get(payload.id);
    openedIds.delete(record.id);
    canvases.delete(record.id);
    dismissedRevisions.set(record.id, record.htmlRevision);
    if (activeId === record.id) activeId = null;
    publishSnapshot();
    clearStateIfEmpty();
  };
  const handleStateIpc = (event, payload) => {
    if (!isTrustedCanvasIpc(event, view?.webContents)) return;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
    for (const key of Object.keys(payload)) {
      if (key !== 'id' && key !== 'htmlRevision' && key !== 'page' && key !== 'navSeq' && key !== 'autoNarrate') return;
    }
    const autoNarrate = payload.autoNarrate === undefined ? false : payload.autoNarrate;
    if (typeof autoNarrate !== 'boolean') return;
    if (payload.id === null) {
      if ((payload.htmlRevision !== undefined && payload.htmlRevision !== null)
          || (payload.page !== undefined && payload.page !== null)
          || (payload.navSeq !== undefined && payload.navSeq !== null)) return;
      const retired = pendingNavigation !== null;
      clearPendingNavigation();
      emitState({ id: null, htmlRevision: null, page: null, navSeq: null, autoNarrate: false }, { force: retired });
      return;
    }
    if (collapsed) return;
    if (!isValidCanvasId(payload.id)) return;
    const record = canvases.get(payload.id);
    if (!record) return;
    const dismissedRev = dismissedRevisions.get(record.id);
    if (dismissedRev !== undefined && dismissedRev >= record.htmlRevision) return;
    if (!Number.isSafeInteger(payload.htmlRevision) || payload.htmlRevision !== record.htmlRevision) return;
    const page = payload.page === undefined ? null : payload.page;
    if (page !== null) {
      if (!Number.isSafeInteger(page) || page < 1 || !record.hasManifest || page > record.pageCount) return;
    }
    const navSeq = payload.navSeq === undefined ? null : payload.navSeq;
    if (navSeq !== null && (!Number.isSafeInteger(navSeq) || navSeq < 0)) return;
    activeId = record.id;
    const retiredByManualState = pendingNavigation !== null && navSeq === null;
    if (retiredByManualState || (pendingNavigation?.id === record.id && pendingNavigation.htmlRevision === record.htmlRevision
        && pendingNavigation.page === page && pendingNavigation.navSeq === navSeq)) clearPendingNavigation();
    emitState({ id: record.id, htmlRevision: record.htmlRevision, page, navSeq, autoNarrate }, { force: retiredByManualState });
  };

  return Object.freeze({
    async init() {
      if (initialized || destroyed) return;
      initialized = true;
      hostAssets = await loadHostAssets();
      await installCanvasSessionGuards(canvasSession);
      canvasSession.protocol.handle('app', createCanvasProtocolHandler({
        getHostAssets: () => hostAssets,
        getCanvasHtml: id => canvases.get(id)?.html ?? null,
      }));
      containerView = parentWindow.contentView;
      ipcMain.handle('canvas:snapshot', handleSnapshotIpc);
      ipcMain.on('canvas:collapse', handleCollapseIpc);
      ipcMain.on('canvas:resize', handleResizeIpc);
      ipcMain.on('canvas:pin', handlePinIpc);
      ipcMain.on('canvas:close', handleCloseIpc);
      ipcMain.on('canvas:state', handleStateIpc);
      parentWindow.on('blur', cancelDrag);
      voiceView.webContents.on('did-finish-load', onVoiceLoad);
      for (const name of windowEvents) parentWindow.on(name, onResize);
      for (const name of displayEvents) screen.on(name, onResize);
      mountView();
    },
    applySnapshot(list) {
      if (destroyed || !Array.isArray(list)) return;
      const seen = new Set();
      canvases.clear();
      for (const raw of list) {
        const record = normalizeCanvasRecord(raw);
        if (!record || !openedIds.has(record.id)) continue;
        canvases.set(record.id, record);
        seen.add(record.id);
        const dismissedRev = dismissedRevisions.get(record.id);
        if (dismissedRev !== undefined && record.htmlRevision > dismissedRev) {
          dismissedRevisions.delete(record.id);
        }
      }
      for (const id of [...openedIds]) {
        if (!seen.has(id)) openedIds.delete(id);
      }
      for (const id of [...dismissedRevisions.keys()]) {
        if (!seen.has(id)) dismissedRevisions.delete(id);
      }
      for (const id of [...localPins.keys()]) {
        if (!seen.has(id)) localPins.delete(id);
      }
      publishSnapshot();
      syncedStateKey = null;
      clearStateRetry();
      stateRetryCount = 0;
      if (isCurrentStateStillValid()) {
        emitState(currentState, { force: true });
      } else if (currentState) {
        currentState = null;
        clearStateIfEmpty();
      }
    },
    applyRender(raw, evictedId = null) {
      if (destroyed) return;
      if (evictedId && isValidCanvasId(evictedId)) {
        openedIds.delete(evictedId);
        canvases.delete(evictedId);
        dismissedRevisions.delete(evictedId);
        localPins.delete(evictedId);
      }
      const record = normalizeCanvasRecord(raw);
      if (!record) return;
      const prev = canvases.get(record.id);
      openedIds.add(record.id);
      canvases.set(record.id, record);
      dismissedRevisions.delete(record.id);
      if (!prev || record.htmlRevision > prev.htmlRevision) {
        activeId = record.id;
        collapsed = false;
      }
      publishSnapshot();
    },
    applyNavigate(payload) {
      if (destroyed || !payload || typeof payload !== 'object' || Array.isArray(payload)) return;
      if (Object.keys(payload).some(key => !['id', 'htmlRevision', 'page', 'navSeq'].includes(key))) return;
      if (!isValidCanvasId(payload.id) || !Number.isSafeInteger(payload.htmlRevision)) return;
      const record = canvases.get(payload.id);
      if (!record?.hasManifest || record.htmlRevision !== payload.htmlRevision
          || !Number.isSafeInteger(payload.page) || payload.page < 1 || payload.page > record.pageCount
          || !Number.isSafeInteger(payload.navSeq) || payload.navSeq <= lastNavigationSeq) return;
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
    },
    applySetData(payload) {
      if (destroyed || !isValidCanvasId(payload?.id)) return;
      const record = canvases.get(payload.id);
      if (!record) return;
      record.data = payload.data === undefined ? null : payload.data;
      record.dataRevision = Number.isInteger(payload.dataRevision) && payload.dataRevision >= 0
        ? payload.dataRevision : record.dataRevision + 1;
      if (Number.isFinite(payload.updatedAtMs)) record.updatedAtMs = payload.updatedAtMs;
      if (Number.isFinite(payload.expiresAtMs)) record.expiresAtMs = payload.expiresAtMs;
      const dismissedRev = dismissedRevisions.get(record.id);
      if (dismissedRev !== undefined && dismissedRev >= record.htmlRevision) return;
      sendToHost({
        type: 'set-data',
        id: record.id,
        data: record.data,
        dataRevision: record.dataRevision,
      });
    },
    applyClose(id) {
      if (destroyed || !isValidCanvasId(id)) return;
      openedIds.delete(id);
      canvases.delete(id);
      dismissedRevisions.delete(id);
      localPins.delete(id);
      if (activeId === id) activeId = null;
      publishSnapshot();
      clearStateIfEmpty();
    },
    applyMissing() {
      if (destroyed) return;
      openedIds.clear();
      if (canvases.size === 0) {
        updateLayout();
        return;
      }
      canvases.clear();
      dismissedRevisions.clear();
      localPins.clear();
      activeId = null;
      publishSnapshot();
      clearStateIfEmpty();
    },
    async reloadAssets() {
      if (destroyed) return;
      hostAssets = await loadHostAssets();
      const wc = view?.webContents;
      if (wc && !wc.isDestroyed?.()) { cancelDrag(); wc.reloadIgnoringCache?.(); }
    },
    checkSubframeHealth,
    getView() { return view; },
    getVoiceView() { return voiceView; },
    getSnapshot() { return snapshotPayload(); },
    getOpenCanvases() { return visibleCanvases().map(({ id, htmlRevision }) => ({ id, htmlRevision })); },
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
        ipcMain.removeHandler?.('canvas:snapshot');
        ipcMain.removeListener?.('canvas:collapse', handleCollapseIpc);
        ipcMain.removeListener?.('canvas:resize', handleResizeIpc);
        ipcMain.removeListener?.('canvas:pin', handlePinIpc);
        ipcMain.removeListener?.('canvas:close', handleCloseIpc);
        ipcMain.removeListener?.('canvas:state', handleStateIpc);
        parentWindow.removeListener('blur', cancelDrag);
        voiceView.webContents.removeListener('did-finish-load', onVoiceLoad);
        for (const name of windowEvents) parentWindow.removeListener(name, onResize);
        for (const name of displayEvents) screen.removeListener(name, onResize);
      }
      detachView();
      if (voiceView && parentWindow && !parentWindow.isDestroyed?.()) {
        const { width, height } = getContentDimensions();
        voiceView.setBounds?.({ x: 0, y: 0, width, height });
      }
    },
  });
}
