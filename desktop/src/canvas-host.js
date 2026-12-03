'use strict';

(() => {
  const api = window.consoleCanvasHost;
  if (!api) return;

  const PING_INTERVAL_MS = 2000;
  const MAX_MISSED_PONGS = 2;
  const MAX_AUTO_RECOVERIES = 3;

  const panelEl = document.getElementById('panel');
  const railEl = document.getElementById('collapsedRail');
  const railCountEl = document.getElementById('railCount');
  const reloadBtn = document.getElementById('reloadButton');
  const collapseBtn = document.getElementById('collapseButton');
  const expandBtn = document.getElementById('expandButton');
  const tabBarEl = document.getElementById('tabBar');
  const stageEl = document.getElementById('stage');
  const resizeHandle = document.getElementById('resizeHandle');

  let canvases = [];
  let selectedId = null;
  let collapsed = false;
  let mountedFrame = null;
  let pingTimer = null;
  let pingSeq = 0;
  let pendingPingSeq = null;
  let missedPongs = 0;
  const recoveryCounts = new Map();

  function findCanvas(id) {
    return canvases.find(item => item.id === id) || null;
  }

  function recoveryKey(canvas) {
    return `${canvas.id}:${canvas.htmlRevision}`;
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
    if (mountedFrame && mountedFrame.id === active.id && mountedFrame.htmlRevision === active.htmlRevision) {
      if (mountedFrame.loaded && mountedFrame.dataRevision !== active.dataRevision) {
        mountedFrame.dataRevision = active.dataRevision;
        postDataToFrame(mountedFrame.iframe, active.data);
      }
      if (mountedFrame.loaded && pingTimer === null) startHeartbeat();
      return;
    }
    stopHeartbeat();
    const iframe = document.createElement('iframe');
    iframe.className = 'canvas-frame';
    iframe.setAttribute('sandbox', 'allow-scripts');
    iframe.setAttribute('referrerpolicy', 'no-referrer');
    iframe.setAttribute('allow', '');
    iframe.setAttribute('title', active.title);
    iframe.src = `app://canvas-frame/${active.id}?rev=${active.htmlRevision}`;

    const entry = {
      id: active.id,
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
        selectedId = item.id;
        renderTabs();
        syncFrame();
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

      tab.append(selectBtn, pinBtn, closeBtn);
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
  }

  function applyUpdate(update) {
    if (!update) return;
    if (update.type === 'snapshot') {
      canvases = [...update.canvases];
      collapsed = update.collapsed;
      // Preserve the user's selected tab unless it is unset or was closed/evicted.
      if (!selectedId || !findCanvas(selectedId)) {
        selectedId = (update.activeId && findCanvas(update.activeId))
          ? update.activeId
          : (canvases.length > 0 ? canvases[0].id : null);
      }
      render();
      return;
    }
    if (update.type === 'set-data') {
      const idx = canvases.findIndex(item => item.id === update.id);
      if (idx === -1) return;
      const current = canvases[idx];
      canvases[idx] = { ...current, data: update.data, dataRevision: update.dataRevision };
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
    if (msg && typeof msg === 'object' && msg.type === 'canvas:pong' && msg.seq === pendingPingSeq) {
      pendingPingSeq = null;
      missedPongs = 0;
    }
  });

  reloadBtn?.addEventListener('click', () => remountFrame({ manual: true }));
  collapseBtn.addEventListener('click', () => api.setCollapsed(true));
  expandBtn.addEventListener('click', () => api.setCollapsed(false));

  let drag = null;
  resizeHandle.addEventListener('pointerdown', event => {
    if (event.button !== 0 || collapsed) return;
    event.preventDefault();
    resizeHandle.setPointerCapture(event.pointerId);
    drag = { pointerId: event.pointerId, x: event.screenX, width: window.innerWidth };
  });
  resizeHandle.addEventListener('pointermove', event => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    // In normal windows the outer right edge moves with the panel width;
    // screen coordinates keep this stable as the native view is relaid out.
    api.setPanelWidth(drag.width + drag.x - event.screenX);
  });
  const stopDrag = () => { drag = null; };
  resizeHandle.addEventListener('pointerup', stopDrag);
  resizeHandle.addEventListener('pointercancel', stopDrag);
  resizeHandle.addEventListener('lostpointercapture', stopDrag);
  resizeHandle.addEventListener('keydown', event => {
    if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
    event.preventDefault();
    api.setPanelWidth(window.innerWidth + (event.key === 'ArrowLeft' ? 20 : -20));
  });

  api.onCanvasUpdate(applyUpdate);
  void api.getSnapshot().then(applyUpdate).catch(() => {});
})();
