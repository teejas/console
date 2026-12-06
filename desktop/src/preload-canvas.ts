import { contextBridge, ipcRenderer } from 'electron';
import type { IpcRendererEvent } from 'electron';
import {
  CANVAS_ACTION_ID_RE,
  isValidCanvasId,
  isValidCanvasInstanceId,
  validateCanvasInteractionEvent,
  validateCanvasInteractionMeta,
  validateCanvasInteractionsMeta,
} from './canvas-security.ts';
import type {
  CanvasActionStatus,
  CanvasActionStatusValue,
  CanvasDetachedMeta,
  CanvasHostRole,
  CanvasHostUpdate,
  CanvasInteractionReceipt,
  CanvasLayoutFields,
  CanvasMeta,
  CanvasSnapshotUpdate,
} from './types.d.ts';

const ACTION_STATUSES: ReadonlySet<string> = new Set([
  'pending', 'queued', 'delivered', 'uncertain', 'applied', 'superseded', 'expired', 'canceled', 'rejected', 'unavailable',
]);

function isValidInstanceId(value: unknown): value is string | null {
  return value === null || isValidCanvasInstanceId(value);
}

function cleanActionStatusFields(payload: unknown): CanvasActionStatus | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const record = payload as Record<string, unknown>;
  if (!isValidCanvasId(record.canvasId)) return null;
  if (typeof record.status !== 'string' || !ACTION_STATUSES.has(record.status)) return null;
  const actionId = record.actionId === undefined || record.actionId === null ? null : record.actionId;
  if (actionId !== null && (typeof actionId !== 'string' || !CANVAS_ACTION_ID_RE.test(actionId))) return null;
  const instanceId = record.instanceId === undefined || record.instanceId === null ? null : record.instanceId;
  if (instanceId !== null && (typeof instanceId !== 'string' || !isValidCanvasInstanceId(instanceId.toLowerCase()))) return null;
  const eventId = record.eventId === undefined || record.eventId === null ? null : record.eventId;
  if (eventId !== null && (typeof eventId !== 'string' || !isValidCanvasInstanceId(eventId.toLowerCase()))) return null;
  const reason = record.reason === undefined || record.reason === null ? null : record.reason;
  if (reason !== null && (typeof reason !== 'string' || reason.length > 160 || /[\x00-\x1f\x7f]/.test(reason))) return null;
  return {
    canvasId: record.canvasId,
    status: record.status as CanvasActionStatusValue,
    ...(actionId === null ? {} : { actionId }),
    ...(instanceId === null ? {} : { instanceId: instanceId.toLowerCase() }),
    ...(eventId === null ? {} : { eventId: eventId.toLowerCase() }),
    ...(reason === null ? {} : { reason }),
  };
}

function cleanInteractionReceipt(payload: unknown): CanvasInteractionReceipt {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return Object.freeze({ ok: false, status: 'rejected', reason: 'invalid_receipt' });
  }
  const record = payload as Record<string, unknown>;
  const ok = record.ok === true;
  const status: CanvasActionStatusValue = typeof record.status === 'string' && ACTION_STATUSES.has(record.status)
    ? (record.status as CanvasActionStatusValue)
    : (ok ? 'queued' : 'rejected');
  const canvasId = isValidCanvasId(record.canvasId) ? record.canvasId : null;
  const actionId = typeof record.actionId === 'string' && CANVAS_ACTION_ID_RE.test(record.actionId) ? record.actionId : null;
  const instanceId = typeof record.instanceId === 'string' && isValidCanvasInstanceId(record.instanceId.toLowerCase()) ? record.instanceId.toLowerCase() : null;
  const eventId = typeof record.eventId === 'string' && isValidCanvasInstanceId(record.eventId.toLowerCase()) ? record.eventId.toLowerCase() : null;
  const reason = typeof record.reason === 'string' && record.reason.length <= 160 && !/[\x00-\x1f\x7f]/.test(record.reason) ? record.reason : null;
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

function cleanIdentity(item: Record<string, unknown>): { instanceId: string | null; revision: number } | null {
  if (!isValidInstanceId(item.instanceId)) return null;
  if (typeof item.revision !== 'number' || !Number.isSafeInteger(item.revision) || item.revision < 1) return null;
  return { instanceId: item.instanceId, revision: item.revision };
}

function cleanCanvasMeta(item: unknown): CanvasMeta | null {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  const record = item as Record<string, unknown>;
  if (!isValidCanvasId(record.id)) return null;
  if (typeof record.title !== 'string' || record.title.length > 160) return null;
  if (typeof record.pinned !== 'boolean') return null;
  if (typeof record.htmlRevision !== 'number' || !Number.isInteger(record.htmlRevision) || record.htmlRevision < 1) return null;
  if (typeof record.dataRevision !== 'number' || !Number.isInteger(record.dataRevision) || record.dataRevision < 0) return null;
  const identity = cleanIdentity(record);
  if (!identity) return null;
  const hasManifest = record.hasManifest === true;
  const pageCount = hasManifest && typeof record.pageCount === 'number' && Number.isInteger(record.pageCount) && record.pageCount >= 1 && record.pageCount <= 200
    ? record.pageCount : 0;
  const updatedAtMs = typeof record.updatedAtMs === 'number' && Number.isFinite(record.updatedAtMs) ? record.updatedAtMs : 0;
  const transferGeneration = typeof record.transferGeneration === 'number' && Number.isSafeInteger(record.transferGeneration) && record.transferGeneration >= 1
    ? record.transferGeneration : null;
  return Object.freeze({
    id: record.id,
    ...identity,
    title: record.title,
    pinned: record.pinned,
    htmlRevision: record.htmlRevision,
    dataRevision: record.dataRevision,
    data: record.data === undefined ? null : record.data,
    hasManifest: hasManifest && pageCount > 0,
    pageCount,
    interactions: validateCanvasInteractionsMeta(record.interactions),
    pendingActionStatus: record.pendingActionStatus ? cleanActionStatusFields(record.pendingActionStatus) : null,
    updatedAtMs,
    moving: record.moving === true,
    preparing: record.preparing === true,
    transferGeneration,
  });
}

function cleanDetachedMeta(item: unknown): CanvasDetachedMeta | null {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  const record = item as Record<string, unknown>;
  if (!isValidCanvasId(record.id)) return null;
  if (!isValidInstanceId(record.instanceId)) return null;
  if (typeof record.title !== 'string' || record.title.length > 160) return null;
  if (typeof record.pinned !== 'boolean') return null;
  return Object.freeze({
    id: record.id,
    instanceId: record.instanceId,
    title: record.title,
    pinned: record.pinned,
    moving: record.moving === true,
  });
}

function cleanLayout(payload: Record<string, unknown>): CanvasLayoutFields | null {
  if (typeof payload.panelWidth !== 'number' || !Number.isSafeInteger(payload.panelWidth) || payload.panelWidth < 0
      || typeof payload.windowWidth !== 'number' || !Number.isSafeInteger(payload.windowWidth) || payload.windowWidth < 0
      || typeof payload.fullScreen !== 'boolean' || typeof payload.dragging !== 'boolean') return null;
  return {
    panelWidth: payload.panelWidth,
    windowWidth: payload.windowWidth,
    fullScreen: payload.fullScreen,
    dragging: payload.dragging,
  };
}

function cleanSnapshot(payload: unknown): CanvasSnapshotUpdate | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const record = payload as Record<string, unknown>;
  if (!Array.isArray(record.canvases) || typeof record.collapsed !== 'boolean') return null;
  const hostRole: CanvasHostRole = record.hostRole === 'detached' ? 'detached' : 'attached';
  const canvases: CanvasMeta[] = [];
  for (const item of record.canvases) {
    const clean = cleanCanvasMeta(item);
    if (clean) canvases.push(clean);
  }
  const detached: CanvasDetachedMeta[] = [];
  if (Array.isArray(record.detached)) {
    for (const item of record.detached) {
      const clean = cleanDetachedMeta(item);
      if (clean) detached.push(clean);
    }
  }
  const activeId = isValidCanvasId(record.activeId) ? record.activeId : null;
  const rawNav = record.navigation;
  const navigation = rawNav && typeof rawNav === 'object' && (rawNav as Record<string, unknown>).type === 'navigate'
    ? cleanUpdate(rawNav) : null;
  return Object.freeze({
    type: 'snapshot',
    hostRole,
    canvases: Object.freeze(canvases),
    detached: Object.freeze(detached),
    activeId,
    ...(record.selectActive === true ? { selectActive: true as const } : {}),
    ...(record.crashed === true ? { crashed: true as const } : {}),
    collapsed: record.collapsed,
    ...(navigation?.type === 'navigate' ? { navigation } : {}),
    ...cleanLayout(record),
  });
}

function cleanUpdate(payload: unknown): CanvasHostUpdate | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const record = payload as Record<string, unknown>;
  if (record.type === 'snapshot') return cleanSnapshot(record);
  if (record.type === 'layout') {
    const layout = cleanLayout(record);
    return layout ? Object.freeze({ type: 'layout' as const, ...layout }) : null;
  }
  if (record.type === 'drag-ended') {
    return typeof record.dragId === 'number' && Number.isSafeInteger(record.dragId) && record.dragId > 0
      ? Object.freeze({ type: 'drag-ended' as const, dragId: record.dragId }) : null;
  }
  if (record.type === 'navigate') {
    if (Object.keys(record).some(key => !['type', 'id', 'htmlRevision', 'page', 'navSeq'].includes(key))) return null;
    if (!isValidCanvasId(record.id)
        || typeof record.htmlRevision !== 'number' || !Number.isSafeInteger(record.htmlRevision) || record.htmlRevision < 1
        || typeof record.page !== 'number' || !Number.isSafeInteger(record.page) || record.page < 1 || record.page > 200
        || typeof record.navSeq !== 'number' || !Number.isSafeInteger(record.navSeq) || record.navSeq < 1) return null;
    return Object.freeze({
      type: 'navigate' as const,
      id: record.id,
      htmlRevision: record.htmlRevision,
      page: record.page,
      navSeq: record.navSeq,
    });
  }
  if (record.type === 'set-data') {
    const identity = cleanIdentity(record);
    if (!identity) return null;
    if (!isValidCanvasId(record.id)) return null;
    if (typeof record.dataRevision !== 'number' || !Number.isInteger(record.dataRevision) || record.dataRevision < 0) return null;
    return Object.freeze({
      type: 'set-data' as const,
      id: record.id,
      ...identity,
      data: record.data === undefined ? null : record.data,
      dataRevision: record.dataRevision,
    });
  }
  if (record.type === 'recover-frame') {
    if (!isValidCanvasId(record.id)) return null;
    return Object.freeze({
      type: 'recover-frame' as const,
      id: record.id,
    });
  }
  if (record.type === 'prepare-attach') {
    if (Object.keys(record).some(key => !['type', 'canvas', 'transferGeneration'].includes(key))) return null;
    if (typeof record.transferGeneration !== 'number' || !Number.isSafeInteger(record.transferGeneration) || record.transferGeneration < 1) return null;
    const canvas = cleanCanvasMeta(record.canvas);
    if (!canvas) return null;
    return Object.freeze({
      type: 'prepare-attach' as const,
      canvas,
      transferGeneration: record.transferGeneration,
    });
  }
  if (record.type === 'cancel-prepare') {
    if (Object.keys(record).some(key => !['type', 'id', 'transferGeneration'].includes(key))) return null;
    if (!isValidCanvasId(record.id)) return null;
    if (typeof record.transferGeneration !== 'number' || !Number.isSafeInteger(record.transferGeneration) || record.transferGeneration < 1) return null;
    return Object.freeze({
      type: 'cancel-prepare' as const,
      id: record.id,
      transferGeneration: record.transferGeneration,
    });
  }
  if (record.type === 'action-status') {
    if (Object.keys(record).some(key => !['type', 'actionId', 'canvasId', 'instanceId', 'eventId', 'status', 'reason'].includes(key))) return null;
    const fields = cleanActionStatusFields(record);
    if (!fields) return null;
    return Object.freeze({ type: 'action-status' as const, ...fields });
  }
  return null;
}

contextBridge.exposeInMainWorld('consoleCanvasHost', Object.freeze({
  getSnapshot(): Promise<CanvasSnapshotUpdate | null> {
    return ipcRenderer.invoke('canvas:snapshot').then(cleanSnapshot);
  },
  onCanvasUpdate(callback: (update: CanvasHostUpdate) => void): () => void {
    if (typeof callback !== 'function') throw new TypeError('Canvas update callback required');
    const listener = (_event: IpcRendererEvent, payload: unknown): void => {
      const update = cleanUpdate(payload);
      if (!update) return;
      try { callback(update); } catch {}
    };
    ipcRenderer.on('canvas:update', listener);
    return () => ipcRenderer.removeListener('canvas:update', listener);
  },
  setCollapsed(collapsed: unknown): void {
    if (typeof collapsed !== 'boolean') return;
    ipcRenderer.send('canvas:collapse', { collapsed });
  },
  setPanelWidth(width: unknown, options: Record<string, unknown> = {}): void {
    if (typeof width !== 'number' || !Number.isFinite(width)) return;
    if (options.dragId !== undefined && (typeof options.dragId !== 'number' || !Number.isSafeInteger(options.dragId) || options.dragId < 1)) return;
    if (options.dragging !== undefined && typeof options.dragging !== 'boolean') return;
    if (options.dragging === true && options.dragId === undefined) return;
    if (options.toggleFullScreen !== undefined && typeof options.toggleFullScreen !== 'boolean') return;
    ipcRenderer.send('canvas:resize', {
      width,
      ...(options.dragId === undefined ? {} : { dragId: options.dragId }),
      ...(options.dragging === undefined ? {} : { dragging: options.dragging }),
      ...(options.toggleFullScreen === undefined ? {} : { toggleFullScreen: options.toggleFullScreen }),
    });
  },
  togglePin(id: unknown): void {
    if (!isValidCanvasId(id)) return;
    ipcRenderer.send('canvas:pin', { id });
  },
  closeCanvas(id: unknown): void {
    if (!isValidCanvasId(id)) return;
    ipcRenderer.send('canvas:close', { id });
  },
  detachCanvas(id: unknown): void {
    if (!isValidCanvasId(id)) return;
    ipcRenderer.send('canvas:detach', { id });
  },
  reattachCanvas(id: unknown): void {
    if (!isValidCanvasId(id)) return;
    ipcRenderer.send('canvas:reattach', { id });
  },
  focusCanvas(id: unknown): void {
    if (!isValidCanvasId(id)) return;
    ipcRenderer.send('canvas:focus', { id });
  },
  retryCanvas(id: unknown): void {
    if (!isValidCanvasId(id)) return;
    ipcRenderer.send('canvas:retry', { id });
  },
  submitInteraction(event: unknown, meta: unknown = undefined): Promise<CanvasInteractionReceipt> {
    const clean = validateCanvasInteractionEvent(event);
    if (!clean) {
      return Promise.resolve(Object.freeze({ ok: false, status: 'rejected' as const, reason: 'invalid_interaction' }));
    }
    const cleanMeta = validateCanvasInteractionMeta(meta);
    return ipcRenderer.invoke('canvas:interaction', clean, cleanMeta).then(cleanInteractionReceipt, () =>
      Object.freeze({ ok: false, status: 'uncertain' as const, reason: 'interaction_failed' }));
  },
  reportTransferReady(payload: unknown): void {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
    const record = payload as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (key !== 'id' && key !== 'instanceId' && key !== 'htmlRevision' && key !== 'transferGeneration') return;
    }
    if (!isValidCanvasId(record.id)) return;
    if (!isValidInstanceId(record.instanceId)) return;
    if (typeof record.htmlRevision !== 'number' || !Number.isSafeInteger(record.htmlRevision) || record.htmlRevision < 1) return;
    if (typeof record.transferGeneration !== 'number' || !Number.isSafeInteger(record.transferGeneration) || record.transferGeneration < 1) return;
    ipcRenderer.send('canvas:transfer-ready', {
      id: record.id,
      instanceId: record.instanceId,
      htmlRevision: record.htmlRevision,
      transferGeneration: record.transferGeneration,
    });
  },
  reportState(state: unknown): void {
    if (!state || typeof state !== 'object' || Array.isArray(state)) return;
    const record = state as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (key !== 'id' && key !== 'htmlRevision' && key !== 'page' && key !== 'navSeq' && key !== 'autoNarrate') return;
    }
    const autoNarrate = record.autoNarrate === undefined ? false : record.autoNarrate;
    if (typeof autoNarrate !== 'boolean') return;
    if (record.id === null) {
      if ((record.htmlRevision !== undefined && record.htmlRevision !== null)
          || (record.page !== undefined && record.page !== null)
          || (record.navSeq !== undefined && record.navSeq !== null)) return;
      ipcRenderer.send('canvas:state', { id: null, htmlRevision: null, page: null, navSeq: null, autoNarrate: false });
      return;
    }
    if (!isValidCanvasId(record.id)) return;
    if (typeof record.htmlRevision !== 'number' || !Number.isSafeInteger(record.htmlRevision) || record.htmlRevision < 1) return;
    const page = record.page === undefined ? null : record.page;
    if (page !== null && (typeof page !== 'number' || !Number.isSafeInteger(page) || page < 1 || page > 200)) return;
    const navSeq = record.navSeq === undefined ? null : record.navSeq;
    if (navSeq !== null && (typeof navSeq !== 'number' || !Number.isSafeInteger(navSeq) || navSeq < 0)) return;
    ipcRenderer.send('canvas:state', { id: record.id, htmlRevision: record.htmlRevision, page, navSeq, autoNarrate });
  },
}));
