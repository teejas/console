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
  const INTERACTION_BURST = 5;
  const INTERACTION_WINDOW_MS = 10_000;
  const INTERACTION_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  const INTERACTION_GAME_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
  const INTERACTION_SQUARE_RE = /^[a-h][1-8]$/;
  const INTERACTION_PROMOTIONS = new Set([null, 'q', 'r', 'b', 'n']);
  const INTERACTION_KEYS = new Set(['v', 'type', 'eventId', 'gameId', 'ply', 'baseDataRevision', 'from', 'to', 'promotion']);

  const panelEl = document.getElementById('panel');
  const railEl = document.getElementById('collapsedRail');
  const railCountEl = document.getElementById('railCount');
  const reloadBtn = /** @type {HTMLButtonElement | null} */ (document.getElementById('reloadButton'));
  const detachBtn = /** @type {HTMLButtonElement | null} */ (document.getElementById('detachButton'));
  const reattachBtn = /** @type {HTMLButtonElement | null} */ (document.getElementById('reattachButton'));
  const collapseBtn = document.getElementById('collapseButton');
  const expandBtn = document.getElementById('expandButton');
  const tabBarEl = document.getElementById('tabBar');
  const detachedListEl = document.getElementById('detachedList');
  const crashFallbackEl = document.getElementById('crashFallback');
  const crashRetryBtn = /** @type {HTMLButtonElement | null} */ (document.getElementById('crashRetryButton'));
  const crashReattachBtn = /** @type {HTMLButtonElement | null} */ (document.getElementById('crashReattachButton'));
  const crashCloseBtn = /** @type {HTMLButtonElement | null} */ (document.getElementById('crashCloseButton'));
  const stageEl = document.getElementById('stage');
  const resizeHandle = document.getElementById('resizeHandle');
  let captureEl = null;
  const fullScreenBtn = document.getElementById('fullScreenButton');
  const fullScreenIcon = document.getElementById('fullScreenIcon');

  let hostRole = 'attached';
  let crashed = false;
  let canvases = [];
  let detached = [];
  let selectedId = null;
  let collapsed = false;
  let panelWidth = window.innerWidth;
  let fullScreen = false;
  let drag = null;
  let nextDragId = 0;
  let mountedFrame = null;
  const preparedFrames = new Map();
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
    if (crashed || active?.preparing || active?.moving) return;
    if (hostRole === 'detached') {
      if (!active) return; // Detached host never emits null to avoid stomping other windows.
      if (pendingNavigation && pendingNavigation.id === active.id && pendingNavigation.htmlRevision === active.htmlRevision) return;
      const knownPage = active.hasManifest ? (pageByKey.get(recoveryKey(active)) ?? null) : null;
      sendStateReport({
        id: active.id,
        htmlRevision: active.htmlRevision,
        page: knownPage,
        navSeq: null,
        autoNarrate: false,
      });
      return;
    }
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

  function postDataToFrame(iframe, data, dataRevision = undefined, interactive = false) {
    if (!iframe || !iframe.contentWindow) return;
    // Sandboxed iframes without allow-same-origin have an opaque null origin.
    if (interactive && Number.isSafeInteger(dataRevision) && dataRevision >= 0) {
      iframe.contentWindow.postMessage({ type: 'canvas:data-revision', dataRevision }, '*');
    }
    iframe.contentWindow.postMessage({ type: 'canvas:set-data', data }, '*');
  }

  function setFrameBlocked(iframe, { moving = false, preparing = false } = {}) {
    const blocked = Boolean(moving || preparing);
    iframe.inert = blocked;
    if (blocked) iframe.setAttribute('inert', '');
    else iframe.removeAttribute?.('inert');
    if (moving) iframe.setAttribute('data-moving', 'true');
    else iframe.removeAttribute?.('data-moving');
    if (preparing) {
      iframe.setAttribute('data-preparing', 'true');
      iframe.setAttribute('aria-hidden', 'true');
    } else {
      iframe.removeAttribute?.('data-preparing');
      iframe.removeAttribute?.('aria-hidden');
    }
    iframe.className = preparing ? 'canvas-frame preparing' : 'canvas-frame';
  }

  function removeIframe(iframe) {
    if (!iframe) return;
    if (typeof iframe.remove === 'function') {
      iframe.remove();
    } else if (Array.isArray(stageEl.children)) {
      stageEl.replaceChildren(...stageEl.children.filter(node => node !== iframe));
    }
  }

  function createCanvasIframe(canvas, { moving = false, preparing = false } = {}) {
    const iframe = document.createElement('iframe');
    iframe.setAttribute('sandbox', 'allow-scripts');
    iframe.setAttribute('referrerpolicy', 'no-referrer');
    iframe.setAttribute('allow', '');
    iframe.setAttribute('title', canvas.title);
    setFrameBlocked(iframe, { moving, preparing });
    iframe.src = `app://canvas-frame/${canvas.id}?rev=${canvas.htmlRevision}`;
    return iframe;
  }

  function maybeReportDetachedReady(entry, active) {
    if (!entry?.loaded || !active?.preparing || !active.transferGeneration) return;
    if (entry.reportedTransferGeneration === active.transferGeneration) return;
    entry.reportedTransferGeneration = active.transferGeneration;
    api.reportTransferReady?.({
      id: entry.id,
      instanceId: entry.instanceId ?? null,
      htmlRevision: entry.htmlRevision,
      transferGeneration: active.transferGeneration,
    });
  }

  function handleCancelPrepare(id, transferGeneration = undefined) {
    const entry = preparedFrames.get(id);
    if (!entry) return;
    if (transferGeneration !== undefined && entry.transferGeneration !== transferGeneration) return;
    preparedFrames.delete(id);
    removeIframe(entry.iframe);
  }

  function handlePrepareAttach(canvas, transferGeneration) {
    if (hostRole !== 'attached' || !canvas) return;
    if (preparedFrames.has(canvas.id)) handleCancelPrepare(canvas.id);
    const iframe = createCanvasIframe(canvas, { preparing: true });
    const entry = {
      id: canvas.id,
      instanceId: canvas.instanceId ?? null,
      htmlRevision: canvas.htmlRevision,
      dataRevision: -1,
      transferGeneration,
      loaded: false,
      moving: false,
      preparing: true,
      iframe,
    };
    preparedFrames.set(canvas.id, entry);
    iframe.addEventListener('load', () => {
      if (preparedFrames.get(canvas.id) !== entry) return;
      entry.loaded = true;
      if (canvas.data !== null || canvas.dataRevision > 0) {
        entry.dataRevision = canvas.dataRevision;
        postDataToFrame(iframe, canvas.data, canvas.dataRevision, Boolean(canvas.interactions?.enabled));
      }
      api.reportTransferReady?.({
        id: entry.id,
        instanceId: entry.instanceId,
        htmlRevision: entry.htmlRevision,
        transferGeneration: entry.transferGeneration,
      });
    });
    stageEl.append(iframe);
  }

  function remountFrame({ manual = false } = {}) {
    if (pendingNavigation) pendingNavigation.sent = false;
    const active = findCanvas(selectedId);
    if (!active || collapsed || active.moving || active.preparing) return;
    const key = recoveryKey(active);
    if (manual) {
      recoveryCounts.set(key, 0);
    } else {
      const count = recoveryCounts.get(key) || 0;
      if (count >= MAX_AUTO_RECOVERIES) return;
      recoveryCounts.set(key, count + 1);
    }
    stopHeartbeat();
    if (mountedFrame && preparedFrames.size > 0) removeIframe(mountedFrame.iframe);
    mountedFrame = null;
    syncFrame();
  }

  function startHeartbeat() {
    stopHeartbeat();
    if (!mountedFrame || !mountedFrame.loaded || collapsed || mountedFrame.moving || mountedFrame.preparing) return;
    pingTimer = setInterval(() => {
      if (!mountedFrame || !mountedFrame.loaded || collapsed || mountedFrame.moving || mountedFrame.preparing) {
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
    if (!active || collapsed || crashed) {
      stopHeartbeat();
      if ((!active || crashed) && mountedFrame) {
        if (preparedFrames.size === 0) stageEl.replaceChildren();
        else removeIframe(mountedFrame.iframe);
        mountedFrame = null;
      }
      if (collapsed && active && preparedFrames.has(active.id)) {
        handleCancelPrepare(active.id);
      }
      return;
    }
    if (mountedFrame && mountedFrame.id === active.id && mountedFrame.instanceId === active.instanceId && mountedFrame.htmlRevision === active.htmlRevision) {
      mountedFrame.moving = Boolean(active.moving);
      mountedFrame.preparing = Boolean(active.preparing);
      if (mountedFrame.loaded && mountedFrame.dataRevision !== active.dataRevision) {
        mountedFrame.dataRevision = active.dataRevision;
        postDataToFrame(mountedFrame.iframe, active.data, active.dataRevision, Boolean(active.interactions?.enabled));
      }
      setFrameBlocked(mountedFrame.iframe, { moving: active.moving, preparing: active.preparing });
      if (active.preparing) {
        stopHeartbeat();
        maybeReportDetachedReady(mountedFrame, active);
      } else if (active.moving) {
        stopHeartbeat();
      } else {
        if (mountedFrame.loaded && pingTimer === null) startHeartbeat();
        if (mountedFrame.loaded) relayPendingActionStatus(mountedFrame, active);
        postPendingNavigation();
      }
      return;
    }

    const prepared = preparedFrames.get(active.id);
    if (prepared && prepared.instanceId === (active.instanceId ?? null) && prepared.htmlRevision === active.htmlRevision) {
      stopHeartbeat();
      clearPendingPageReport();
      if (mountedFrame && mountedFrame.instanceId !== active.instanceId) clearPendingNavigation();
      lastReportedStateKey = null;
      if (mountedFrame) removeIframe(mountedFrame.iframe);
      preparedFrames.delete(active.id);
      prepared.moving = Boolean(active.moving);
      prepared.preparing = Boolean(active.preparing);
      mountedFrame = prepared;
      if (prepared.loaded && prepared.dataRevision !== active.dataRevision && (active.data !== null || active.dataRevision > 0)) {
        prepared.dataRevision = active.dataRevision;
        postDataToFrame(prepared.iframe, active.data, active.dataRevision, Boolean(active.interactions?.enabled));
      }
      setFrameBlocked(prepared.iframe, { moving: active.moving, preparing: active.preparing });
      if (prepared.loaded && !active.moving && !active.preparing) {
        startHeartbeat();
        relayPendingActionStatus(prepared, active);
        postPendingNavigation();
      }
      return;
    }

    stopHeartbeat();
    clearPendingPageReport();
    if (mountedFrame && mountedFrame.instanceId !== active.instanceId) clearPendingNavigation();
    lastReportedStateKey = null;
    const previousIframe = mountedFrame?.iframe || null;
    const iframe = createCanvasIframe(active, { moving: active.moving, preparing: active.preparing });

    const entry = {
      id: active.id,
      instanceId: active.instanceId,
      htmlRevision: active.htmlRevision,
      dataRevision: -1,
      loaded: false,
      moving: Boolean(active.moving),
      preparing: Boolean(active.preparing),
      reportedTransferGeneration: null,
      lastActionStatusKey: null,
      iframe,
    };
    mountedFrame = entry;
    iframe.addEventListener('load', () => {
      if (mountedFrame !== entry) return;
      entry.loaded = true;
      const latest = findCanvas(entry.id);
      if (latest && (latest.data !== null || latest.dataRevision > 0)) {
        entry.dataRevision = latest.dataRevision;
        postDataToFrame(iframe, latest.data, latest.dataRevision, Boolean(latest.interactions?.enabled));
      }
      if (latest?.preparing) {
        maybeReportDetachedReady(entry, latest);
      } else if (!latest?.moving) {
        startHeartbeat();
        if (latest) relayPendingActionStatus(entry, latest);
        postPendingNavigation();
      }
    });
    if (preparedFrames.size === 0) {
      stageEl.replaceChildren(iframe);
    } else {
      if (previousIframe) removeIframe(previousIframe);
      stageEl.append(iframe);
    }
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
        renderChrome();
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

  function renderDetachedList() {
    if (!detachedListEl) return;
    if (hostRole !== 'attached' || detached.length === 0) {
      detachedListEl.hidden = true;
      detachedListEl.replaceChildren();
      return;
    }
    detachedListEl.hidden = false;
    detachedListEl.replaceChildren();
    for (const item of detached) {
      const row = document.createElement('div');
      row.className = 'detached-item';
      row.setAttribute('data-canvas-id', item.id);

      const selectBtn = document.createElement('button');
      selectBtn.type = 'button';
      selectBtn.className = 'detached-select';
      selectBtn.textContent = `${item.title} ↗ · Open in another window`;
      selectBtn.title = `Bring ${item.title} forward`;
      selectBtn.addEventListener('click', () => api.focusCanvas?.(item.id));

      const actions = document.createElement('div');
      actions.className = 'detached-actions';

      const bringBtn = document.createElement('button');
      bringBtn.type = 'button';
      bringBtn.className = 'detached-action';
      bringBtn.textContent = 'Bring forward';
      bringBtn.setAttribute('aria-label', `Bring forward ${item.title}`);
      bringBtn.addEventListener('click', () => api.focusCanvas?.(item.id));

      const returnBtn = document.createElement('button');
      returnBtn.type = 'button';
      returnBtn.className = 'detached-action';
      returnBtn.textContent = 'Reattach';
      returnBtn.setAttribute('aria-label', `Reattach ${item.title}`);
      returnBtn.disabled = Boolean(item.moving);
      returnBtn.addEventListener('click', () => api.reattachCanvas?.(item.id));

      actions.append(bringBtn, returnBtn);
      row.append(selectBtn, actions);
      detachedListEl.append(row);
    }
  }

  function renderChrome() {
    const active = findCanvas(selectedId);
    const isDetachedHost = hostRole === 'detached';
    const detachedOnly = !isDetachedHost && canvases.length === 0 && detached.length > 0;
    panelEl.setAttribute('data-host-role', hostRole);
    panelEl.setAttribute('data-detached-only', String(detachedOnly));
    if (isDetachedHost) {
      railEl.hidden = true;
      panelEl.hidden = false;
      panelEl.style.width = '';
      resizeHandle.hidden = true;
      fullScreenBtn.hidden = true;
      collapseBtn.hidden = true;
      if (detachBtn) detachBtn.hidden = true;
      if (reattachBtn) {
        reattachBtn.hidden = false;
        reattachBtn.disabled = !active || Boolean(active.moving || active.preparing);
      }
      if (reloadBtn) {
        reloadBtn.hidden = false;
        reloadBtn.disabled = !active || crashed || Boolean(active.moving || active.preparing);
      }
      if (crashFallbackEl) crashFallbackEl.hidden = !crashed;
      stageEl.hidden = crashed;
    } else {
      railCountEl.textContent = String(canvases.length + detached.length);
      panelEl.hidden = collapsed;
      railEl.hidden = !collapsed;
      if (detachedOnly) panelEl.style.width = '';
      else if (Number.isFinite(panelWidth)) panelEl.style.width = `${panelWidth}px`;
      resizeHandle.hidden = detachedOnly;
      fullScreenBtn.hidden = detachedOnly;
      collapseBtn.hidden = false;
      if (reloadBtn) {
        reloadBtn.hidden = detachedOnly;
        reloadBtn.disabled = !active || Boolean(active.moving);
      }
      if (detachBtn) {
        detachBtn.hidden = detachedOnly;
        detachBtn.disabled = !active || Boolean(active.moving);
      }
      if (reattachBtn) reattachBtn.hidden = true;
      if (crashFallbackEl) crashFallbackEl.hidden = true;
      stageEl.hidden = false;
    }
  }

  function render() {
    if (!findCanvas(selectedId)) {
      selectedId = canvases.length > 0 ? canvases[0].id : null;
    }
    renderChrome();
    renderTabs();
    renderDetachedList();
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
    if (hostRole === 'attached' && !(canvases.length === 0 && detached.length > 0)) {
      panelEl.style.width = `${panelWidth}px`;
    } else {
      panelEl.style.width = '';
    }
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
    if (update.type === 'prepare-attach') {
      handlePrepareAttach(update.canvas, update.transferGeneration);
      return;
    }
    if (update.type === 'cancel-prepare') {
      handleCancelPrepare(update.id, update.transferGeneration);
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
      hostRole = update.hostRole === 'detached' ? 'detached' : 'attached';
      crashed = hostRole === 'detached' && update.crashed === true;
      canvases = [...update.canvases];
      detached = Array.isArray(update.detached) ? [...update.detached] : [];
      collapsed = hostRole === 'detached' ? false : update.collapsed;
      applyLayout(update);
      if (pendingNavigation && (collapsed || !canvases.some(item => item.id === pendingNavigation.id
          && item.htmlRevision === pendingNavigation.htmlRevision))) clearPendingNavigation();
      if (collapsed || canvases.length === 0) stopDrag();
      // Preserve the user's selected tab unless explicit selection was requested or it was closed/evicted.
      if (update.selectActive && update.activeId && findCanvas(update.activeId)) {
        selectedId = update.activeId;
      } else if (!selectedId || !findCanvas(selectedId)) {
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
        postDataToFrame(mountedFrame.iframe, update.data, update.dataRevision, Boolean(current.interactions?.enabled));
      }
      return;
    }
    if (update.type === 'action-status') {
      if (mountedFrame && mountedFrame.id === update.canvasId && mountedFrame.loaded
          && !mountedFrame.moving && !mountedFrame.preparing
          && (!update.instanceId || mountedFrame.instanceId === update.instanceId)) {
        const { type: _type, ...status } = update;
        mountedFrame.lastActionStatusKey = actionStatusKey(status);
        postActionStatusToFrame(mountedFrame.iframe, status);
      }
      return;
    }
    if (update.type === 'recover-frame') {
      if (mountedFrame && mountedFrame.id === update.id) {
        remountFrame({ manual: false });
      }
    }
  }

  function cleanFrameInteractionEvent(ev) {
    if (!ev || typeof ev !== 'object' || Array.isArray(ev)) return null;
    const keys = Object.keys(ev);
    if (keys.length !== INTERACTION_KEYS.size || keys.some(k => !INTERACTION_KEYS.has(k))) return null;
    if (ev.v !== 1 || ev.type !== 'chess.move') return null;
    if (typeof ev.eventId !== 'string' || !INTERACTION_UUID_RE.test(ev.eventId)) return null;
    if (typeof ev.gameId !== 'string' || !INTERACTION_GAME_ID_RE.test(ev.gameId)) return null;
    if (!Number.isSafeInteger(ev.ply) || ev.ply < 0) return null;
    if (!Number.isSafeInteger(ev.baseDataRevision) || ev.baseDataRevision < 0) return null;
    if (typeof ev.from !== 'string' || !INTERACTION_SQUARE_RE.test(ev.from)
        || typeof ev.to !== 'string' || !INTERACTION_SQUARE_RE.test(ev.to)
        || ev.from === ev.to) return null;
    if (!INTERACTION_PROMOTIONS.has(ev.promotion)) return null;
    return {
      v: 1,
      type: ev.type,
      eventId: ev.eventId.toLowerCase(),
      gameId: ev.gameId,
      ply: ev.ply,
      baseDataRevision: ev.baseDataRevision,
      from: ev.from,
      to: ev.to,
      promotion: ev.promotion,
    };
  }

  function actionStatusKey(status) {
    if (!status || typeof status !== 'object') return null;
    return `${status.canvasId || ''}:${status.instanceId || ''}:${status.actionId || ''}:${status.eventId || ''}:${status.status || ''}:${status.reason || ''}`;
  }

  function postActionStatusToFrame(iframe, status) {
    if (!iframe || !iframe.contentWindow) return;
    iframe.contentWindow.postMessage({ type: 'canvas:action-status', status }, '*');
  }

  function relayPendingActionStatus(frame, canvas) {
    const status = canvas?.pendingActionStatus;
    if (!frame || !frame.loaded || !status) return;
    if (status.instanceId && frame.instanceId && status.instanceId !== frame.instanceId) return;
    const key = actionStatusKey(status);
    if (!key || frame.lastActionStatusKey === key) return;
    frame.lastActionStatusKey = key;
    postActionStatusToFrame(frame.iframe, status);
  }

  function consumeFrameInteractionBudget(frame) {
    const ts = Date.now();
    if (!frame.interactionBucket) {
      frame.interactionBucket = { tokens: INTERACTION_BURST, lastRefillMs: ts };
    }
    const bucket = frame.interactionBucket;
    const elapsed = Math.max(0, ts - bucket.lastRefillMs);
    if (elapsed > 0) {
      bucket.tokens = Math.min(INTERACTION_BURST, bucket.tokens + (elapsed * INTERACTION_BURST) / INTERACTION_WINDOW_MS);
      bucket.lastRefillMs = ts;
    }
    if (bucket.tokens < 1) return false;
    bucket.tokens -= 1;
    return true;
  }

  function handleFrameInteractionMessage(msg) {
    if (!mountedFrame || collapsed || crashed || mountedFrame.moving || mountedFrame.preparing) return;
    if (typeof api.submitInteraction !== 'function') return;
    if (Object.keys(msg).some(key => key !== 'type' && key !== 'event')) return;
    const active = findCanvas(mountedFrame.id);
    if (!active || active.id !== selectedId || active.instanceId !== mountedFrame.instanceId
        || active.htmlRevision !== mountedFrame.htmlRevision) return;
    if (!active.interactions?.enabled) return;
    const clean = cleanFrameInteractionEvent(msg.event);
    if (!clean || !active.interactions.allowedTypes.includes(clean.type)) return;
    const frame = mountedFrame;
    if (!consumeFrameInteractionBudget(frame)) {
      postActionStatusToFrame(frame.iframe, { canvasId: active.id, eventId: clean.eventId, status: 'rejected', reason: 'rate_limited' });
      return;
    }
    if (frame.inFlightInteractions >= 1) {
      postActionStatusToFrame(frame.iframe, { canvasId: active.id, eventId: clean.eventId, status: 'rejected', reason: 'move_pending' });
      return;
    }
    frame.inFlightInteractions = (frame.inFlightInteractions || 0) + 1;
    postActionStatusToFrame(frame.iframe, { canvasId: active.id, instanceId: active.instanceId, eventId: clean.eventId, status: 'pending' });
    void Promise.resolve(api.submitInteraction(clean, { htmlRevision: frame.htmlRevision, instanceId: frame.instanceId })).then(receipt => {
      frame.inFlightInteractions = Math.max(0, (frame.inFlightInteractions || 1) - 1);
      if (mountedFrame !== frame || !frame.loaded || frame.moving || frame.preparing) return;
      if (receipt && (!receipt.ok || receipt.status === 'uncertain')) {
        const statusPayload = {
          canvasId: active.id,
          instanceId: active.instanceId,
          eventId: clean.eventId,
          ...(receipt.actionId ? { actionId: receipt.actionId } : {}),
          status: receipt.status || 'rejected',
          ...(receipt.reason ? { reason: receipt.reason } : {}),
        };
        frame.lastActionStatusKey = actionStatusKey(statusPayload);
        postActionStatusToFrame(frame.iframe, statusPayload);
      }
    }, () => {
      frame.inFlightInteractions = Math.max(0, (frame.inFlightInteractions || 1) - 1);
    });
  }

  window.addEventListener('message', event => {
    if (!mountedFrame || mountedFrame.moving || mountedFrame.preparing || event.source !== mountedFrame.iframe?.contentWindow) return;
    const msg = event.data;
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;
    if (msg.type === 'canvas:pong' && msg.seq === pendingPingSeq) {
      pendingPingSeq = null;
      missedPongs = 0;
      return;
    }
    if (msg.type === 'canvas:page') {
      handleFramePageMessage(msg);
      return;
    }
    if (msg.type === 'canvas:interaction') {
      handleFrameInteractionMessage(msg);
    }
  });

  reloadBtn?.addEventListener('click', () => remountFrame({ manual: true }));
  detachBtn?.addEventListener('click', () => {
    const active = findCanvas(selectedId);
    if (active && !active.moving) api.detachCanvas?.(active.id);
  });
  reattachBtn?.addEventListener('click', () => {
    const active = findCanvas(selectedId);
    if (active && !active.moving && !active.preparing) api.reattachCanvas?.(active.id);
  });
  crashRetryBtn?.addEventListener('click', () => {
    const active = findCanvas(selectedId);
    if (active) api.retryCanvas?.(active.id);
  });
  crashReattachBtn?.addEventListener('click', () => {
    const active = findCanvas(selectedId);
    if (active) api.reattachCanvas?.(active.id);
  });
  crashCloseBtn?.addEventListener('click', () => {
    const active = findCanvas(selectedId);
    if (active) api.closeCanvas?.(active.id);
  });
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
