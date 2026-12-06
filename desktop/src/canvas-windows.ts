import {
  CANVAS_HOST_URL,
  installCanvasViewGuards,
  isTrustedCanvasIpc,
  isValidCanvasId,
  isValidCanvasInstanceId,
  parseCanvasFrameUrl,
} from './canvas-security.ts';
import { CANVAS_NAVIGATION_TIMEOUT_MS, validateCanvasStatePayload } from './canvas-view.ts';
import type {
  CanvasControllerSnapshot,
  CanvasHostWebContents,
  CanvasNavigatePayload,
  CanvasRecord,
  CanvasRegisteredHost,
  CanvasSessionLike,
  CanvasSnapshotItem,
  CanvasTransferDirection,
  CanvasTransferResult,
  CanvasWebContentsViewLike,
  CanvasWindowGeometryEntry,
  CanvasWindowManager,
  CanvasWindowManagerOptions,
  DetachedInitialBounds,
  DetachedPreferredGeometry,
  DetachedWindowLike,
  DetachedWindowOptions,
  DisplayLike,
  PreventableEvent,
  RectBounds,
  ScreenLike,
  TimerHandle,
} from './types.d.ts';

export const DEFAULT_DETACHED_WIDTH = 640;
export const DEFAULT_DETACHED_HEIGHT = 700;
export const MIN_DETACHED_WIDTH = 360;
export const MIN_DETACHED_HEIGHT = 360;
export const CANVAS_TRANSFER_TIMEOUT_MS = 3000;
export const DETACHED_CRASH_WINDOW_MS = 30_000;
export const MAX_DETACHED_CRASH_RECOVERIES = 3;
export const GEOMETRY_SAVE_DEBOUNCE_MS = 400;

interface ValidDisplay extends DisplayLike {
  workArea: RectBounds;
}

interface DetachedShell<
  TTimer,
  TWindow extends DetachedWindowLike = DetachedWindowLike,
  TView extends CanvasWebContentsViewLike = CanvasWebContentsViewLike,
> {
  canvasId: string;
  window: TWindow;
  view: TView | null;
  webContents: CanvasHostWebContents | null;
  unregisterHost: () => void;
  windowListeners: Array<[string, (...args: unknown[]) => void]>;
  closingProgrammatically: boolean;
  committed: boolean;
  transferGeneration: number | null;
  destroyed: boolean;
  applyingClamp: boolean;
  preferredGeometry: DetachedPreferredGeometry | null;
  restoreMaximized: boolean;
  geometryDirty: boolean;
  geometryTimer: TTimer | undefined;
  crashTimestamps: number[];
  fallbackCrashCount: number;
  recoveryTimer: TTimer | undefined;
  crashedFallback: boolean;
  pendingNavigation: CanvasNavigatePayload | null;
  navigationTimer: TTimer | undefined;
}

interface ActiveTransfer<TTimer> {
  generation: number;
  direction: CanvasTransferDirection;
  timer: TTimer | undefined;
  resolve: (result: CanvasTransferResult) => void;
  promise: Promise<CanvasTransferResult>;
}

function unrefTimer(handle: unknown): void {
  if (handle && typeof handle === 'object' && 'unref' in handle && typeof handle.unref === 'function') {
    handle.unref();
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function isValidWorkArea(workArea: RectBounds | null | undefined): workArea is RectBounds {
  return !!workArea && Number.isFinite(workArea.x) && Number.isFinite(workArea.y)
    && Number.isFinite(workArea.width) && Number.isFinite(workArea.height)
    && workArea.width > 0 && workArea.height > 0;
}

export function clampDetachedBounds(bounds: Partial<RectBounds> | null | undefined, workArea: RectBounds | null | undefined): RectBounds {
  if (!isValidWorkArea(workArea)) {
    return {
      x: typeof bounds?.x === 'number' && Number.isFinite(bounds.x) ? Math.round(bounds.x) : 0,
      y: typeof bounds?.y === 'number' && Number.isFinite(bounds.y) ? Math.round(bounds.y) : 0,
      width: typeof bounds?.width === 'number' && Number.isFinite(bounds.width) ? Math.max(MIN_DETACHED_WIDTH, Math.round(bounds.width)) : DEFAULT_DETACHED_WIDTH,
      height: typeof bounds?.height === 'number' && Number.isFinite(bounds.height) ? Math.max(MIN_DETACHED_HEIGHT, Math.round(bounds.height)) : DEFAULT_DETACHED_HEIGHT,
    };
  }
  const areaX = Math.floor(workArea.x);
  const areaY = Math.floor(workArea.y);
  const areaW = Math.max(1, Math.floor(workArea.width));
  const areaH = Math.max(1, Math.floor(workArea.height));
  const minW = Math.min(MIN_DETACHED_WIDTH, areaW);
  const minH = Math.min(MIN_DETACHED_HEIGHT, areaH);
  const reqW = typeof bounds?.width === 'number' && Number.isFinite(bounds.width) ? Math.round(bounds.width) : DEFAULT_DETACHED_WIDTH;
  const reqH = typeof bounds?.height === 'number' && Number.isFinite(bounds.height) ? Math.round(bounds.height) : DEFAULT_DETACHED_HEIGHT;
  const width = Math.min(areaW, Math.max(minW, reqW));
  const height = Math.min(areaH, Math.max(minH, reqH));
  const maxX = areaX + Math.max(0, areaW - width);
  const maxY = areaY + Math.max(0, areaH - height);
  const reqX = typeof bounds?.x === 'number' && Number.isFinite(bounds.x) ? Math.round(bounds.x) : Math.round(areaX + (areaW - width) / 2);
  const reqY = typeof bounds?.y === 'number' && Number.isFinite(bounds.y) ? Math.round(bounds.y) : Math.round(areaY + (areaH - height) / 2);
  return {
    x: Math.min(maxX, Math.max(areaX, reqX)),
    y: Math.min(maxY, Math.max(areaY, reqY)),
    width,
    height,
  };
}

function overlapArea(a: RectBounds, b: RectBounds): number {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.width, b.x + b.width);
  const y2 = Math.min(a.y + a.height, b.y + b.height);
  return x2 > x1 && y2 > y1 ? (x2 - x1) * (y2 - y1) : 0;
}

function centerDistanceSq(a: RectBounds, b: RectBounds): number {
  const ax = a.x + a.width / 2;
  const ay = a.y + a.height / 2;
  const bx = b.x + b.width / 2;
  const by = b.y + b.height / 2;
  return (ax - bx) ** 2 + (ay - by) ** 2;
}

type DisplayLookupScreen = Pick<ScreenLike, 'getAllDisplays' | 'getDisplayMatching' | 'getPrimaryDisplay'>;

export function resolveTargetDisplay({
  screen = null,
  savedDisplayId = null,
  bounds = null,
  parentWindow = null,
}: {
  screen?: DisplayLookupScreen | null;
  savedDisplayId?: number | null;
  bounds?: RectBounds | null;
  parentWindow?: DetachedWindowLike | null;
} = {}): ValidDisplay | null {
  if (!screen) return null;
  let allDisplays: ValidDisplay[] | null = null;
  try {
    const raw = screen.getAllDisplays?.();
    if (Array.isArray(raw)) {
      allDisplays = raw.filter((display): display is ValidDisplay => isValidWorkArea(display?.workArea));
    }
  } catch {}
  if (allDisplays && allDisplays.length > 0) {
    if (savedDisplayId !== null && savedDisplayId !== undefined) {
      const exact = allDisplays.find(display => display.id === savedDisplayId);
      if (exact) return exact;
    }
    if (bounds && Number.isFinite(bounds.x) && Number.isFinite(bounds.y)
        && Number.isFinite(bounds.width) && Number.isFinite(bounds.height)) {
      let bestOverlap: ValidDisplay | null = null;
      let bestArea = 0;
      for (const display of allDisplays) {
        const area = overlapArea(bounds, display.workArea);
        if (area > bestArea) { bestArea = area; bestOverlap = display; }
      }
      if (bestOverlap) return bestOverlap;
      let nearest = allDisplays[0];
      let bestDist = centerDistanceSq(bounds, nearest.workArea);
      for (let i = 1; i < allDisplays.length; i++) {
        const dist = centerDistanceSq(bounds, allDisplays[i].workArea);
        if (dist < bestDist) { bestDist = dist; nearest = allDisplays[i]; }
      }
      return nearest;
    }
  }
  try {
    if (parentWindow && !parentWindow.isDestroyed?.() && typeof parentWindow.getBounds === 'function') {
      const match = screen.getDisplayMatching?.(parentWindow.getBounds());
      if (match && isValidWorkArea(match.workArea)) return { ...match, workArea: match.workArea };
    }
    const primary = screen.getPrimaryDisplay?.();
    if (primary && isValidWorkArea(primary.workArea)) return { ...primary, workArea: primary.workArea };
  } catch {}
  return allDisplays?.[0] ?? null;
}

export function computeDetachedInitialBounds({
  parentWindow = null,
  screen = null,
  savedGeometry = null,
  offsetIndex = 0,
}: {
  parentWindow?: DetachedWindowLike | null;
  screen?: DisplayLookupScreen | null;
  savedGeometry?: CanvasWindowGeometryEntry | DetachedPreferredGeometry | null;
  offsetIndex?: number;
} = {}): DetachedInitialBounds {
  let parentBounds: RectBounds | null = null;
  try {
    if (parentWindow && !parentWindow.isDestroyed?.() && typeof parentWindow.getBounds === 'function') {
      parentBounds = parentWindow.getBounds();
    }
  } catch {}

  if (savedGeometry) {
    const targetDisplay = resolveTargetDisplay({
      screen,
      savedDisplayId: savedGeometry.displayId ?? null,
      bounds: savedGeometry,
      parentWindow,
    });
    const clamped = targetDisplay?.workArea
      ? clampDetachedBounds(savedGeometry, targetDisplay.workArea)
      : { x: savedGeometry.x, y: savedGeometry.y, width: savedGeometry.width, height: savedGeometry.height };
    const displayId = typeof targetDisplay?.id === 'number' && Number.isSafeInteger(targetDisplay.id)
      ? targetDisplay.id
      : (savedGeometry.displayId ?? null);
    return {
      ...clamped,
      displayId,
      maximized: savedGeometry.maximized === true,
      preferred: {
        x: savedGeometry.x,
        y: savedGeometry.y,
        width: savedGeometry.width,
        height: savedGeometry.height,
        displayId: savedGeometry.displayId ?? null,
        maximized: savedGeometry.maximized === true,
      },
    };
  }

  const targetDisplay = resolveTargetDisplay({ screen, parentWindow });
  const workArea = targetDisplay?.workArea || null;
  if (!isValidWorkArea(workArea)) {
    return { width: DEFAULT_DETACHED_WIDTH, height: DEFAULT_DETACHED_HEIGHT };
  }
  const width = Math.min(DEFAULT_DETACHED_WIDTH, Math.max(1, Math.floor(workArea.width)));
  const height = Math.min(DEFAULT_DETACHED_HEIGHT, Math.max(1, Math.floor(workArea.height)));
  const step = (offsetIndex % 6) * 24;
  const preferredX = parentBounds && Number.isFinite(parentBounds.x)
    ? Math.round(parentBounds.x + 36 + step)
    : Math.round(workArea.x + (workArea.width - width) / 2 + step);
  const preferredY = parentBounds && Number.isFinite(parentBounds.y)
    ? Math.round(parentBounds.y + 36 + step)
    : Math.round(workArea.y + (workArea.height - height) / 2 + step);
  const clamped = clampDetachedBounds({ x: preferredX, y: preferredY, width, height }, workArea);
  const displayId = typeof targetDisplay?.id === 'number' && Number.isSafeInteger(targetDisplay.id)
    ? targetDisplay.id
    : null;
  return {
    ...clamped,
    displayId,
    maximized: false,
    preferred: { ...clamped, displayId, maximized: false },
  };
}

function stripHtml(record: CanvasRecord): Omit<CanvasRecord, 'html'> {
  const { html: _html, ...rest } = record;
  return rest;
}

function getWindowDimensions(win: DetachedWindowLike | null | undefined): { width: number; height: number } {
  const bounds = win?.getContentBounds?.() || win?.getBounds?.() || { width: DEFAULT_DETACHED_WIDTH, height: DEFAULT_DETACHED_HEIGHT };
  return {
    width: Number.isFinite(bounds.width) ? Math.max(0, Math.floor(bounds.width)) : DEFAULT_DETACHED_WIDTH,
    height: Number.isFinite(bounds.height) ? Math.max(0, Math.floor(bounds.height)) : DEFAULT_DETACHED_HEIGHT,
  };
}

function sendHostUpdate(wc: CanvasHostWebContents | null | undefined, payload: unknown): boolean {
  if (!wc || wc.isDestroyed?.() || wc.getURL?.() !== CANVAS_HOST_URL) return false;
  wc.send('canvas:update', payload);
  return true;
}

export function createCanvasWindowManager<
  TTimer = TimerHandle,
  TWindow extends DetachedWindowLike = DetachedWindowLike,
  TView extends CanvasWebContentsViewLike = CanvasWebContentsViewLike,
  TSession extends CanvasSessionLike = CanvasSessionLike,
>({
  manager,
  parentWindow = null,
  BaseWindowClass,
  WebContentsViewClass,
  screen = null,
  powerMonitor = null,
  preloadPath,
  transferTimeoutMs = CANVAS_TRANSFER_TIMEOUT_MS,
  crashWindowMs = DETACHED_CRASH_WINDOW_MS,
  maxCrashRecoveries = MAX_DETACHED_CRASH_RECOVERIES,
  geometrySaveDebounceMs = GEOMETRY_SAVE_DEBOUNCE_MS,
  getSavedGeometry = null,
  onSaveGeometry = null,
  onWindowsChange = null,
  createWindow = null,
  onRevealAttached = null,
  onLog = _entry => {},
  onClientEvent = _errorClass => {},
  now = Date.now,
  setTimer = setTimeout as unknown as (fn: () => void, ms: number) => TTimer,
  clearTimer = clearTimeout as unknown as (timer: TTimer | undefined) => void,
}: CanvasWindowManagerOptions<TTimer, TWindow, TView, TSession>): CanvasWindowManager<TWindow, TView> {
  const shells = new Map<string, DetachedShell<TTimer, TWindow, TView>>();
  const activeTransfers = new Map<string, ActiveTransfer<TTimer>>();
  const subframeRecoveries = new Map<string, number>();
  let destroyed = false;

  function resolvePinned(id: string, fallback: boolean): boolean {
    const match = manager.visibleCanvases().find(item => item.id === id);
    return match ? match.pinned : fallback;
  }

  function isShellEligible(shell: DetachedShell<TTimer, TWindow, TView> | null | undefined): boolean {
    if (!shell || shell.destroyed || !shell.committed || shell.crashedFallback) return false;
    const win = shell.window;
    if (!win || win.isDestroyed?.() || win.isMinimized?.()) return false;
    if (typeof win.isVisible === 'function' && win.isVisible() === false) return false;
    return manager.isOwner(shell.webContents, shell.canvasId);
  }

  function clearShellPendingNavigation(shell: DetachedShell<TTimer, TWindow, TView> | null | undefined): void {
    if (!shell) return;
    clearTimer(shell.navigationTimer);
    shell.navigationTimer = undefined;
    shell.pendingNavigation = null;
  }

  function flushGeometrySave(shell: DetachedShell<TTimer, TWindow, TView> | null | undefined): void {
    if (!shell || !shell.geometryDirty) return;
    clearTimer(shell.geometryTimer);
    shell.geometryTimer = undefined;
    shell.geometryDirty = false;
    if (!shell.preferredGeometry || typeof onSaveGeometry !== 'function') return;
    const { x, y, width, height, displayId, maximized } = shell.preferredGeometry;
    if (![x, y, width, height].every(Number.isFinite)) return;
    try {
      onSaveGeometry({
        id: shell.canvasId,
        bounds: { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) },
        displayId: typeof displayId === 'number' && Number.isSafeInteger(displayId) ? displayId : null,
        maximized: Boolean(maximized),
      });
    } catch {}
  }

  function scheduleGeometrySave(shell: DetachedShell<TTimer, TWindow, TView> | null | undefined): void {
    if (!shell || shell.destroyed || !shell.committed || typeof onSaveGeometry !== 'function') return;
    shell.geometryDirty = true;
    clearTimer(shell.geometryTimer);
    shell.geometryTimer = setTimer(() => {
      shell.geometryTimer = undefined;
      flushGeometrySave(shell);
    }, geometrySaveDebounceMs);
    unrefTimer(shell.geometryTimer);
  }

  function shellSnapshotPayload(shell: DetachedShell<TTimer, TWindow, TView>): CanvasControllerSnapshot {
    const record = manager.getRecord(shell.canvasId);
    const presentation = manager.getPresentation(shell.canvasId);
    const bounds = getWindowDimensions(shell.window);
    const preparing = !shell.committed && presentation?.transfer?.generation === shell.transferGeneration
      && manager.isTransferTarget(shell.webContents, shell.canvasId);
    const owned = shell.committed && manager.isOwner(shell.webContents, shell.canvasId);
    const list: CanvasSnapshotItem[] = record && (owned || preparing) ? [{
      ...stripHtml(record),
      pinned: resolvePinned(shell.canvasId, record.pinned),
      moving: owned && Boolean(presentation?.transfer),
      preparing,
      transferGeneration: preparing ? shell.transferGeneration : null,
      pendingActionStatus: manager.getActionStatus?.(shell.canvasId) ?? null,
    }] : [];
    const nav = shell.pendingNavigation && record && shell.pendingNavigation.htmlRevision === record.htmlRevision
      ? { navigation: { type: 'navigate' as const, ...shell.pendingNavigation } } : {};
    return {
      type: 'snapshot',
      hostRole: 'detached',
      canvases: list,
      detached: [],
      activeId: list[0]?.id ?? null,
      collapsed: false,
      crashed: Boolean(shell.crashedFallback),
      panelWidth: bounds.width,
      preferredWidth: bounds.width,
      fullScreen: false,
      windowWidth: bounds.width,
      dragging: false,
      ...nav,
    };
  }

  function publishShellSnapshot(shell: DetachedShell<TTimer, TWindow, TView> | null | undefined): boolean {
    if (!shell || shell.destroyed) return false;
    return sendHostUpdate(shell.webContents, shellSnapshotPayload(shell));
  }

  function clearSubframeRecoveriesFor(id: string): void {
    const prefix = `${id}:`;
    for (const key of [...subframeRecoveries.keys()]) {
      if (key.startsWith(prefix)) subframeRecoveries.delete(key);
    }
  }

  function detachShellView(shell: DetachedShell<TTimer, TWindow, TView> | null | undefined): void {
    if (!shell?.view) return;
    const oldView = shell.view;
    const oldWc = shell.webContents;
    shell.unregisterHost();
    shell.unregisterHost = () => {};
    shell.view = null;
    shell.webContents = null;
    try {
      if (shell.window && !shell.window.isDestroyed?.()) {
        shell.window.contentView?.removeChildView?.(oldView);
      }
    } catch {}
    try {
      if (oldWc && !oldWc.isDestroyed?.()) oldWc.close?.();
    } catch {}
  }

  function destroyShell(shell: DetachedShell<TTimer, TWindow, TView> | null | undefined): void {
    if (!shell || shell.destroyed) return;
    flushGeometrySave(shell);
    clearTimer(shell.geometryTimer);
    shell.geometryTimer = undefined;
    clearTimer(shell.recoveryTimer);
    shell.recoveryTimer = undefined;
    clearShellPendingNavigation(shell);
    clearSubframeRecoveriesFor(shell.canvasId);
    shell.destroyed = true;
    shell.closingProgrammatically = true;
    if (shells.get(shell.canvasId) === shell) shells.delete(shell.canvasId);
    const win = shell.window;
    detachShellView(shell);
    try {
      if (win && !win.isDestroyed?.()) {
        for (const [eventName, fn] of shell.windowListeners || []) {
          win.removeListener?.(eventName, fn);
        }
        win.close?.();
      }
    } catch {}
    if (!destroyed) {
      manager.reportDetachedState(shell.canvasId, { eligible: false });
      onWindowsChange?.();
    }
  }

  function clearActiveTransfer(id: string, generation: number | null = null): ActiveTransfer<TTimer> | null {
    const entry = activeTransfers.get(id);
    if (!entry) return null;
    if (generation !== null && entry.generation !== generation) return null;
    clearTimer(entry.timer);
    activeTransfers.delete(id);
    return entry;
  }

  function cancelPrepareOnAttached(id: string, generation: number): void {
    const attached = manager.getAttachedHost();
    if (!attached) return;
    sendHostUpdate(attached.contents, { type: 'cancel-prepare', id, transferGeneration: generation });
  }

  function abortLocalTransfer(id: string, generation: number | null, status: string, reason: string): boolean {
    const entry = clearActiveTransfer(id, generation);
    if (!entry) return false;
    if (entry.direction === 'detach') {
      const shell = shells.get(id);
      if (shell && !shell.committed && shell.transferGeneration === entry.generation) destroyShell(shell);
    } else {
      cancelPrepareOnAttached(id, entry.generation);
    }
    entry.resolve({ ok: false, status, reason });
    return true;
  }

  function rollbackTransfer(id: string, generation: number | null, reason: string): boolean {
    const entry = clearActiveTransfer(id, generation);
    if (!entry) return false;
    onLog(`canvas transfer rollback id=${id} direction=${entry.direction} reason=${reason}`);
    if (entry.direction === 'detach') {
      const shell = shells.get(id);
      if (shell && !shell.committed && shell.transferGeneration === entry.generation) destroyShell(shell);
    } else {
      cancelPrepareOnAttached(id, entry.generation);
    }
    manager.rollbackTransfer(id, entry.generation, reason);
    entry.resolve({ ok: false, status: 'rolled_back', reason });
    return true;
  }

  function focusShell(shell: DetachedShell<TTimer, TWindow, TView> | null | undefined): boolean {
    if (!shell || shell.destroyed || !shell.committed || shell.window.isDestroyed?.()) return false;
    if (shell.window.isMinimized?.()) shell.window.restore?.();
    shell.window.show?.();
    shell.window.focus?.();
    manager.reportDetachedState(shell.canvasId, { eligible: isShellEligible(shell), focused: true });
    onWindowsChange?.();
    return true;
  }

  function focus(id: string): boolean {
    if (destroyed || !isValidCanvasId(id)) return false;
    const presentation = manager.getPresentation(id);
    if (presentation?.placement !== 'detached') return false;
    return focusShell(shells.get(id));
  }

  function requestDetachedSubframeRecovery(shell: DetachedShell<TTimer, TWindow, TView>, reason: string): boolean {
    const record = manager.getRecord(shell.canvasId);
    if (!record || !manager.isOwner(shell.webContents, shell.canvasId)) return false;
    const key = `${record.id}:${record.instanceId}:${record.htmlRevision}`;
    const count = subframeRecoveries.get(key) || 0;
    if (count >= 3) return false;
    subframeRecoveries.set(key, count + 1);
    onLog(`canvas detached iframe recovery id=${shell.canvasId} reason=${reason}`);
    onClientEvent('canvas_subframe_recovery');
    return sendHostUpdate(shell.webContents, { type: 'recover-frame', id: shell.canvasId });
  }

  function mountDetachedView(
    shell: DetachedShell<TTimer, TWindow, TView>,
    { crashed = false, isInitialPrepare = false }: { crashed?: boolean; isInitialPrepare?: boolean } = {},
  ): CanvasHostWebContents | null {
    if (shell.destroyed || destroyed || shell.window.isDestroyed?.()) return null;
    detachShellView(shell);
    const id = shell.canvasId;
    const view = new WebContentsViewClass({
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
    const wc = view.webContents;
    view.setBackgroundColor?.('#0f151e');
    installCanvasViewGuards(wc, { hasCanvasId: cid => cid === id && !shell.crashedFallback && manager.canLoadFrame(wc, cid) });

    shell.crashedFallback = Boolean(crashed);
    shell.view = view;
    shell.webContents = wc;

    const unregister = manager.registerHost(wc, {
      snapshot: event => {
        if (!isTrustedCanvasIpc(event, wc)) throw new Error('Untrusted canvas frame');
        return shellSnapshotPayload(shell);
      },
      pin: (event, payload) => {
        const rec = asRecord(payload);
        if (!isTrustedCanvasIpc(event, wc) || rec?.id !== id || !manager.isOwner(wc, id)) return;
        manager.togglePin(id);
      },
      close: (event, payload) => {
        const rec = asRecord(payload);
        if (!isTrustedCanvasIpc(event, wc) || rec?.id !== id || !manager.isOwner(wc, id)) return;
        manager.dismiss(id);
      },
      collapse: () => {},
      resize: () => {},
      state: (event, payload) => {
        if (!isTrustedCanvasIpc(event, wc) || !shell.committed || shell.crashedFallback) return;
        const parsed = validateCanvasStatePayload(payload, cid => (cid === id && manager.isOwner(wc, cid) ? manager.getRecord(cid) : null));
        if (!parsed) return;
        if (parsed.id === null) return;
        const retiredByManualState = shell.pendingNavigation !== null && parsed.navSeq === null;
        if (retiredByManualState || (shell.pendingNavigation?.id === parsed.id
            && shell.pendingNavigation.htmlRevision === parsed.htmlRevision
            && shell.pendingNavigation.page === parsed.page
            && shell.pendingNavigation.navSeq === parsed.navSeq)) {
          clearShellPendingNavigation(shell);
        }
        manager.reportDetachedState(id, {
          eligible: isShellEligible(shell),
          page: parsed.page,
          navSeq: parsed.navSeq,
          autoNarrate: parsed.autoNarrate,
          fromStateIpc: true,
          force: retiredByManualState,
        });
      },
    }, { role: 'detached', canvasId: id });
    shell.unregisterHost = unregister;

    if (!isInitialPrepare && shell.committed) {
      manager.rebindDetachedHost(id, wc, { frameBlocked: Boolean(crashed) });
    }

    shell.window.contentView?.addChildView?.(view);
    const size = getWindowDimensions(shell.window);
    view.setBounds({ x: 0, y: 0, width: size.width, height: size.height });
    view.setVisible?.(true);

    wc.on('did-finish-load', () => {
      if (shell.destroyed || destroyed || shell.webContents !== wc) return;
      publishShellSnapshot(shell);
      if (shell.committed) {
        manager.reportDetachedState(id, { eligible: isShellEligible(shell) });
      }
    });
    wc.on('did-fail-load', (_event, code, _description, validatedURL, isMainFrame) => {
      if (shell.destroyed || destroyed || shell.webContents !== wc || code === -3) return;
      if (!shell.committed) {
        rollbackTransfer(id, shell.transferGeneration, `load_failed_${String(code)}`);
        return;
      }
      if (!isMainFrame) {
        const parsed = parseCanvasFrameUrl(typeof validatedURL === 'string' ? validatedURL : '');
        if (parsed?.id === id) requestDetachedSubframeRecovery(shell, `did_fail_load_${String(code)}`);
      }
    });
    wc.on('render-process-gone', (_event, details) => {
      if (shell.destroyed || destroyed || shell.webContents !== wc) return;
      const detailRecord = asRecord(details);
      const reason = typeof detailRecord?.reason === 'string' && detailRecord.reason ? detailRecord.reason : 'unknown';
      onLog(`canvas detached renderer gone id=${id} reason=${reason}`);
      if (reason !== 'clean-exit') onClientEvent('canvas_renderer_gone');
      if (!shell.committed) {
        rollbackTransfer(id, shell.transferGeneration, `renderer_gone_${reason}`);
        return;
      }
      detachShellView(shell);
      manager.reportDetachedState(id, { eligible: false });
      const ts = now();
      if (shell.crashedFallback) {
        shell.fallbackCrashCount += 1;
        if (shell.fallbackCrashCount > maxCrashRecoveries) {
          onLog(`canvas detached fallback recovery cap reached id=${id}`);
          onClientEvent('canvas_crash_loop');
          return;
        }
        const fallbackDelayMs = Math.min(5000, shell.fallbackCrashCount * 500);
        clearTimer(shell.recoveryTimer);
        shell.recoveryTimer = setTimer(() => {
          shell.recoveryTimer = undefined;
          if (!shell.destroyed && !destroyed) mountDetachedView(shell, { crashed: true });
        }, fallbackDelayMs);
        unrefTimer(shell.recoveryTimer);
        return;
      }
      shell.crashTimestamps = shell.crashTimestamps.filter(t => ts - t <= crashWindowMs);
      if (shell.crashTimestamps.length >= maxCrashRecoveries) {
        onLog(`canvas detached crash recovery cap reached id=${id}`);
        onClientEvent('canvas_crash_loop');
        shell.crashedFallback = true;
        shell.fallbackCrashCount = 0;
        mountDetachedView(shell, { crashed: true });
        return;
      }
      shell.crashTimestamps.push(ts);
      const delayMs = shell.crashTimestamps.length === 1 ? 0 : Math.min(5000, (shell.crashTimestamps.length - 1) * 500);
      clearTimer(shell.recoveryTimer);
      shell.recoveryTimer = setTimer(() => {
        shell.recoveryTimer = undefined;
        if (!shell.destroyed && !destroyed) mountDetachedView(shell, { crashed: false });
      }, delayMs);
      unrefTimer(shell.recoveryTimer);
    });

    void Promise.resolve(wc.loadURL(CANVAS_HOST_URL)).catch(() => {
      if (!shell.committed && !shell.destroyed && shell.webContents === wc) {
        rollbackTransfer(id, shell.transferGeneration, 'load_rejected');
      }
    });
    return wc;
  }

  function reconcileShellBounds(shell: DetachedShell<TTimer, TWindow, TView> | null | undefined): boolean {
    if (!shell || shell.destroyed || !shell.committed || shell.window.isDestroyed?.()) return false;
    const win = shell.window;
    if (win.isFullScreen?.() || win.isSimpleFullScreen?.()) return false;
    const current = win.getBounds?.();
    const preferred = shell.preferredGeometry || win.getNormalBounds?.() || current;
    if (!preferred) return false;
    let allDisplays: ValidDisplay[] | null = null;
    try {
      const raw = screen?.getAllDisplays?.();
      if (Array.isArray(raw)) {
        allDisplays = raw.filter((display): display is ValidDisplay => isValidWorkArea(display?.workArea));
      }
    } catch {}
    const savedDisplayId = 'displayId' in preferred && typeof preferred.displayId === 'number' ? preferred.displayId : null;
    const targetDisplay = resolveTargetDisplay({
      screen,
      savedDisplayId,
      bounds: win.isMaximized?.() && current ? current : preferred,
      parentWindow,
    });
    if (!targetDisplay?.workArea) return false;
    if (win.isMaximized?.()) {
      const onExistingDisplay = !current || (allDisplays && allDisplays.length > 0
        ? allDisplays.some(display => overlapArea(current, display.workArea) > 0)
        : overlapArea(current, targetDisplay.workArea) > 0);
      if (onExistingDisplay) return false;
    }
    const clamped = clampDetachedBounds(preferred, targetDisplay.workArea);
    const changed = !current || current.x !== clamped.x || current.y !== clamped.y
      || current.width !== clamped.width || current.height !== clamped.height;
    if (!changed) return false;
    shell.applyingClamp = true;
    try {
      if (win.isMaximized?.()) win.unmaximize?.();
      win.setBounds?.(clamped);
      const size = getWindowDimensions(win);
      shell.view?.setBounds?.({ x: 0, y: 0, width: size.width, height: size.height });
    } finally {
      shell.applyingClamp = false;
    }
    return true;
  }

  function reconcileDisplayBounds(): number {
    if (destroyed) return 0;
    let moved = 0;
    for (const shell of shells.values()) {
      if (reconcileShellBounds(shell)) moved++;
    }
    return moved;
  }

  const onDisplayEvent = (): void => { reconcileDisplayBounds(); };
  const displayEvents = ['display-removed', 'display-metrics-changed', 'display-added'] as const;
  if (screen) {
    for (const name of displayEvents) screen.on?.(name, onDisplayEvent);
  }
  powerMonitor?.on?.('resume', onDisplayEvent);

  function detach(id: string): Promise<CanvasTransferResult> {
    if (destroyed || !isValidCanvasId(id)) return Promise.resolve({ ok: false, status: 'rejected', reason: 'invalid_id' });
    const presentation = manager.getPresentation(id);
    const record = manager.getRecord(id);
    if (!presentation || !record) return Promise.resolve({ ok: false, status: 'rejected', reason: 'not_open' });

    if (presentation.transfer) {
      if (presentation.transfer.direction === 'detach') {
        const existing = activeTransfers.get(id);
        return existing ? existing.promise : Promise.resolve({ ok: false, status: 'rejected', reason: 'transfer_active' });
      }
      rollbackTransfer(id, presentation.transfer.generation, 'superseded_by_detach');
      focus(id);
      return Promise.resolve({ ok: true, status: 'focused' });
    }
    if (presentation.placement === 'detached') {
      focus(id);
      return Promise.resolve({ ok: true, status: 'focused' });
    }

    const transfer = manager.beginTransfer(id, { direction: 'detach' });
    if (!transfer) return Promise.resolve({ ok: false, status: 'rejected', reason: 'begin_failed' });

    let resolveTransfer!: (result: CanvasTransferResult) => void;
    const promise = new Promise<CanvasTransferResult>(resolve => { resolveTransfer = resolve; });
    const timer = setTimer(() => {
      rollbackTransfer(id, transfer.generation, 'timeout');
    }, transferTimeoutMs);
    unrefTimer(timer);
    activeTransfers.set(id, { generation: transfer.generation, direction: 'detach', timer, resolve: resolveTransfer, promise });

    let win: TWindow | null = null;
    let shell: DetachedShell<TTimer, TWindow, TView> | null = null;
    try {
      const savedGeometry = typeof getSavedGeometry === 'function' ? getSavedGeometry(id) : null;
      const bounds = computeDetachedInitialBounds({ parentWindow, screen, savedGeometry, offsetIndex: shells.size });
      const windowOptions: DetachedWindowOptions = {
        width: bounds.width,
        height: bounds.height,
        ...(typeof bounds.x === 'number' && Number.isFinite(bounds.x) && typeof bounds.y === 'number' && Number.isFinite(bounds.y)
          ? { x: bounds.x, y: bounds.y } : {}),
        minWidth: MIN_DETACHED_WIDTH,
        minHeight: MIN_DETACHED_HEIGHT,
        title: record.title,
        show: false,
        backgroundColor: '#0f151e',
        titleBarStyle: 'hiddenInset',
      };
      win = createWindow ? createWindow(windowOptions) : new BaseWindowClass!(windowOptions);

      const preferred: DetachedPreferredGeometry = bounds.preferred || {
        x: typeof bounds.x === 'number' && Number.isFinite(bounds.x) ? bounds.x : 0,
        y: typeof bounds.y === 'number' && Number.isFinite(bounds.y) ? bounds.y : 0,
        width: bounds.width,
        height: bounds.height,
        displayId: bounds.displayId ?? null,
        maximized: false,
      };
      const createdShell: DetachedShell<TTimer, TWindow, TView> = {
        canvasId: id,
        window: win,
        view: null,
        webContents: null,
        unregisterHost: () => {},
        windowListeners: [],
        closingProgrammatically: false,
        committed: false,
        transferGeneration: transfer.generation,
        destroyed: false,
        applyingClamp: false,
        preferredGeometry: { ...preferred },
        restoreMaximized: Boolean(bounds.maximized),
        geometryDirty: false,
        geometryTimer: undefined,
        crashTimestamps: [],
        fallbackCrashCount: 0,
        recoveryTimer: undefined,
        crashedFallback: false,
        pendingNavigation: null,
        navigationTimer: undefined,
      };
      shell = createdShell;
      const createdWin = win;

      const recordUserGeometry = (maximized?: boolean): void => {
        if (createdShell.applyingClamp || !createdShell.committed || createdShell.destroyed || destroyed) return;
        if (createdWin.isMinimized?.() || createdWin.isFullScreen?.() || createdWin.isSimpleFullScreen?.()) return;
        if (maximized === undefined && createdWin.isMaximized?.()) return;
        const normal = createdWin.getNormalBounds?.() || createdWin.getBounds?.();
        if (!normal || ![normal.x, normal.y, normal.width, normal.height].every(Number.isFinite)) return;
        const displayId = resolveTargetDisplay({ screen, bounds: normal })?.id ?? createdShell.preferredGeometry?.displayId ?? null;
        if (maximized === true) {
          createdShell.preferredGeometry = {
            ...(createdShell.preferredGeometry || { x: normal.x, y: normal.y, width: normal.width, height: normal.height }),
            displayId,
            maximized: true,
          };
        } else {
          createdShell.preferredGeometry = {
            x: Math.round(normal.x),
            y: Math.round(normal.y),
            width: Math.round(normal.width),
            height: Math.round(normal.height),
            displayId,
            maximized: false,
          };
        }
        scheduleGeometrySave(createdShell);
      };

      const listenWin = (eventName: string, fn: (...args: unknown[]) => void): void => {
        createdShell.windowListeners.push([eventName, fn]);
        createdWin.on?.(eventName, fn);
      };

      listenWin('resize', () => {
        if (createdShell.destroyed || createdWin.isDestroyed?.()) return;
        const size = getWindowDimensions(createdWin);
        createdShell.view?.setBounds?.({ x: 0, y: 0, width: size.width, height: size.height });
        sendHostUpdate(createdShell.webContents, {
          type: 'layout',
          panelWidth: size.width,
          preferredWidth: size.width,
          fullScreen: false,
          windowWidth: size.width,
          dragging: false,
        });
        recordUserGeometry();
      });
      listenWin('move', () => { recordUserGeometry(); });
      listenWin('maximize', () => { recordUserGeometry(true); });
      listenWin('unmaximize', () => { recordUserGeometry(false); });
      listenWin('leave-full-screen', () => { reconcileShellBounds(createdShell); });
      listenWin('focus', () => {
        if (createdShell.destroyed || !createdShell.committed || destroyed) return;
        manager.reportDetachedState(id, { eligible: isShellEligible(createdShell), focused: true });
        onWindowsChange?.();
      });
      listenWin('blur', () => {
        if (!createdShell.destroyed && createdShell.committed && !destroyed) onWindowsChange?.();
      });
      listenWin('minimize', () => {
        if (createdShell.destroyed || !createdShell.committed || destroyed) return;
        manager.reportDetachedState(id, { eligible: false });
        onWindowsChange?.();
      });
      listenWin('hide', () => {
        if (createdShell.destroyed || !createdShell.committed || destroyed) return;
        manager.reportDetachedState(id, { eligible: false });
        onWindowsChange?.();
      });
      listenWin('restore', () => {
        if (createdShell.destroyed || !createdShell.committed || destroyed) return;
        manager.reportDetachedState(id, { eligible: isShellEligible(createdShell) });
        onWindowsChange?.();
      });
      listenWin('show', () => {
        if (createdShell.destroyed || !createdShell.committed || destroyed) return;
        manager.reportDetachedState(id, { eligible: isShellEligible(createdShell) });
        onWindowsChange?.();
      });
      listenWin('close', event => {
        if (createdShell.closingProgrammatically || destroyed) return;
        if (!createdShell.committed) {
          rollbackTransfer(id, createdShell.transferGeneration, 'window_closed');
          return;
        }
        (event as PreventableEvent | undefined)?.preventDefault?.();
        const attached = manager.getAttachedHost();
        if (!attached || attached.contents.getURL?.() !== CANVAS_HOST_URL) {
          manager.attachDirect(id, { revealMain: false });
          destroyShell(createdShell);
          return;
        }
        void reattach(id, { revealMain: false });
      });
      listenWin('closed', () => {
        if (createdShell.destroyed) return;
        flushGeometrySave(createdShell);
        clearTimer(createdShell.geometryTimer);
        createdShell.geometryTimer = undefined;
        clearTimer(createdShell.recoveryTimer);
        createdShell.recoveryTimer = undefined;
        clearShellPendingNavigation(createdShell);
        clearSubframeRecoveriesFor(id);
        const wasCommitted = createdShell.committed;
        const pendingGen = createdShell.transferGeneration;
        const wasProgrammatic = createdShell.closingProgrammatically;
        createdShell.destroyed = true;
        if (shells.get(id) === createdShell) shells.delete(id);
        detachShellView(createdShell);
        if (destroyed || wasProgrammatic) return;
        if (!wasCommitted && pendingGen) {
          rollbackTransfer(id, pendingGen, 'window_destroyed');
        } else if (wasCommitted && manager.getPresentation(id)?.placement === 'detached') {
          manager.attachDirect(id, { revealMain: false });
        }
        onWindowsChange?.();
      });

      shells.set(id, createdShell);
      const wc = mountDetachedView(createdShell, { crashed: false, isInitialPrepare: true });
      const hostGeneration = manager.getHostGeneration(wc);
      if (!wc || !manager.setTransferTarget(id, transfer.generation, { targetHostId: wc.id, targetGeneration: hostGeneration })) {
        destroyShell(createdShell);
        rollbackTransfer(id, transfer.generation, 'stale_transfer');
        return promise;
      }
    } catch {
      if (shell) destroyShell(shell);
      else {
        try { if (win && !win.isDestroyed?.()) win.close?.(); } catch {}
      }
      rollbackTransfer(id, transfer.generation, 'window_create_failed');
    }
    return promise;
  }

  function reattach(id: string, { revealMain = true }: { revealMain?: boolean } = {}): Promise<CanvasTransferResult> {
    if (destroyed || !isValidCanvasId(id)) return Promise.resolve({ ok: false, status: 'rejected', reason: 'invalid_id' });
    const presentation = manager.getPresentation(id);
    const record = manager.getRecord(id);
    if (!presentation || !record) return Promise.resolve({ ok: false, status: 'rejected', reason: 'not_open' });

    if (presentation.transfer) {
      if (presentation.transfer.direction === 'reattach') {
        const existing = activeTransfers.get(id);
        return existing ? existing.promise : Promise.resolve({ ok: false, status: 'rejected', reason: 'transfer_active' });
      }
      rollbackTransfer(id, presentation.transfer.generation, 'cancelled_by_reattach');
      if (revealMain) onRevealAttached?.(id);
      return Promise.resolve({ ok: true, status: 'reattached' });
    }
    if (presentation.placement === 'attached') {
      if (revealMain) onRevealAttached?.(id);
      return Promise.resolve({ ok: true, status: 'already_attached' });
    }

    const attached = manager.getAttachedHost();
    if (!attached) {
      return Promise.resolve({ ok: false, status: 'rolled_back', reason: 'attached_host_unavailable' });
    }

    const transfer = manager.beginTransfer(id, {
      direction: 'reattach',
      targetHostId: attached.contents.id,
      targetGeneration: attached.generation,
      revealMain,
    });
    if (!transfer) return Promise.resolve({ ok: false, status: 'rejected', reason: 'begin_failed' });

    let resolveTransfer!: (result: CanvasTransferResult) => void;
    const promise = new Promise<CanvasTransferResult>(resolve => { resolveTransfer = resolve; });
    const timer = setTimer(() => {
      rollbackTransfer(id, transfer.generation, 'timeout');
    }, transferTimeoutMs);
    unrefTimer(timer);
    activeTransfers.set(id, { generation: transfer.generation, direction: 'reattach', timer, resolve: resolveTransfer, promise });

    const preparedRecord = {
      ...stripHtml(record),
      pinned: resolvePinned(id, record.pinned),
      moving: false,
      preparing: true,
      transferGeneration: transfer.generation,
    };
    const sent = sendHostUpdate(attached.contents, {
      type: 'prepare-attach',
      canvas: preparedRecord,
      transferGeneration: transfer.generation,
    });
    if (!sent) {
      rollbackTransfer(id, transfer.generation, 'attached_host_not_ready');
    }
    return promise;
  }

  function handleTransferReady(host: CanvasRegisteredHost, payload: unknown): void {
    const rec = asRecord(payload);
    if (destroyed || !rec) return;
    for (const key of Object.keys(rec)) {
      if (key !== 'id' && key !== 'instanceId' && key !== 'htmlRevision' && key !== 'transferGeneration') return;
    }
    if (!isValidCanvasId(rec.id)) return;
    if (rec.instanceId !== null && !isValidCanvasInstanceId(rec.instanceId)) return;
    if (typeof rec.htmlRevision !== 'number' || !Number.isSafeInteger(rec.htmlRevision) || rec.htmlRevision < 1) return;
    if (typeof rec.transferGeneration !== 'number' || !Number.isSafeInteger(rec.transferGeneration) || rec.transferGeneration < 1) return;

    const presentation = manager.getPresentation(rec.id);
    const record = manager.getRecord(rec.id);
    const transfer = presentation?.transfer;
    if (!record || !transfer || transfer.phase !== 'preparing') return;
    if (transfer.generation !== rec.transferGeneration) return;
    if (transfer.targetHostId !== host.contents.id || transfer.targetGeneration !== host.generation) return;
    if (record.instanceId !== rec.instanceId || record.htmlRevision !== rec.htmlRevision) return;

    const entry = clearActiveTransfer(rec.id, transfer.generation);
    const committed = manager.commitTransfer(rec.id, transfer.generation);
    if (!committed?.ok) {
      if (entry) {
        if (entry.direction === 'detach') {
          const shell = shells.get(rec.id);
          if (shell && !shell.committed) destroyShell(shell);
        } else {
          cancelPrepareOnAttached(rec.id, entry.generation);
        }
        entry.resolve({ ok: false, status: 'rolled_back', reason: committed?.reason || 'commit_failed' });
      }
      return;
    }

    if (committed.direction === 'detach') {
      const shell = shells.get(rec.id);
      if (shell && !shell.destroyed) {
        shell.committed = true;
        shell.transferGeneration = null;
        if (committed.record) shell.window.setTitle?.(committed.record.title);
        publishShellSnapshot(shell);
        if (shell.restoreMaximized) {
          shell.applyingClamp = true;
          try { shell.window.maximize?.(); } finally { shell.applyingClamp = false; }
        }
        focusShell(shell);
      }
      entry?.resolve({ ok: true, status: 'detached' });
    } else {
      const shell = shells.get(rec.id);
      if (shell) destroyShell(shell);
      entry?.resolve({ ok: true, status: 'reattached' });
    }
  }

  function applyDetachedNavigate(payload: CanvasNavigatePayload): boolean {
    if (destroyed || !isValidCanvasId(payload?.id)) return false;
    const shell = shells.get(payload.id);
    if (!shell || shell.destroyed || !shell.committed || shell.crashedFallback) return false;
    if (!manager.isOwner(shell.webContents, payload.id)) return false;
    clearShellPendingNavigation(shell);
    shell.pendingNavigation = { id: payload.id, htmlRevision: payload.htmlRevision, page: payload.page, navSeq: payload.navSeq };
    shell.navigationTimer = setTimer(() => { clearShellPendingNavigation(shell); }, CANVAS_NAVIGATION_TIMEOUT_MS);
    unrefTimer(shell.navigationTimer);
    sendHostUpdate(shell.webContents, { type: 'navigate', ...shell.pendingNavigation });
    return true;
  }

  manager.setDetachedNavigateHandler(applyDetachedNavigate);

  manager.setPlacementHandlers({
    detach(host, payload) {
      const rec = asRecord(payload);
      if (host.role !== 'attached' || !isValidCanvasId(rec?.id)) return;
      void detach(rec.id);
    },
    reattach(host, payload) {
      const rec = asRecord(payload);
      if (!isValidCanvasId(rec?.id)) return;
      if (host.role === 'detached' && host.canvasId !== rec.id) return;
      if (host.role === 'attached') {
        const presentation = manager.getPresentation(rec.id);
        if (!presentation || (presentation.placement !== 'detached' && presentation.transfer?.direction !== 'detach')) return;
      }
      void reattach(rec.id, { revealMain: true });
    },
    focus(host, payload) {
      const rec = asRecord(payload);
      if (host.role !== 'attached' || !isValidCanvasId(rec?.id)) return;
      focus(rec.id);
    },
    retry(host, payload) {
      const rec = asRecord(payload);
      if (host.role !== 'detached' || !isValidCanvasId(rec?.id) || host.canvasId !== rec.id) return;
      const shell = shells.get(rec.id);
      if (!shell || shell.destroyed || !shell.committed || !shell.crashedFallback) return;
      if (!manager.isOwner(host.contents, rec.id)) return;
      shell.crashTimestamps = [];
      shell.fallbackCrashCount = 0;
      shell.crashedFallback = false;
      manager.setHostFrameBlocked(host.contents, false);
      publishShellSnapshot(shell);
      manager.reportDetachedState(rec.id, { eligible: isShellEligible(shell) });
    },
    'transfer-ready': handleTransferReady,
    prepareFailed(host, id, reason) {
      if (!isValidCanvasId(id)) return;
      const presentation = manager.getPresentation(id);
      const transfer = presentation?.transfer;
      if (!transfer || transfer.direction !== 'reattach') return;
      if (transfer.targetHostId !== host.contents.id || transfer.targetGeneration !== host.generation) return;
      rollbackTransfer(id, transfer.generation, reason || 'prepare_failed');
    },
  });

  const unsubscribeManager = manager.subscribe(change => {
    if (destroyed) return;
    if (change.type === 'host-removed' && change.role === 'attached') {
      for (const [id, entry] of [...activeTransfers.entries()]) {
        if (entry.direction !== 'reattach') continue;
        const presentation = manager.getPresentation(id);
        if (presentation?.transfer?.targetHostId === change.hostId
            && presentation.transfer.targetGeneration === change.generation) {
          rollbackTransfer(id, entry.generation, 'attached_host_removed');
        }
      }
      return;
    }
    if (change.type === 'set-data') {
      const record = change.record;
      const shell = shells.get(record.id);
      if (shell && shell.committed && !shell.crashedFallback && manager.isOwner(shell.webContents, record.id)) {
        sendHostUpdate(shell.webContents, {
          type: 'set-data',
          id: record.id,
          instanceId: record.instanceId,
          revision: record.revision,
          data: record.data,
          dataRevision: record.dataRevision,
        });
      }
      return;
    }
    if (change.type === 'action-status') {
      const shell = shells.get(change.status.canvasId);
      if (shell && shell.committed && !shell.crashedFallback && manager.isOwner(shell.webContents, change.status.canvasId)) {
        sendHostUpdate(shell.webContents, { type: 'action-status', ...change.status });
      }
      return;
    }
    if (change.type === 'render') {
      if (change.evictedId) {
        abortLocalTransfer(change.evictedId, null, 'cancelled', 'evicted');
        const evictedShell = shells.get(change.evictedId);
        if (evictedShell) destroyShell(evictedShell);
      }
      const id = change.record.id;
      if (change.abortedTransfer) {
        abortLocalTransfer(id, change.abortedTransfer.generation, 'cancelled', 'html_changed');
      }
      const shell = shells.get(id);
      if (shell) {
        if (change.prev && change.prev.instanceId !== change.record.instanceId) {
          abortLocalTransfer(id, null, 'cancelled', 'instance_replaced');
          destroyShell(shell);
        } else if (shell.committed && manager.isOwner(shell.webContents, id)) {
          if (change.prev && change.record.htmlRevision > change.prev.htmlRevision) clearShellPendingNavigation(shell);
          shell.window.setTitle?.(change.record.title);
          publishShellSnapshot(shell);
          onWindowsChange?.();
        }
      }
      return;
    }
    if (change.type === 'snapshot') {
      for (const [id, entry] of [...activeTransfers.entries()]) {
        const presentation = manager.getPresentation(id);
        if (!presentation || presentation.transfer?.generation !== entry.generation) {
          abortLocalTransfer(id, entry.generation, 'cancelled', 'snapshot_invalidated');
        }
      }
      for (const [id, shell] of [...shells.entries()]) {
        if (!shell.committed) continue;
        const presentation = manager.getPresentation(id);
        const stillDetachedHere = presentation?.placement === 'detached'
          && (shell.recoveryTimer !== undefined || shell.crashedFallback || manager.isOwner(shell.webContents, id));
        if (!stillDetachedHere) {
          destroyShell(shell);
        } else if (shell.webContents && !shell.webContents.isDestroyed?.()) {
          const record = manager.getRecord(id);
          if (record) shell.window.setTitle?.(record.title);
          publishShellSnapshot(shell);
        }
      }
      return;
    }
    if (change.type === 'close') {
      abortLocalTransfer(change.id, null, 'cancelled', 'closed');
      const shell = shells.get(change.id);
      if (shell) destroyShell(shell);
      return;
    }
    if (change.type === 'missing') {
      for (const [id, entry] of [...activeTransfers.entries()]) {
        abortLocalTransfer(id, entry.generation, 'cancelled', 'missing');
      }
      for (const shell of [...shells.values()]) destroyShell(shell);
      return;
    }
    if (change.type === 'pin') {
      const shell = change.id ? shells.get(change.id) : null;
      if (shell?.committed) publishShellSnapshot(shell);
      return;
    }
    if (change.type === 'transfer-start' || change.type === 'transfer-rollback') {
      const shell = shells.get(change.id);
      if (shell?.committed) publishShellSnapshot(shell);
    }
  });

  return Object.freeze({
    detach,
    reattach,
    focus,
    reconcileDisplayBounds,
    getDetachedIds() {
      return [...shells.values()].filter(shell => shell.committed && !shell.destroyed).map(shell => shell.canvasId);
    },
    getDetachedWindows() {
      return [...shells.values()]
        .filter(shell => shell.committed && !shell.destroyed)
        .map(shell => ({
          id: shell.canvasId,
          title: manager.getRecord(shell.canvasId)?.title || shell.canvasId,
          focused: Boolean(shell.window.isFocused?.()),
        }));
    },
    getShell(id: string) {
      const shell = shells.get(id);
      return shell && !shell.destroyed
        ? {
            canvasId: shell.canvasId,
            window: shell.window,
            view: shell.view,
            committed: shell.committed,
            crashedFallback: shell.crashedFallback,
            preferredGeometry: shell.preferredGeometry ? { ...shell.preferredGeometry } : null,
          }
        : null;
    },
    getFocusedCanvasId() {
      for (const shell of shells.values()) {
        if (shell.committed && !shell.destroyed && shell.window.isFocused?.()) return shell.canvasId;
      }
      return null;
    },
    reloadAssets() {
      if (destroyed) return;
      for (const shell of shells.values()) {
        if (!shell.destroyed && shell.webContents && !shell.webContents.isDestroyed?.()) {
          shell.webContents.reloadIgnoringCache?.();
        }
      }
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      if (screen) {
        for (const name of displayEvents) screen.removeListener?.(name, onDisplayEvent);
      }
      powerMonitor?.removeListener?.('resume', onDisplayEvent);
      unsubscribeManager();
      manager.setDetachedNavigateHandler(null);
      manager.setPlacementHandlers(null);
      for (const [id, entry] of [...activeTransfers.entries()]) {
        clearTimer(entry.timer);
        activeTransfers.delete(id);
        entry.resolve({ ok: false, status: 'cancelled', reason: 'destroyed' });
      }
      for (const shell of [...shells.values()]) destroyShell(shell);
      shells.clear();
    },
  });
}
