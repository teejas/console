'use strict';
const { contextBridge, ipcRenderer } = require('electron');

const CANVAS_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;

function cleanCanvasMeta(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  if (typeof item.id !== 'string' || !CANVAS_ID_RE.test(item.id)) return null;
  if (typeof item.title !== 'string' || item.title.length > 160) return null;
  if (typeof item.pinned !== 'boolean') return null;
  if (!Number.isInteger(item.htmlRevision) || item.htmlRevision < 1) return null;
  if (!Number.isInteger(item.dataRevision) || item.dataRevision < 0) return null;
  const updatedAtMs = Number.isFinite(item.updatedAtMs) ? item.updatedAtMs : 0;
  return Object.freeze({
    id: item.id,
    title: item.title,
    pinned: item.pinned,
    htmlRevision: item.htmlRevision,
    dataRevision: item.dataRevision,
    data: item.data === undefined ? null : item.data,
    updatedAtMs,
  });
}

function cleanSnapshot(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  if (!Array.isArray(payload.canvases) || typeof payload.collapsed !== 'boolean') return null;
  const canvases = [];
  for (const item of payload.canvases) {
    const clean = cleanCanvasMeta(item);
    if (clean) canvases.push(clean);
  }
  const activeId = typeof payload.activeId === 'string' && CANVAS_ID_RE.test(payload.activeId)
    ? payload.activeId : null;
  return Object.freeze({
    type: 'snapshot',
    canvases: Object.freeze(canvases),
    activeId,
    collapsed: payload.collapsed,
  });
}

function cleanUpdate(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  if (payload.type === 'snapshot') return cleanSnapshot(payload);
  if (payload.type === 'set-data') {
    if (typeof payload.id !== 'string' || !CANVAS_ID_RE.test(payload.id)) return null;
    if (!Number.isInteger(payload.dataRevision) || payload.dataRevision < 0) return null;
    return Object.freeze({
      type: 'set-data',
      id: payload.id,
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
  setPanelWidth(width) {
    if (!Number.isFinite(width)) return;
    ipcRenderer.send('canvas:resize', { width });
  },
  togglePin(id) {
    if (typeof id !== 'string' || !CANVAS_ID_RE.test(id)) return;
    ipcRenderer.send('canvas:pin', { id });
  },
  closeCanvas(id) {
    if (typeof id !== 'string' || !CANVAS_ID_RE.test(id)) return;
    ipcRenderer.send('canvas:close', { id });
  },
}));
