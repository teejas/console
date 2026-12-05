'use strict';
const { contextBridge, ipcRenderer } = require('electron');

const CANVAS_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const INSTANCE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ACTION_ID_RE = /^ca_[a-f0-9-]{8,64}$/;
const GAME_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const SQUARE_RE = /^[a-h][1-8]$/;
const INTERACTION_TYPES = new Set(['chess.move']);
const INTERACTION_MODES = new Set(['single_pending']);
const INTERACTION_KEYS = new Set(['v', 'type', 'eventId', 'gameId', 'ply', 'baseDataRevision', 'from', 'to', 'promotion']);
const PROMOTIONS = new Set([null, 'q', 'r', 'b', 'n']);
const ACTION_STATUSES = new Set(['pending', 'queued', 'delivered', 'uncertain', 'applied', 'superseded', 'expired', 'canceled', 'rejected', 'unavailable']);

function isValidInstanceId(value) {
  return value === null || (typeof value === 'string' && INSTANCE_ID_RE.test(value));
}

function cleanInteractions(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.enabled !== true || !Array.isArray(raw.allowedTypes) || raw.allowedTypes.length === 0 || raw.allowedTypes.length > 8) return null;
  const seen = new Set();
  const allowedTypes = [];
  for (const type of raw.allowedTypes) {
    if (typeof type !== 'string' || !INTERACTION_TYPES.has(type) || seen.has(type)) return null;
    seen.add(type);
    allowedTypes.push(type);
  }
  const mode = raw.mode === undefined ? 'single_pending' : raw.mode;
  if (typeof mode !== 'string' || !INTERACTION_MODES.has(mode)) return null;
  return Object.freeze({ enabled: true, allowedTypes: Object.freeze(allowedTypes), mode });
}

function cleanInteractionEvent(event) {
  if (!event || typeof event !== 'object' || Array.isArray(event)) return null;
  const keys = Object.keys(event);
  if (keys.length !== INTERACTION_KEYS.size || keys.some(key => !INTERACTION_KEYS.has(key))) return null;
  if (event.v !== 1 || typeof event.type !== 'string' || !INTERACTION_TYPES.has(event.type)) return null;
  if (typeof event.eventId !== 'string' || !INSTANCE_ID_RE.test(event.eventId.toLowerCase())) return null;
  if (typeof event.gameId !== 'string' || !GAME_ID_RE.test(event.gameId)) return null;
  if (!Number.isSafeInteger(event.ply) || event.ply < 0) return null;
  if (!Number.isSafeInteger(event.baseDataRevision) || event.baseDataRevision < 0) return null;
  if (typeof event.from !== 'string' || !SQUARE_RE.test(event.from)
      || typeof event.to !== 'string' || !SQUARE_RE.test(event.to)
      || event.from === event.to) return null;
  if (!PROMOTIONS.has(event.promotion)) return null;
  return Object.freeze({
    v: 1,
    type: event.type,
    eventId: event.eventId.toLowerCase(),
    gameId: event.gameId,
    ply: event.ply,
    baseDataRevision: event.baseDataRevision,
    from: event.from,
    to: event.to,
    promotion: event.promotion,
  });
}

function cleanInteractionMeta(meta) {
  if (meta === undefined || meta === null) return null;
  if (typeof meta !== 'object' || Array.isArray(meta)) return null;
  for (const key of Object.keys(meta)) {
    if (key !== 'htmlRevision' && key !== 'instanceId') return null;
  }
  const htmlRevision = meta.htmlRevision === undefined ? null : meta.htmlRevision;
  if (htmlRevision !== null && (!Number.isSafeInteger(htmlRevision) || htmlRevision < 1)) return null;
  const instanceId = meta.instanceId === undefined || meta.instanceId === null ? null : meta.instanceId;
  if (instanceId !== null && (typeof instanceId !== 'string' || !INSTANCE_ID_RE.test(instanceId.toLowerCase()))) return null;
  return Object.freeze({
    ...(htmlRevision === null ? {} : { htmlRevision }),
    ...(instanceId === null ? {} : { instanceId: instanceId.toLowerCase() }),
  });
}

function cleanActionStatusFields(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  if (typeof payload.canvasId !== 'string' || !CANVAS_ID_RE.test(payload.canvasId)) return null;
  if (typeof payload.status !== 'string' || !ACTION_STATUSES.has(payload.status)) return null;
  const actionId = payload.actionId === undefined || payload.actionId === null ? null : payload.actionId;
  if (actionId !== null && (typeof actionId !== 'string' || !ACTION_ID_RE.test(actionId))) return null;
  const instanceId = payload.instanceId === undefined || payload.instanceId === null ? null : payload.instanceId;
  if (instanceId !== null && (typeof instanceId !== 'string' || !INSTANCE_ID_RE.test(instanceId.toLowerCase()))) return null;
  const eventId = payload.eventId === undefined || payload.eventId === null ? null : payload.eventId;
  if (eventId !== null && (typeof eventId !== 'string' || !INSTANCE_ID_RE.test(eventId.toLowerCase()))) return null;
  const reason = payload.reason === undefined || payload.reason === null ? null : payload.reason;
  if (reason !== null && (typeof reason !== 'string' || reason.length > 160 || /[\x00-\x1f\x7f]/.test(reason))) return null;
  return {
    canvasId: payload.canvasId,
    status: payload.status,
    ...(actionId === null ? {} : { actionId }),
    ...(instanceId === null ? {} : { instanceId: instanceId.toLowerCase() }),
    ...(eventId === null ? {} : { eventId: eventId.toLowerCase() }),
    ...(reason === null ? {} : { reason }),
  };
}

function cleanInteractionReceipt(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return Object.freeze({ ok: false, status: 'rejected', reason: 'invalid_receipt' });
  }
  const ok = payload.ok === true;
  const status = typeof payload.status === 'string' && ACTION_STATUSES.has(payload.status) ? payload.status : (ok ? 'queued' : 'rejected');
  const canvasId = typeof payload.canvasId === 'string' && CANVAS_ID_RE.test(payload.canvasId) ? payload.canvasId : null;
  const actionId = typeof payload.actionId === 'string' && ACTION_ID_RE.test(payload.actionId) ? payload.actionId : null;
  const instanceId = typeof payload.instanceId === 'string' && INSTANCE_ID_RE.test(payload.instanceId.toLowerCase()) ? payload.instanceId.toLowerCase() : null;
  const eventId = typeof payload.eventId === 'string' && INSTANCE_ID_RE.test(payload.eventId.toLowerCase()) ? payload.eventId.toLowerCase() : null;
  const reason = typeof payload.reason === 'string' && payload.reason.length <= 160 && !/[\x00-\x1f\x7f]/.test(payload.reason) ? payload.reason : null;
  return Object.freeze({
    ok,
    status,
    ...(canvasId ? { canvasId } : {}),
    ...(actionId ? { actionId } : {}),
    ...(instanceId ? { instanceId } : {}),
    ...(eventId ? { eventId } : {}),
    ...(reason ? { reason } : {}),
  });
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
    interactions: cleanInteractions(item.interactions),
    pendingActionStatus: item.pendingActionStatus ? cleanActionStatusFields(item.pendingActionStatus) : null,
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
  if (payload.type === 'action-status') {
    if (Object.keys(payload).some(key => !['type', 'actionId', 'canvasId', 'instanceId', 'eventId', 'status', 'reason'].includes(key))) return null;
    const fields = cleanActionStatusFields(payload);
    if (!fields) return null;
    return Object.freeze({ type: 'action-status', ...fields });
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
  submitInteraction(event, meta = undefined) {
    const clean = cleanInteractionEvent(event);
    if (!clean) {
      return Promise.resolve(Object.freeze({ ok: false, status: 'rejected', reason: 'invalid_interaction' }));
    }
    const cleanMeta = cleanInteractionMeta(meta);
    return ipcRenderer.invoke('canvas:interaction', clean, cleanMeta).then(cleanInteractionReceipt, () =>
      Object.freeze({ ok: false, status: 'uncertain', reason: 'interaction_failed' }));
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
