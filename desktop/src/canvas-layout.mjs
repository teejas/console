export const COLLAPSED_WIDTH = 32;
export const MIN_PANEL_WIDTH = 280;
export const MAX_PANEL_WIDTH = 1200;
export const DEFAULT_PANEL_WIDTH = 480;
export const MIN_VOICE_WIDTH = 360;

export function normalizePanelWidth(width) {
  return Number.isFinite(width)
    ? Math.min(MAX_PANEL_WIDTH, Math.max(MIN_PANEL_WIDTH, Math.round(width)))
    : DEFAULT_PANEL_WIDTH;
}

export function computePanelLayout({ width, height, openCount, collapsed, panelWidth = DEFAULT_PANEL_WIDTH,
  allowOverlay = false, minVoiceWidth = MIN_VOICE_WIDTH }) {
  const safeWidth = Number.isFinite(width) ? Math.max(0, Math.floor(width)) : 0;
  const safeHeight = Number.isFinite(height) ? Math.max(0, Math.floor(height)) : 0;
  let size = 0;
  let overlay = false;
  if (openCount > 0 && safeWidth > 0 && safeHeight > 0) {
    if (collapsed) size = Math.min(COLLAPSED_WIDTH, safeWidth);
    else {
      overlay = allowOverlay && safeWidth < minVoiceWidth + MIN_PANEL_WIDTH;
      size = Math.min(normalizePanelWidth(panelWidth),
        overlay ? safeWidth : Math.max(0, safeWidth - minVoiceWidth));
    }
  }
  return {
    canvasVisible: size > 0,
    voiceBounds: { x: 0, y: 0, width: overlay ? safeWidth : safeWidth - size, height: safeHeight },
    canvasBounds: { x: safeWidth - size, y: 0, width: size, height: safeHeight },
  };
}

// Own the normal-window baseline separately from the current, possibly extended,
// bounds. All geometry is in Electron DIP, including the display's work area.
export function createCanvasWindowLayout({ parentWindow, screen, applyLayout }) {
  let baseline = null;
  let lastBounds = null;
  let wasFixed = false;
  let updating = false;

  return {
    update({ openCount, collapsed, panelWidth }) {
      if (updating || parentWindow.isDestroyed?.() || parentWindow.isMinimized?.()) return;
      updating = true;
      try {
        const current = parentWindow.getBounds();
        const content = parentWindow.getContentBounds();
        const frameWidth = current.width - content.width;
        const fixed = parentWindow.isMaximized?.() || parentWindow.isFullScreen?.() || parentWindow.isSimpleFullScreen?.();
        const expanded = openCount > 0 && !collapsed;
        if (baseline && lastBounds && !fixed && !wasFixed) {
          // Preserve a user's moves and outer-window resizes while extended.
          baseline = {
            x: baseline.x + current.x - lastBounds.x,
            y: baseline.y + current.y - lastBounds.y,
            width: Math.max(frameWidth + 1, baseline.width + current.width - lastBounds.width),
            height: current.height,
          };
        }
        if (expanded && !baseline) baseline = { ...(fixed ? parentWindow.getNormalBounds() : current) };
        let target = current;
        let actualPanelWidth = panelWidth;
        if (!fixed && baseline) {
          const workArea = screen.getDisplayMatching(current).workArea;
          const available = workArea.width - baseline.width;
          // Keep the dashboard unchanged whenever a usable panel fits beside it.
          // Otherwise split, resorting to overlay only below both minimums.
          actualPanelWidth = Math.min(normalizePanelWidth(panelWidth), Math.max(MIN_PANEL_WIDTH, available));
          const width = expanded ? Math.min(workArea.width, baseline.width + actualPanelWidth) : Math.min(workArea.width, baseline.width);
          target = {
            ...baseline,
            x: Math.max(workArea.x, Math.min(baseline.x, workArea.x + workArea.width - width)),
            width,
          };
          if (Object.keys(target).some(key => target[key] !== current[key])) {
            // No animation, timers or renderer round-trip between the resize
            // and child layout. Synchronous resize/move callbacks are guarded.
            parentWindow.setBounds(target, false);
          }
        }
        const dimensions = parentWindow.getContentBounds();
        applyLayout(computePanelLayout({
          ...dimensions, openCount, collapsed, panelWidth: actualPanelWidth, allowOverlay: !fixed,
          minVoiceWidth: !fixed && baseline ? Math.min(MIN_VOICE_WIDTH, baseline.width - frameWidth) : MIN_VOICE_WIDTH,
        }));
        lastBounds = parentWindow.getBounds();
        wasFixed = !!fixed;
        if (!expanded && !fixed) baseline = null;
      } finally {
        updating = false;
      }
    },
  };
}
