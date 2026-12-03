import { readFile } from 'node:fs/promises';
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

export const COLLAPSED_WIDTH = 32;
export const MIN_PANEL_WIDTH = 280;
export const MAX_PANEL_WIDTH = 560;
export const MIN_VOICE_WIDTH = 360;

export function computePanelLayout({ width, height, openCount, collapsed }) {
  const safeWidth = Number.isFinite(width) && width > 0 ? Math.floor(width) : 0;
  const safeHeight = Number.isFinite(height) && height > 0 ? Math.floor(height) : 0;
  if (!openCount || openCount <= 0 || safeWidth === 0 || safeHeight === 0) {
    return {
      canvasVisible: false,
      voiceBounds: { x: 0, y: 0, width: safeWidth, height: safeHeight },
      canvasBounds: { x: safeWidth, y: 0, width: 0, height: safeHeight },
    };
  }
  let panelWidth;
  if (collapsed) {
    panelWidth = Math.min(COLLAPSED_WIDTH, safeWidth);
  } else {
    const ideal = Math.min(MAX_PANEL_WIDTH, Math.max(MIN_PANEL_WIDTH, Math.round(safeWidth * 0.42)));
    const maxAllowed = Math.max(0, safeWidth - MIN_VOICE_WIDTH);
    panelWidth = maxAllowed > 0 ? Math.min(ideal, maxAllowed) : Math.min(ideal, safeWidth);
  }
  const voiceWidth = Math.max(0, safeWidth - panelWidth);
  return {
    canvasVisible: panelWidth > 0,
    voiceBounds: { x: 0, y: 0, width: voiceWidth, height: safeHeight },
    canvasBounds: { x: voiceWidth, y: 0, width: panelWidth, height: safeHeight },
  };
}

export function computeCanvasBounds({ width, height, openCount, collapsed }) {
  const { canvasVisible, canvasBounds } = computePanelLayout({ width, height, openCount, collapsed });
  return { visible: canvasVisible, bounds: canvasBounds };
}

export function createSseParser(onEvent) {
  let buffer = '';
  let eventName = 'message';
  let dataLines = [];

  const flushEvent = () => {
    if (dataLines.length > 0) {
      onEvent({ event: eventName || 'message', data: dataLines.join('\n') });
    }
    eventName = 'message';
    dataLines = [];
  };

  const processLine = line => {
    if (line === '') {
      flushEvent();
      return;
    }
    if (line.startsWith(':')) return;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') eventName = value || 'message';
    else if (field === 'data') dataLines.push(value);
  };

  return {
    push(chunk) {
      buffer += chunk;
      let start = 0;
      for (let i = 0; i < buffer.length; i++) {
        const ch = buffer[i];
        if (ch === '\n' || ch === '\r') {
          processLine(buffer.slice(start, i));
          if (ch === '\r' && buffer[i + 1] === '\n') i++;
          start = i + 1;
        }
      }
      buffer = buffer.slice(start);
    },
    end() {
      if (buffer.length > 0) {
        processLine(buffer);
        buffer = '';
      }
      flushEvent();
    },
  };
}

function normalizeCanvasRecord(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (!isValidCanvasId(raw.id) || typeof raw.html !== 'string') return null;
  const title = typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim().slice(0, 160) : raw.id;
  const htmlRevision = Number.isInteger(raw.htmlRevision) && raw.htmlRevision >= 1 ? raw.htmlRevision : 1;
  const dataRevision = Number.isInteger(raw.dataRevision) && raw.dataRevision >= 0 ? raw.dataRevision : 0;
  return {
    id: raw.id,
    title,
    html: raw.html,
    data: raw.data === undefined ? null : raw.data,
    pinned: raw.pinned === true,
    htmlRevision,
    dataRevision,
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
  onRender = () => {},
  onSetData = () => {},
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
      onSnapshot(payload.canvases);
    } else if (event === 'render' && payload.canvas) {
      onRender(payload.canvas, payload.evicted || null);
    } else if (event === 'set-data' && isValidCanvasId(payload.id)) {
      onSetData(payload);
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
  });
}

export function createCanvasViewController({
  parentWindow,
  canvasSession,
  WebContentsViewClass,
  ViewClass = null,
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
  const dismissedRevisions = new Map();
  const localPins = new Map();
  const subframeRecoveries = new Map();
  let hostAssets = new Map();
  let containerView = null;
  let voiceView = null;
  let view = null;
  let collapsed = false;
  let activeId = null;
  let destroyed = false;
  let initialized = false;
  let recoveryTimer;
  let subframeTimer;
  let recentCrashCount = 0;
  let lastCrashAtMs = 0;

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
        updatedAtMs: record.updatedAtMs,
      });
    }
    items.sort((a, b) => Number(b.pinned) - Number(a.pinned));
    return items;
  }

  function snapshotPayload() {
    const list = visibleCanvases();
    if (!list.some(item => item.id === activeId)) {
      activeId = list.length > 0 ? list[0].id : null;
    }
    return { type: 'snapshot', canvases: list, activeId, collapsed };
  }

  function getContentDimensions() {
    const contentBounds = parentWindow?.getContentBounds?.() || parentWindow?.getBounds?.() || { width: 0, height: 0 };
    return { width: contentBounds.width, height: contentBounds.height };
  }

  function updateLayout() {
    if (destroyed || !parentWindow || parentWindow.isDestroyed?.()) return;
    const { width, height } = getContentDimensions();
    const openCount = view ? visibleCanvases().length : 0;
    const { canvasVisible, voiceBounds, canvasBounds } = computePanelLayout({
      width,
      height,
      openCount,
      collapsed,
    });
    if (voiceView) voiceView.setBounds?.(voiceBounds);
    if (view) {
      view.setBounds?.(canvasBounds);
      view.setVisible?.(canvasVisible);
    }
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
  }

  function detachView() {
    stopSubframeMonitor();
    if (!view) return;
    const oldView = view;
    view = null;
    try {
      if (parentWindow && !parentWindow.isDestroyed?.()) {
        (containerView || parentWindow.contentView)?.removeChildView?.(oldView);
      }
    } catch {}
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
    installCanvasViewGuards(wc, { hasCanvasId: id => canvases.has(id) });
    wc.on('did-finish-load', () => {
      if (view !== nextView || destroyed) return;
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
    view = nextView;
    (containerView || parentWindow.contentView)?.addChildView?.(nextView);
    updateLayout();
    void Promise.resolve(wc.loadURL(CANVAS_HOST_URL)).catch(() => {});
    return nextView;
  }

  const onResize = () => updateLayout();
  const handleSnapshotIpc = event => {
    if (!isTrustedCanvasIpc(event, view?.webContents)) throw new Error('Untrusted canvas frame');
    return snapshotPayload();
  };
  const handleCollapseIpc = (event, payload) => {
    if (!isTrustedCanvasIpc(event, view?.webContents)) return;
    if (typeof payload?.collapsed !== 'boolean') return;
    collapsed = payload.collapsed;
    publishSnapshot();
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
    dismissedRevisions.set(record.id, record.htmlRevision);
    if (activeId === record.id) activeId = null;
    publishSnapshot();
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
      if (ViewClass && typeof parentWindow.setContentView === 'function' && parentWindow.contentView) {
        voiceView = parentWindow.contentView;
        containerView = new ViewClass();
        parentWindow.setContentView(containerView);
        containerView.addChildView?.(voiceView);
      } else {
        containerView = parentWindow.contentView || null;
      }
      ipcMain.handle('canvas:snapshot', handleSnapshotIpc);
      ipcMain.on('canvas:collapse', handleCollapseIpc);
      ipcMain.on('canvas:pin', handlePinIpc);
      ipcMain.on('canvas:close', handleCloseIpc);
      parentWindow.on('resize', onResize);
      mountView();
    },
    applySnapshot(list) {
      if (destroyed || !Array.isArray(list)) return;
      const seen = new Set();
      canvases.clear();
      for (const raw of list) {
        const record = normalizeCanvasRecord(raw);
        if (!record) continue;
        canvases.set(record.id, record);
        seen.add(record.id);
        const dismissedRev = dismissedRevisions.get(record.id);
        if (dismissedRev !== undefined && record.htmlRevision > dismissedRev) {
          dismissedRevisions.delete(record.id);
        }
      }
      for (const id of [...dismissedRevisions.keys()]) {
        if (!seen.has(id)) dismissedRevisions.delete(id);
      }
      for (const id of [...localPins.keys()]) {
        if (!seen.has(id)) localPins.delete(id);
      }
      publishSnapshot();
    },
    applyRender(raw, evictedId = null) {
      if (destroyed) return;
      if (evictedId && isValidCanvasId(evictedId)) {
        canvases.delete(evictedId);
        dismissedRevisions.delete(evictedId);
        localPins.delete(evictedId);
      }
      const record = normalizeCanvasRecord(raw);
      if (!record) return;
      const prev = canvases.get(record.id);
      canvases.set(record.id, record);
      const dismissedRev = dismissedRevisions.get(record.id);
      if (dismissedRev !== undefined && record.htmlRevision > dismissedRev) {
        dismissedRevisions.delete(record.id);
      }
      if (!prev || record.htmlRevision > prev.htmlRevision) {
        activeId = record.id;
        collapsed = false;
      }
      publishSnapshot();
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
      canvases.delete(id);
      dismissedRevisions.delete(id);
      localPins.delete(id);
      if (activeId === id) activeId = null;
      publishSnapshot();
    },
    applyMissing() {
      if (destroyed) return;
      if (canvases.size === 0) {
        updateLayout();
        return;
      }
      canvases.clear();
      dismissedRevisions.clear();
      localPins.clear();
      activeId = null;
      publishSnapshot();
    },
    async reloadAssets() {
      if (destroyed) return;
      hostAssets = await loadHostAssets();
      const wc = view?.webContents;
      if (wc && !wc.isDestroyed?.()) wc.reloadIgnoringCache?.();
    },
    checkSubframeHealth,
    getView() { return view; },
    getVoiceView() { return voiceView; },
    getSnapshot() { return snapshotPayload(); },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      clearTimer(recoveryTimer);
      recoveryTimer = undefined;
      stopSubframeMonitor();
      if (initialized) {
        ipcMain.removeHandler?.('canvas:snapshot');
        ipcMain.removeListener?.('canvas:collapse', handleCollapseIpc);
        ipcMain.removeListener?.('canvas:pin', handlePinIpc);
        ipcMain.removeListener?.('canvas:close', handleCloseIpc);
        parentWindow.removeListener?.('resize', onResize);
      }
      detachView();
      if (voiceView && parentWindow && !parentWindow.isDestroyed?.()) {
        const { width, height } = getContentDimensions();
        voiceView.setBounds?.({ x: 0, y: 0, width, height });
      }
    },
  });
}
