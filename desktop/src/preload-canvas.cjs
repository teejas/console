'use strict';
const { contextBridge, ipcRenderer } = require('electron');

const CANVAS_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const INSTANCE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function isValidInstanceId(value) {
  return value === null || (typeof value === 'string' && INSTANCE_ID_RE.test(value));
}

function cleanIdentity(item) {
  if (!isValidInstanceId(item.instanceId)) return null;
  if (!Number.isSafeInteger(item.revision) || item.revision < 1) return null;
  return { instanceId: item.instanceId, revision: item.revision };
}

function cleanCanvasMeta(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  if (typeof item.id !== 'string' || !CANVAS_ID_RE.test(item.id)) return null;
  if (typeof item.title !== 'string' || item.title.length > 160) return null;
  if (typeof item.pinned !== 'boolean') return null;
  if (!Number.isInteger(item.htmlRevision) || item.htmlRevision < 1) return null;
  if (!Number.isInteger(item.dataRevision) || item.dataRevision < 0) return null;
  const identity = cleanIdentity(item);
  if (!identity) return null;
  const hasManifest = item.hasManifest === true;
  const pageCount = hasManifest && Number.isInteger(item.pageCount) && item.pageCount >= 1 && item.pageCount <= 200
    ? item.pageCount : 0;
  const updatedAtMs = Number.isFinite(item.updatedAtMs) ? item.updatedAtMs : 0;
  const transferGeneration = Number.isSafeInteger(item.transferGeneration) && item.transferGeneration >= 1
    ? item.transferGeneration : null;
  return Object.freeze({
    id: item.id,
    ...identity,
    title: item.title,
    pinned: item.pinned,
    htmlRevision: item.htmlRevision,
    dataRevision: item.dataRevision,
    data: item.data === undefined ? null : item.data,
    hasManifest: hasManifest && pageCount > 0,
    pageCount,
    updatedAtMs,
    moving: item.moving === true,
    preparing: item.preparing === true,
    transferGeneration,
  });
}

function cleanDetachedMeta(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  if (typeof item.id !== 'string' || !CANVAS_ID_RE.test(item.id)) return null;
  if (!isValidInstanceId(item.instanceId)) return null;
  if (typeof item.title !== 'string' || item.title.length > 160) return null;
  if (typeof item.pinned !== 'boolean') return null;
  return Object.freeze({
    id: item.id,
    instanceId: item.instanceId,
    title: item.title,
    pinned: item.pinned,
    moving: item.moving === true,
  });
}

function cleanLayout(payload) {
  if (!Number.isSafeInteger(payload.panelWidth) || payload.panelWidth < 0
      || !Number.isSafeInteger(payload.windowWidth) || payload.windowWidth < 0
      || typeof payload.fullScreen !== 'boolean' || typeof payload.dragging !== 'boolean') return null;
  return { panelWidth: payload.panelWidth, windowWidth: payload.windowWidth,
    fullScreen: payload.fullScreen, dragging: payload.dragging };
}

function cleanSnapshot(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  if (!Array.isArray(payload.canvases) || typeof payload.collapsed !== 'boolean') return null;
  const hostRole = payload.hostRole === 'detached' ? 'detached' : 'attached';
  const canvases = [];
  for (const item of payload.canvases) {
    const clean = cleanCanvasMeta(item);
    if (clean) canvases.push(clean);
  }
  const detached = [];
  if (Array.isArray(payload.detached)) {
    for (const item of payload.detached) {
      const clean = cleanDetachedMeta(item);
      if (clean) detached.push(clean);
    }
  }
  const activeId = typeof payload.activeId === 'string' && CANVAS_ID_RE.test(payload.activeId)
    ? payload.activeId : null;
  const navigation = payload.navigation?.type === 'navigate' ? cleanUpdate(payload.navigation) : null;
  return Object.freeze({
    type: 'snapshot',
    hostRole,
    canvases: Object.freeze(canvases),
    detached: Object.freeze(detached),
    activeId,
    ...(payload.selectActive === true ? { selectActive: true } : {}),
    ...(payload.crashed === true ? { crashed: true } : {}),
    collapsed: payload.collapsed,
    ...(navigation?.type === 'navigate' ? { navigation } : {}),
    ...cleanLayout(payload),
  });
}

function cleanUpdate(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  if (payload.type === 'snapshot') return cleanSnapshot(payload);
  if (payload.type === 'layout') {
    const layout = cleanLayout(payload);
    return layout ? Object.freeze({ type: 'layout', ...layout }) : null;
  }
  if (payload.type === 'drag-ended') {
    return Number.isSafeInteger(payload.dragId) && payload.dragId > 0
      ? Object.freeze({ type: 'drag-ended', dragId: payload.dragId }) : null;
  }
  if (payload.type === 'navigate') {
    if (Object.keys(payload).some(key => !['type', 'id', 'htmlRevision', 'page', 'navSeq'].includes(key))) return null;
    if (typeof payload.id !== 'string' || !CANVAS_ID_RE.test(payload.id)
        || !Number.isSafeInteger(payload.htmlRevision) || payload.htmlRevision < 1
        || !Number.isSafeInteger(payload.page) || payload.page < 1 || payload.page > 200
        || !Number.isSafeInteger(payload.navSeq) || payload.navSeq < 1) return null;
    return Object.freeze({ type: 'navigate', id: payload.id, htmlRevision: payload.htmlRevision,
      page: payload.page, navSeq: payload.navSeq });
  }
  if (payload.type === 'set-data') {
    const identity = cleanIdentity(payload);
    if (!identity) return null;
    if (typeof payload.id !== 'string' || !CANVAS_ID_RE.test(payload.id)) return null;
    if (!Number.isInteger(payload.dataRevision) || payload.dataRevision < 0) return null;
    return Object.freeze({
      type: 'set-data',
      id: payload.id,
      ...identity,
      data: payload.data === undefined ? null : payload.data,
      dataRevision: payload.dataRevision,
    });
  }
  if (payload.type === 'recover-frame') {
    if (typeof payload.id !== 'string' || !CANVAS_ID_RE.test(payload.id)) return null;
    return Object.freeze({
      type: 'recover-frame',
      id: payload.id,
    });
  }
  if (payload.type === 'prepare-attach') {
    if (Object.keys(payload).some(key => !['type', 'canvas', 'transferGeneration'].includes(key))) return null;
    if (!Number.isSafeInteger(payload.transferGeneration) || payload.transferGeneration < 1) return null;
    const canvas = cleanCanvasMeta(payload.canvas);
    if (!canvas) return null;
    return Object.freeze({
      type: 'prepare-attach',
      canvas,
      transferGeneration: payload.transferGeneration,
    });
  }
  if (payload.type === 'cancel-prepare') {
    if (Object.keys(payload).some(key => !['type', 'id', 'transferGeneration'].includes(key))) return null;
    if (typeof payload.id !== 'string' || !CANVAS_ID_RE.test(payload.id)) return null;
    if (!Number.isSafeInteger(payload.transferGeneration) || payload.transferGeneration < 1) return null;
    return Object.freeze({
      type: 'cancel-prepare',
      id: payload.id,
      transferGeneration: payload.transferGeneration,
    });
  }
  return null;
}

contextBridge.exposeInMainWorld('consoleCanvasHost', Object.freeze({
  getSnapshot() {
    return ipcRenderer.invoke('canvas:snapshot').then(cleanSnapshot);
  },
  onCanvasUpdate(callback) {
    if (typeof callback !== 'function') throw new TypeError('Canvas update callback required');
    const listener = (_event, payload) => {
      const update = cleanUpdate(payload);
      if (!update) return;
      try { callback(update); } catch {}
    };
    ipcRenderer.on('canvas:update', listener);
    return () => ipcRenderer.removeListener('canvas:update', listener);
  },
  setCollapsed(collapsed) {
    if (typeof collapsed !== 'boolean') return;
    ipcRenderer.send('canvas:collapse', { collapsed });
  },
  setPanelWidth(width, options = {}) {
    if (!Number.isFinite(width)) return;
    if (options.dragId !== undefined && (!Number.isSafeInteger(options.dragId) || options.dragId < 1)) return;
    if (options.dragging !== undefined && typeof options.dragging !== 'boolean') return;
    if (options.dragging === true && options.dragId === undefined) return;
    if (options.toggleFullScreen !== undefined && typeof options.toggleFullScreen !== 'boolean') return;
    ipcRenderer.send('canvas:resize', { width,
      ...(options.dragId === undefined ? {} : { dragId: options.dragId }),
      ...(options.dragging === undefined ? {} : { dragging: options.dragging }),
      ...(options.toggleFullScreen === undefined ? {} : { toggleFullScreen: options.toggleFullScreen }),
    });
  },
  togglePin(id) {
    if (typeof id !== 'string' || !CANVAS_ID_RE.test(id)) return;
    ipcRenderer.send('canvas:pin', { id });
  },
  closeCanvas(id) {
    if (typeof id !== 'string' || !CANVAS_ID_RE.test(id)) return;
    ipcRenderer.send('canvas:close', { id });
  },
  detachCanvas(id) {
    if (typeof id !== 'string' || !CANVAS_ID_RE.test(id)) return;
    ipcRenderer.send('canvas:detach', { id });
  },
  reattachCanvas(id) {
    if (typeof id !== 'string' || !CANVAS_ID_RE.test(id)) return;
    ipcRenderer.send('canvas:reattach', { id });
  },
  focusCanvas(id) {
    if (typeof id !== 'string' || !CANVAS_ID_RE.test(id)) return;
    ipcRenderer.send('canvas:focus', { id });
  },
  retryCanvas(id) {
    if (typeof id !== 'string' || !CANVAS_ID_RE.test(id)) return;
    ipcRenderer.send('canvas:retry', { id });
  },
  reportTransferReady(payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
    for (const key of Object.keys(payload)) {
      if (key !== 'id' && key !== 'instanceId' && key !== 'htmlRevision' && key !== 'transferGeneration') return;
    }
    if (typeof payload.id !== 'string' || !CANVAS_ID_RE.test(payload.id)) return;
    if (!isValidInstanceId(payload.instanceId)) return;
    if (!Number.isSafeInteger(payload.htmlRevision) || payload.htmlRevision < 1) return;
    if (!Number.isSafeInteger(payload.transferGeneration) || payload.transferGeneration < 1) return;
    ipcRenderer.send('canvas:transfer-ready', {
      id: payload.id,
      instanceId: payload.instanceId,
      htmlRevision: payload.htmlRevision,
      transferGeneration: payload.transferGeneration,
    });
  },
  reportState(state) {
    if (!state || typeof state !== 'object' || Array.isArray(state)) return;
    for (const key of Object.keys(state)) {
      if (key !== 'id' && key !== 'htmlRevision' && key !== 'page' && key !== 'navSeq' && key !== 'autoNarrate') return;
    }
    const autoNarrate = state.autoNarrate === undefined ? false : state.autoNarrate;
    if (typeof autoNarrate !== 'boolean') return;
    if (state.id === null) {
      if ((state.htmlRevision !== undefined && state.htmlRevision !== null)
          || (state.page !== undefined && state.page !== null)
          || (state.navSeq !== undefined && state.navSeq !== null)) return;
      ipcRenderer.send('canvas:state', { id: null, htmlRevision: null, page: null, navSeq: null, autoNarrate: false });
      return;
    }
    if (typeof state.id !== 'string' || !CANVAS_ID_RE.test(state.id)) return;
    if (!Number.isSafeInteger(state.htmlRevision) || state.htmlRevision < 1) return;
    const page = state.page === undefined ? null : state.page;
    if (page !== null && (!Number.isSafeInteger(page) || page < 1 || page > 200)) return;
    const navSeq = state.navSeq === undefined ? null : state.navSeq;
    if (navSeq !== null && (!Number.isSafeInteger(navSeq) || navSeq < 0)) return;
    ipcRenderer.send('canvas:state', { id: state.id, htmlRevision: state.htmlRevision, page, navSeq, autoNarrate });
  },
}));
