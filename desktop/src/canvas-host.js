'use strict';

(() => {
  const api = window.consoleCanvasHost;
  if (!api) return;

  const PING_INTERVAL_MS = 2000;
  const MAX_MISSED_PONGS = 2;
  const MAX_AUTO_RECOVERIES = 3;
  const PAGE_DEBOUNCE_MS = 150;
  const PAGE_RATE_LIMIT_MAX = 5;
  const PAGE_RATE_LIMIT_WINDOW_MS = 1000;
  const MAX_PAGES = 200;
  const NAVIGATION_TIMEOUT_MS = 2500;

  const panelEl = document.getElementById('panel');
  const railEl = document.getElementById('collapsedRail');
  const railCountEl = document.getElementById('railCount');
  const reloadBtn = document.getElementById('reloadButton');
  const collapseBtn = document.getElementById('collapseButton');
  const expandBtn = document.getElementById('expandButton');
  const tabBarEl = document.getElementById('tabBar');
  const stageEl = document.getElementById('stage');
  const resizeHandle = document.getElementById('resizeHandle');
  let captureEl = null;
  const fullScreenBtn = document.getElementById('fullScreenButton');
  const fullScreenIcon = document.getElementById('fullScreenIcon');

  let canvases = [];
  let selectedId = null;
  let collapsed = false;
  let panelWidth = window.innerWidth;
  let fullScreen = false;
  let drag = null;
  let nextDragId = 0;
  let mountedFrame = null;
  let pingTimer = null;
  let pingSeq = 0;
  let pendingPingSeq = null;
  let missedPongs = 0;
  const recoveryCounts = new Map();
  const pageByKey = new Map();
  let pageDebounceTimer = null;
  let pendingPageReport = null;
  let pageReportTimestamps = [];
  let lastReportedStateKey = null;
  let pendingNavigation = null;
  let lastNavigationSeq = 0;
  let navigationTimer = null;
  let navigationDeadlineMs = 0;

  function clearPendingNavigation() {
    if (navigationTimer !== null) clearTimeout(navigationTimer);
    navigationTimer = null;
    navigationDeadlineMs = 0;
    if (pendingNavigation) lastReportedStateKey = null; // Retirement must cross dedupe even when manual state is unchanged.
    pendingNavigation = null;
  }

  function expirePendingNavigation() {
    if (!pendingNavigation || Date.now() < navigationDeadlineMs) return false;
    clearPendingNavigation();
    return true;
  }

  function clearPendingPageReport() {
    if (pageDebounceTimer !== null) {
      clearTimeout(pageDebounceTimer);
      pageDebounceTimer = null;
    }
    pendingPageReport = null;
  }

  function sendStateReport(state) {
    if (typeof api.reportState !== 'function') return;
    const key = JSON.stringify(state);
    if (key === lastReportedStateKey) return;
    lastReportedStateKey = key;
    api.reportState(state);
  }

  function reportActiveState() {
    expirePendingNavigation();
    const active = findCanvas(selectedId);
    if (collapsed || !active) {
      clearPendingPageReport();
      sendStateReport({ id: null, htmlRevision: null, page: null, navSeq: null, autoNarrate: false });
      return;
    }
    if (pendingNavigation && pendingNavigation.id === active.id && pendingNavigation.htmlRevision === active.htmlRevision) return;
    const knownPage = active.hasManifest ? (pageByKey.get(recoveryKey(active)) ?? null) : null;
    sendStateReport({
      id: active.id,
      htmlRevision: active.htmlRevision,
      page: knownPage,
      navSeq: null,
      autoNarrate: false,
    });
  }

  function flushPendingPageReport() {
    pageDebounceTimer = null;
    const report = pendingPageReport;
    if (!report || collapsed) {
      pendingPageReport = null;
      return;
    }
    const active = findCanvas(selectedId);
    if (!active || active.id !== report.id || active.htmlRevision !== report.htmlRevision) {
      pendingPageReport = null;
      return;
    }
    const now = Date.now();
    pageReportTimestamps = pageReportTimestamps.filter(ts => now - ts < PAGE_RATE_LIMIT_WINDOW_MS);
    if (pageReportTimestamps.length >= PAGE_RATE_LIMIT_MAX) {
      const waitMs = Math.max(1, pageReportTimestamps[0] + PAGE_RATE_LIMIT_WINDOW_MS - now);
      pageDebounceTimer = setTimeout(flushPendingPageReport, waitMs);
      return;
    }
    pendingPageReport = null;
    pageReportTimestamps.push(now);
    sendStateReport(report);
  }

  function handleFramePageMessage(msg) {
    expirePendingNavigation();
    if (!mountedFrame || collapsed) return;
    for (const key of Object.keys(msg)) {
      if (key !== 'type' && key !== 'page' && key !== 'total' && key !== 'navSeq') return;
    }
    const { page, total } = msg;
    if (!Number.isSafeInteger(page) || !Number.isSafeInteger(total)) return;
    if (page < 1 || total < 1 || page > total || total > MAX_PAGES) return;
    const navSeq = msg.navSeq === undefined ? null : msg.navSeq;
    if (navSeq !== null && (!Number.isSafeInteger(navSeq) || navSeq < 0)) return;
    const active = findCanvas(mountedFrame.id);
    if (!active || active.id !== selectedId || active.htmlRevision !== mountedFrame.htmlRevision) return;
    if (!active.hasManifest || page > active.pageCount) return;
    if (pendingNavigation?.id === active.id && pendingNavigation.htmlRevision === active.htmlRevision) {
      if (navSeq !== pendingNavigation.navSeq || page !== pendingNavigation.page) return;
      clearPendingNavigation();
    } else if (navSeq !== null) return; // Duplicate/unsolicited delivery acks never become user page changes.
    pageByKey.set(recoveryKey(active), page);
    pendingPageReport = {
      id: active.id,
      htmlRevision: active.htmlRevision,
      page,
      navSeq,
      autoNarrate: false,
    };
    if (pageDebounceTimer !== null) clearTimeout(pageDebounceTimer);
    pageDebounceTimer = setTimeout(flushPendingPageReport, PAGE_DEBOUNCE_MS);
  }

  function postPendingNavigation() {
    if (expirePendingNavigation()) { reportActiveState(); return; }
    const navigation = pendingNavigation;
    if (!navigation || navigation.sent || !mountedFrame?.loaded || mountedFrame.id !== navigation.id
        || mountedFrame.htmlRevision !== navigation.htmlRevision) return;
    navigation.sent = true;
    mountedFrame.iframe.contentWindow.postMessage({ type: 'canvas:navigate', page: navigation.page, navSeq: navigation.navSeq }, '*');
  }

  function findCanvas(id) {
    return canvases.find(item => item.id === id) || null;
  }

  function recoveryKey(canvas) {
    return `${canvas.id}:${canvas.instanceId ?? "legacy"}:${canvas.htmlRevision}`;
  }

  function stopHeartbeat() {
    if (pingTimer !== null) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
    pendingPingSeq = null;
    missedPongs = 0;
  }

  function postDataToFrame(iframe, data) {
    if (!iframe || !iframe.contentWindow) return;
    // Sandboxed iframes without allow-same-origin have an opaque null origin.
    iframe.contentWindow.postMessage({ type: 'canvas:set-data', data }, '*');
  }

  function remountFrame({ manual = false } = {}) {
    if (pendingNavigation) pendingNavigation.sent = false;
    const active = findCanvas(selectedId);
    if (!active || collapsed) return;
    const key = recoveryKey(active);
    if (manual) {
      recoveryCounts.set(key, 0);
    } else {
      const count = recoveryCounts.get(key) || 0;
      if (count >= MAX_AUTO_RECOVERIES) return;
      recoveryCounts.set(key, count + 1);
    }
    stopHeartbeat();
    mountedFrame = null;
    syncFrame();
  }

  function startHeartbeat() {
    stopHeartbeat();
    if (!mountedFrame || !mountedFrame.loaded || collapsed) return;
    pingTimer = setInterval(() => {
      if (!mountedFrame || !mountedFrame.loaded || collapsed) {
        stopHeartbeat();
        return;
      }
      if (pendingPingSeq !== null) {
        missedPongs++;
        if (missedPongs >= MAX_MISSED_PONGS) {
          remountFrame({ manual: false });
          return;
        }
      }
      const win = mountedFrame.iframe?.contentWindow;
      if (!win) {
        remountFrame({ manual: false });
        return;
      }
      pendingPingSeq = ++pingSeq;
      try {
        win.postMessage({ type: 'canvas:ping', seq: pendingPingSeq }, '*');
      } catch {
        remountFrame({ manual: false });
      }
    }, PING_INTERVAL_MS);
  }

  function syncFrame() {
    const active = findCanvas(selectedId);
    if (!active || collapsed) {
      stopHeartbeat();
      if (!active && mountedFrame) {
        stageEl.replaceChildren();
        mountedFrame = null;
      }
      return;
    }
    if (mountedFrame && mountedFrame.id === active.id && mountedFrame.instanceId === active.instanceId && mountedFrame.htmlRevision === active.htmlRevision) {
      if (mountedFrame.loaded && mountedFrame.dataRevision !== active.dataRevision) {
        mountedFrame.dataRevision = active.dataRevision;
        postDataToFrame(mountedFrame.iframe, active.data);
      }
      if (mountedFrame.loaded && pingTimer === null) startHeartbeat();
      postPendingNavigation();
      return;
    }
    stopHeartbeat();
    clearPendingPageReport();
    if (mountedFrame && mountedFrame.instanceId !== active.instanceId) clearPendingNavigation();
    lastReportedStateKey = null;
    const iframe = document.createElement('iframe');
    iframe.className = 'canvas-frame';
    iframe.setAttribute('sandbox', 'allow-scripts');
    iframe.setAttribute('referrerpolicy', 'no-referrer');
    iframe.setAttribute('allow', '');
    iframe.setAttribute('title', active.title);
    iframe.src = `app://canvas-frame/${active.id}?rev=${active.htmlRevision}`;

    const entry = {
      id: active.id,
      instanceId: active.instanceId,
      htmlRevision: active.htmlRevision,
      dataRevision: -1,
      loaded: false,
      iframe,
    };
    mountedFrame = entry;
    iframe.addEventListener('load', () => {
      if (mountedFrame !== entry) return;
      entry.loaded = true;
      const latest = findCanvas(entry.id);
      if (latest && (latest.data !== null || latest.dataRevision > 0)) {
        entry.dataRevision = latest.dataRevision;
        postDataToFrame(iframe, latest.data);
      }
      startHeartbeat();
      postPendingNavigation();
    });
    stageEl.replaceChildren(iframe);
  }

  function renderTabs() {
    tabBarEl.replaceChildren();
    for (const item of canvases) {
      const tab = document.createElement('div');
      tab.className = item.id === selectedId ? 'tab active' : 'tab';
      tab.setAttribute('role', 'presentation');

      const selectBtn = document.createElement('button');
      selectBtn.type = 'button';
      selectBtn.className = 'tab-select';
      selectBtn.setAttribute('role', 'tab');
      selectBtn.setAttribute('aria-selected', String(item.id === selectedId));
      selectBtn.textContent = item.title;
      selectBtn.title = item.title;
      selectBtn.addEventListener('click', () => {
        clearPendingPageReport();
        if (selectedId !== item.id) clearPendingNavigation();
        selectedId = item.id;
        renderTabs();
        syncFrame();
        reportActiveState();
      });

      const pinBtn = document.createElement('button');
      pinBtn.type = 'button';
      pinBtn.className = item.pinned ? 'tab-action pinned' : 'tab-action';
      pinBtn.setAttribute('aria-label', item.pinned ? `Unpin ${item.title}` : `Pin ${item.title}`);
      pinBtn.setAttribute('aria-pressed', String(item.pinned));
      pinBtn.title = item.pinned ? 'Unpin canvas' : 'Pin canvas';
      pinBtn.textContent = item.pinned ? '★' : '☆';
      pinBtn.addEventListener('click', () => api.togglePin(item.id));

      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'tab-action';
      closeBtn.setAttribute('aria-label', `Close ${item.title}`);
      closeBtn.title = 'Close canvas';
      closeBtn.textContent = '×';
      closeBtn.addEventListener('click', () => api.closeCanvas(item.id));

      tab.append(selectBtn);
      if (item.id === selectedId) tab.append(pinBtn, closeBtn);
      tabBarEl.append(tab);
    }
  }

  function render() {
    railCountEl.textContent = String(canvases.length);
    panelEl.hidden = collapsed;
    railEl.hidden = !collapsed;
    if (!findCanvas(selectedId)) {
      selectedId = canvases.length > 0 ? canvases[0].id : null;
    }
    renderTabs();
    syncFrame();
    const active = findCanvas(selectedId);
    if (!pendingPageReport || collapsed || !active
        || pendingPageReport.id !== active.id || pendingPageReport.htmlRevision !== active.htmlRevision) {
      reportActiveState();
    }
  }

  function applyLayout(update) {
    if (!Number.isFinite(update.panelWidth)) return;
    panelWidth = update.panelWidth;
    fullScreen = update.fullScreen;
    panelEl.style.width = `${panelWidth}px`;
    fullScreenBtn.setAttribute('aria-label', fullScreen ? 'Exit full screen' : 'Full screen');
    fullScreenBtn.title = fullScreen ? 'Exit full screen' : 'Full screen';
    fullScreenBtn.setAttribute('aria-pressed', String(fullScreen));
    fullScreenIcon.setAttribute('d', fullScreen
      ? 'M3 8h5V3m8 0v5h5M8 21v-5H3m13 5v-5h5'
      : 'M8 3H3v5m13-5h5v5M3 16v5h5m13-5v5h-5');
    panelEl.setAttribute('data-full-screen', String(fullScreen));
    resizeHandle.setAttribute('aria-valuemin', String(Math.min(360, update.windowWidth)));
    resizeHandle.setAttribute('aria-valuemax', String(update.windowWidth));
    resizeHandle.setAttribute('aria-valuenow', String(panelWidth));
  }

  function applyUpdate(update) {
    if (!update) return;
    if (update.type === 'drag-ended') {
      if (drag?.id === update.dragId) stopDrag(undefined, false);
      return;
    }
    if (update.type === 'layout') {
      applyLayout(update);
      return;
    }
    if (update.type === 'navigate') {
      const target = findCanvas(update.id);
      if (!target?.hasManifest || target.htmlRevision !== update.htmlRevision
          || !Number.isSafeInteger(update.page) || update.page < 1 || update.page > target.pageCount
          || !Number.isSafeInteger(update.navSeq) || update.navSeq <= lastNavigationSeq) return;
      lastNavigationSeq = update.navSeq;
      clearPendingPageReport();
      clearPendingNavigation();
      pendingNavigation = { ...update, sent: false };
      navigationDeadlineMs = Date.now() + NAVIGATION_TIMEOUT_MS;
      // Bound the entire load/delivery wait, including a frame that never loads.
      navigationTimer = setTimeout(() => {
        clearPendingNavigation();
        reportActiveState();
      }, NAVIGATION_TIMEOUT_MS);
      selectedId = target.id;
      collapsed = false;
      render();
      return;
    }
    if (update.type === 'snapshot') {
      applyLayout(update);
      canvases = [...update.canvases];
      collapsed = update.collapsed;
      if (pendingNavigation && (collapsed || !canvases.some(item => item.id === pendingNavigation.id
          && item.htmlRevision === pendingNavigation.htmlRevision))) clearPendingNavigation();
      if (collapsed || canvases.length === 0) stopDrag();
      // Preserve the user's selected tab unless it is unset or was closed/evicted.
      if (!selectedId || !findCanvas(selectedId)) {
        selectedId = (update.activeId && findCanvas(update.activeId))
          ? update.activeId
          : (canvases.length > 0 ? canvases[0].id : null);
      }
      if (update.navigation) applyUpdate(update.navigation);
      render();
      return;
    }
    if (update.type === 'set-data') {
      const idx = canvases.findIndex(item => item.id === update.id);
      if (idx === -1) return;
      const current = canvases[idx];
      if (current.instanceId !== update.instanceId || update.revision <= current.revision
          || update.dataRevision <= current.dataRevision) return;
      canvases[idx] = { ...current, data: update.data, dataRevision: update.dataRevision, revision: update.revision };
      if (mountedFrame && mountedFrame.id === update.id && mountedFrame.loaded) {
        mountedFrame.dataRevision = update.dataRevision;
        postDataToFrame(mountedFrame.iframe, update.data);
      }
      return;
    }
    if (update.type === 'recover-frame') {
      if (mountedFrame && mountedFrame.id === update.id) {
        remountFrame({ manual: false });
      }
    }
  }

  window.addEventListener('message', event => {
    if (!mountedFrame || event.source !== mountedFrame.iframe?.contentWindow) return;
    const msg = event.data;
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;
    if (msg.type === 'canvas:pong' && msg.seq === pendingPingSeq) {
      pendingPingSeq = null;
      missedPongs = 0;
      return;
    }
    if (msg.type === 'canvas:page') {
      handleFramePageMessage(msg);
    }
  });

  reloadBtn?.addEventListener('click', () => remountFrame({ manual: true }));
  collapseBtn.addEventListener('click', () => api.setCollapsed(true));
  expandBtn.addEventListener('click', () => api.setCollapsed(false));

  function toggleFullScreen() {
    stopDrag();
    api.setPanelWidth(panelWidth, { toggleFullScreen: true });
  }
  fullScreenBtn.addEventListener('click', toggleFullScreen);
  resizeHandle.addEventListener('dblclick', toggleFullScreen);

  resizeHandle.addEventListener('pointerdown', event => {
    if (drag || event.button !== 0 || collapsed) return;
    event.preventDefault();
    drag = { id: ++nextDragId, pointerId: event.pointerId, x: event.screenX, width: panelWidth, requestedWidth: panelWidth };
    captureEl = document.createElement('div');
    captureEl.className = 'drag-capture';
    document.body.append(captureEl);
    resizeHandle.setPointerCapture(event.pointerId);
    api.setPanelWidth(panelWidth, { dragging: true, dragId: drag.id });
  });
  window.addEventListener('pointermove', event => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    drag.requestedWidth = drag.width + drag.x - event.screenX;
    api.setPanelWidth(drag.requestedWidth, { dragging: true, dragId: drag.id });
  });
  function stopDrag(event = undefined, notify = true) {
    if (!drag || (event?.pointerId !== undefined && event.pointerId !== drag.pointerId)) return;
    const previous = drag;
    drag = null;
    captureEl.remove();
    captureEl = null;
    if (resizeHandle.hasPointerCapture?.(previous.pointerId)) resizeHandle.releasePointerCapture(previous.pointerId);
    if (notify) api.setPanelWidth(previous.requestedWidth, { dragging: false, dragId: previous.id });
  }
  window.addEventListener('pointerup', stopDrag);
  window.addEventListener('pointercancel', stopDrag);
  window.addEventListener('pointerleave', stopDrag);
  window.addEventListener('pointerout', event => { if (event.relatedTarget === null) stopDrag(); });
  window.addEventListener('blur', stopDrag);
  window.addEventListener('pagehide', stopDrag);
  resizeHandle.addEventListener('lostpointercapture', stopDrag);
  resizeHandle.addEventListener('keydown', event => {
    if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
    event.preventDefault();
    api.setPanelWidth(panelWidth + (event.key === 'ArrowLeft' ? 20 : fullScreen ? -60 : -20), { dragging: false });
  });

  api.onCanvasUpdate(applyUpdate);
  void api.getSnapshot().then(applyUpdate).catch(() => {});
})();
