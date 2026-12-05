import {
  CANVAS_HOST_URL,
  installCanvasViewGuards,
  isTrustedCanvasIpc,
  isValidCanvasId,
  isValidCanvasInstanceId,
  parseCanvasFrameUrl,
} from './canvas-security.mjs';

export const DEFAULT_DETACHED_WIDTH = 640;
export const DEFAULT_DETACHED_HEIGHT = 700;
export const MIN_DETACHED_WIDTH = 360;
export const MIN_DETACHED_HEIGHT = 360;
export const CANVAS_TRANSFER_TIMEOUT_MS = 3000;

export function computeDetachedInitialBounds({ parentWindow = null, screen = null, offsetIndex = 0 } = {}) {
  let workArea = null;
  let parentBounds = null;
  try {
    if (parentWindow && !parentWindow.isDestroyed?.() && typeof parentWindow.getBounds === 'function') {
      parentBounds = parentWindow.getBounds();
    }
    if (screen) {
      if (parentBounds && typeof screen.getDisplayMatching === 'function') {
        workArea = screen.getDisplayMatching(parentBounds)?.workArea || null;
      }
      if (!workArea && typeof screen.getPrimaryDisplay === 'function') {
        workArea = screen.getPrimaryDisplay()?.workArea || null;
      }
    }
  } catch {}
  if (!workArea || !Number.isFinite(workArea.width) || !Number.isFinite(workArea.height)
      || workArea.width <= 0 || workArea.height <= 0) {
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
  const maxX = workArea.x + Math.max(0, Math.floor(workArea.width) - width);
  const maxY = workArea.y + Math.max(0, Math.floor(workArea.height) - height);
  return {
    x: Math.min(maxX, Math.max(Math.floor(workArea.x), preferredX)),
    y: Math.min(maxY, Math.max(Math.floor(workArea.y), preferredY)),
    width,
    height,
  };
}

function stripHtml(record) {
  const { html: _html, ...rest } = record;
  return rest;
}

function getWindowDimensions(win) {
  const bounds = win?.getContentBounds?.() || win?.getBounds?.() || { width: DEFAULT_DETACHED_WIDTH, height: DEFAULT_DETACHED_HEIGHT };
  return {
    width: Number.isFinite(bounds.width) ? Math.max(0, Math.floor(bounds.width)) : DEFAULT_DETACHED_WIDTH,
    height: Number.isFinite(bounds.height) ? Math.max(0, Math.floor(bounds.height)) : DEFAULT_DETACHED_HEIGHT,
  };
}

function sendHostUpdate(wc, payload) {
  if (!wc || wc.isDestroyed?.() || wc.getURL?.() !== CANVAS_HOST_URL) return false;
  wc.send('canvas:update', payload);
  return true;
}

export function createCanvasWindowManager({
  manager,
  parentWindow = null,
  BaseWindowClass,
  WebContentsViewClass,
  screen = null,
  preloadPath,
  transferTimeoutMs = CANVAS_TRANSFER_TIMEOUT_MS,
  createWindow = null,
  onRevealAttached = null,
  onLog = /** @type {(entry: string) => void} */ (_entry => {}),
  setTimer = setTimeout,
  clearTimer = clearTimeout,
}) {
  const shells = new Map();
  const activeTransfers = new Map();
  const subframeRecoveries = new Map();
  let destroyed = false;

  function resolvePinned(id, fallback) {
    const match = manager.visibleCanvases().find(item => item.id === id);
    return match ? match.pinned : fallback;
  }

  function shellSnapshotPayload(shell) {
    const record = manager.getRecord(shell.canvasId);
    const presentation = manager.getPresentation(shell.canvasId);
    const bounds = getWindowDimensions(shell.window);
    const preparing = !shell.committed && presentation?.transfer?.generation === shell.transferGeneration
      && manager.isTransferTarget(shell.webContents, shell.canvasId);
    const owned = shell.committed && manager.isOwner(shell.webContents, shell.canvasId);
    const list = record && (owned || preparing) ? [{
      ...stripHtml(record),
      pinned: resolvePinned(shell.canvasId, record.pinned),
      moving: owned && Boolean(presentation?.transfer),
      preparing,
      transferGeneration: preparing ? shell.transferGeneration : null,
    }] : [];
    return {
      type: 'snapshot',
      hostRole: 'detached',
      canvases: list,
      detached: [],
      activeId: list[0]?.id ?? null,
      collapsed: false,
      panelWidth: bounds.width,
      preferredWidth: bounds.width,
      fullScreen: false,
      windowWidth: bounds.width,
      dragging: false,
    };
  }

  function publishShellSnapshot(shell) {
    if (!shell || shell.destroyed) return false;
    return sendHostUpdate(shell.webContents, shellSnapshotPayload(shell));
  }

  function destroyShell(shell) {
    if (!shell || shell.destroyed) return;
    shell.destroyed = true;
    shell.closingProgrammatically = true;
    if (shells.get(shell.canvasId) === shell) shells.delete(shell.canvasId);
    shell.unregisterHost();
    const win = shell.window;
    const wc = shell.webContents;
    try {
      if (win && !win.isDestroyed?.()) {
        win.removeListener?.('resize', shell.onResize);
        win.contentView?.removeChildView?.(shell.view);
      }
    } catch {}
    try {
      if (wc && !wc.isDestroyed?.()) wc.close?.();
    } catch {}
    try {
      if (win && !win.isDestroyed?.()) win.close?.();
    } catch {}
  }

  function clearActiveTransfer(id, generation = null) {
    const entry = activeTransfers.get(id);
    if (!entry) return null;
    if (generation !== null && entry.generation !== generation) return null;
    clearTimer(entry.timer);
    activeTransfers.delete(id);
    return entry;
  }

  function cancelPrepareOnAttached(id, generation) {
    const attached = manager.getAttachedHost();
    if (!attached) return;
    sendHostUpdate(attached.contents, { type: 'cancel-prepare', id, transferGeneration: generation });
  }

  function abortLocalTransfer(id, generation, status, reason) {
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

  function rollbackTransfer(id, generation, reason) {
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

  function focusShell(shell) {
    if (!shell || shell.destroyed || !shell.committed || shell.window.isDestroyed?.()) return false;
    if (shell.window.isMinimized?.()) shell.window.restore?.();
    shell.window.show?.();
    shell.window.focus?.();
    return true;
  }

  function focus(id) {
    if (destroyed || !isValidCanvasId(id)) return false;
    const presentation = manager.getPresentation(id);
    if (presentation?.placement !== 'detached') return false;
    return focusShell(shells.get(id));
  }

  function requestDetachedSubframeRecovery(shell, reason) {
    const record = manager.getRecord(shell.canvasId);
    if (!record || !manager.isOwner(shell.webContents, shell.canvasId)) return false;
    const key = `${record.id}:${record.instanceId}:${record.htmlRevision}`;
    const count = subframeRecoveries.get(key) || 0;
    if (count >= 3) return false;
    subframeRecoveries.set(key, count + 1);
    onLog(`canvas detached iframe recovery id=${shell.canvasId} reason=${reason}`);
    return sendHostUpdate(shell.webContents, { type: 'recover-frame', id: shell.canvasId });
  }

  function detach(id) {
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

    let resolveTransfer;
    const promise = new Promise(resolve => { resolveTransfer = resolve; });
    const timer = setTimer(() => {
      rollbackTransfer(id, transfer.generation, 'timeout');
    }, transferTimeoutMs);
    timer?.unref?.();
    activeTransfers.set(id, { generation: transfer.generation, direction: 'detach', timer, resolve: resolveTransfer, promise });

    let win = null;
    let view = null;
    let unregisterHost = () => {};
    try {
      const bounds = computeDetachedInitialBounds({ parentWindow, screen, offsetIndex: shells.size });
      const windowOptions = {
        width: bounds.width,
        height: bounds.height,
        ...(Number.isFinite(bounds.x) && Number.isFinite(bounds.y) ? { x: bounds.x, y: bounds.y } : {}),
        minWidth: MIN_DETACHED_WIDTH,
        minHeight: MIN_DETACHED_HEIGHT,
        title: record.title,
        show: false,
        backgroundColor: '#0f151e',
        titleBarStyle: 'hiddenInset',
      };
      win = createWindow ? createWindow(windowOptions) : new BaseWindowClass(windowOptions);
      view = new WebContentsViewClass({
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
      installCanvasViewGuards(wc, { hasCanvasId: cid => cid === id && manager.canLoadFrame(wc, cid) });

      const onResize = () => {
        if (shell.destroyed || win.isDestroyed?.()) return;
        const size = getWindowDimensions(win);
        view.setBounds({ x: 0, y: 0, width: size.width, height: size.height });
        sendHostUpdate(wc, {
          type: 'layout',
          panelWidth: size.width,
          preferredWidth: size.width,
          fullScreen: false,
          windowWidth: size.width,
          dragging: false,
        });
      };

      const shell = {
        canvasId: id,
        window: win,
        view,
        webContents: wc,
        unregisterHost: () => unregisterHost(),
        onResize,
        closingProgrammatically: false,
        committed: false,
        transferGeneration: transfer.generation,
        destroyed: false,
      };

      unregisterHost = manager.registerHost(wc, {
        snapshot: event => {
          if (!isTrustedCanvasIpc(event, wc)) throw new Error('Untrusted canvas frame');
          return shellSnapshotPayload(shell);
        },
        pin: (event, payload) => {
          if (!isTrustedCanvasIpc(event, wc) || payload?.id !== id || !manager.isOwner(wc, id)) return;
          manager.togglePin(id);
        },
        close: (event, payload) => {
          if (!isTrustedCanvasIpc(event, wc) || payload?.id !== id || !manager.isOwner(wc, id)) return;
          manager.dismiss(id);
        },
        collapse: () => {},
        resize: () => {},
        state: () => {},
      }, { role: 'detached', canvasId: id });

      const hostGeneration = manager.getHostGeneration(wc);
      if (!manager.setTransferTarget(id, transfer.generation, { targetHostId: wc.id, targetGeneration: hostGeneration })) {
        destroyShell(shell);
        rollbackTransfer(id, transfer.generation, 'stale_transfer');
        return promise;
      }

      shells.set(id, shell);
      win.contentView?.addChildView?.(view);
      const initialSize = getWindowDimensions(win);
      view.setBounds({ x: 0, y: 0, width: initialSize.width, height: initialSize.height });
      view.setVisible?.(true);
      win.on?.('resize', onResize);

      wc.on('did-finish-load', () => {
        if (shell.destroyed || destroyed) return;
        publishShellSnapshot(shell);
      });
      wc.on('did-fail-load', (_event, code, _description, validatedURL, isMainFrame) => {
        if (shell.destroyed || destroyed || code === -3) return;
        if (!shell.committed) {
          rollbackTransfer(id, shell.transferGeneration, `load_failed_${code}`);
          return;
        }
        if (!isMainFrame) {
          const parsed = parseCanvasFrameUrl(validatedURL);
          if (parsed?.id === id) requestDetachedSubframeRecovery(shell, `did_fail_load_${code}`);
        }
      });
      wc.on('render-process-gone', (_event, details) => {
        if (shell.destroyed || destroyed) return;
        const reason = details?.reason || 'unknown';
        onLog(`canvas detached renderer gone id=${id} reason=${reason}`);
        if (!shell.committed) rollbackTransfer(id, shell.transferGeneration, `renderer_gone_${reason}`);
      });
      win.on?.('close', event => {
        if (shell.closingProgrammatically || destroyed) return;
        if (!shell.committed) {
          rollbackTransfer(id, shell.transferGeneration, 'window_closed');
          return;
        }
        // Native close returns the canvas to the main window without surfacing a hidden main window.
        event?.preventDefault?.();
        void reattach(id, { revealMain: false });
      });
      win.on?.('closed', () => {
        if (shell.destroyed) return;
        shell.destroyed = true;
        if (shells.get(id) === shell) shells.delete(id);
        shell.unregisterHost();
        if (!wc.isDestroyed?.()) wc.close?.();
      });

      void Promise.resolve(wc.loadURL(CANVAS_HOST_URL)).catch(() => {
        if (!shell.committed && !shell.destroyed) {
          rollbackTransfer(id, shell.transferGeneration, 'load_rejected');
        }
      });
    } catch {
      try { unregisterHost(); } catch {}
      try { if (view?.webContents && !view.webContents.isDestroyed?.()) view.webContents.close?.(); } catch {}
      try { if (win && !win.isDestroyed?.()) win.close?.(); } catch {}
      rollbackTransfer(id, transfer.generation, 'window_create_failed');
    }
    return promise;
  }

  function reattach(id, { revealMain = true } = {}) {
    if (destroyed || !isValidCanvasId(id)) return Promise.resolve({ ok: false, status: 'rejected', reason: 'invalid_id' });
    const presentation = manager.getPresentation(id);
    const record = manager.getRecord(id);
    if (!presentation || !record) return Promise.resolve({ ok: false, status: 'rejected', reason: 'not_open' });

    if (presentation.transfer) {
      if (presentation.transfer.direction === 'reattach') {
        const existing = activeTransfers.get(id);
        return existing ? existing.promise : Promise.resolve({ ok: false, status: 'rejected', reason: 'transfer_active' });
      }
      // Rapid reattach while detach is still preparing cancels the detach; canvas stays attached.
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

    let resolveTransfer;
    const promise = new Promise(resolve => { resolveTransfer = resolve; });
    const timer = setTimer(() => {
      rollbackTransfer(id, transfer.generation, 'timeout');
    }, transferTimeoutMs);
    timer?.unref?.();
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

  function handleTransferReady(host, payload) {
    if (destroyed || !payload || typeof payload !== 'object' || Array.isArray(payload)) return;
    for (const key of Object.keys(payload)) {
      if (key !== 'id' && key !== 'instanceId' && key !== 'htmlRevision' && key !== 'transferGeneration') return;
    }
    if (!isValidCanvasId(payload.id)) return;
    if (payload.instanceId !== null && !isValidCanvasInstanceId(payload.instanceId)) return;
    if (!Number.isSafeInteger(payload.htmlRevision) || payload.htmlRevision < 1) return;
    if (!Number.isSafeInteger(payload.transferGeneration) || payload.transferGeneration < 1) return;

    const presentation = manager.getPresentation(payload.id);
    const record = manager.getRecord(payload.id);
    const transfer = presentation?.transfer;
    if (!record || !transfer || transfer.phase !== 'preparing') return;
    if (transfer.generation !== payload.transferGeneration) return;
    if (transfer.targetHostId !== host.contents.id || transfer.targetGeneration !== host.generation) return;
    if (record.instanceId !== payload.instanceId || record.htmlRevision !== payload.htmlRevision) return;

    const entry = clearActiveTransfer(payload.id, transfer.generation);
    const committed = manager.commitTransfer(payload.id, transfer.generation);
    if (!committed?.ok) {
      if (entry) {
        if (entry.direction === 'detach') {
          const shell = shells.get(payload.id);
          if (shell && !shell.committed) destroyShell(shell);
        } else {
          cancelPrepareOnAttached(payload.id, entry.generation);
        }
        entry.resolve({ ok: false, status: 'rolled_back', reason: committed?.reason || 'commit_failed' });
      }
      return;
    }

    if (committed.direction === 'detach') {
      const shell = shells.get(payload.id);
      if (shell && !shell.destroyed) {
        shell.committed = true;
        shell.transferGeneration = null;
        shell.window.setTitle?.(committed.record.title);
        publishShellSnapshot(shell);
        focusShell(shell);
      }
      entry?.resolve({ ok: true, status: 'detached' });
    } else {
      const shell = shells.get(payload.id);
      if (shell) destroyShell(shell);
      entry?.resolve({ ok: true, status: 'reattached' });
    }
  }

  manager.setPlacementHandlers({
    detach(host, payload) {
      if (host.role !== 'attached' || !isValidCanvasId(payload?.id)) return;
      void detach(payload.id);
    },
    reattach(host, payload) {
      if (!isValidCanvasId(payload?.id)) return;
      if (host.role === 'detached' && host.canvasId !== payload.id) return;
      if (host.role === 'attached') {
        const presentation = manager.getPresentation(payload.id);
        if (!presentation || (presentation.placement !== 'detached' && presentation.transfer?.direction !== 'detach')) return;
      }
      void reattach(payload.id, { revealMain: true });
    },
    focus(host, payload) {
      if (host.role !== 'attached' || !isValidCanvasId(payload?.id)) return;
      focus(payload.id);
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
      if (shell && shell.committed && manager.isOwner(shell.webContents, record.id)) {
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
          shell.window.setTitle?.(change.record.title);
          publishShellSnapshot(shell);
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
        if (shell.committed) {
          if (!manager.isOwner(shell.webContents, id)) destroyShell(shell);
          else {
            const record = manager.getRecord(id);
            if (record) shell.window.setTitle?.(record.title);
            publishShellSnapshot(shell);
          }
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
    getDetachedIds() {
      return [...shells.values()].filter(shell => shell.committed && !shell.destroyed).map(shell => shell.canvasId);
    },
    getShell(id) {
      const shell = shells.get(id);
      return shell && !shell.destroyed
        ? { canvasId: shell.canvasId, window: shell.window, view: shell.view, committed: shell.committed } : null;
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
        if (!shell.destroyed && !shell.webContents.isDestroyed?.()) {
          shell.webContents.reloadIgnoringCache?.();
        }
      }
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      unsubscribeManager();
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
