export const COLLAPSED_WIDTH = 32;
export const MIN_PANEL_WIDTH = 360;
export const MAX_PANEL_WIDTH = Number.MAX_SAFE_INTEGER;
export const DEFAULT_PANEL_WIDTH = 531;
export const FULL_WIDTH_SNAP = 40;

export function normalizePanelWidth(width, windowWidth = MAX_PANEL_WIDTH, { snap = true } = {}) {
  const maximum = Number.isFinite(windowWidth) ? Math.max(0, Math.floor(windowWidth)) : 0;
  const minimum = Math.min(MIN_PANEL_WIDTH, maximum);
  const clamped = Math.min(maximum, Math.max(minimum, Math.round(Number.isFinite(width) ? width : DEFAULT_PANEL_WIDTH)));
  return snap && maximum - clamped <= FULL_WIDTH_SNAP ? maximum : clamped;
}

export function computePanelLayout({ width, height, openCount, collapsed, panelWidth = DEFAULT_PANEL_WIDTH }) {
  const safeWidth = Number.isFinite(width) ? Math.max(0, Math.floor(width)) : 0;
  const safeHeight = Number.isFinite(height) ? Math.max(0, Math.floor(height)) : 0;
  const size = openCount > 0 && safeHeight > 0
    ? (collapsed ? Math.min(COLLAPSED_WIDTH, safeWidth) : normalizePanelWidth(panelWidth, safeWidth, { snap: false })) : 0;
  return {
    canvasVisible: size > 0,
    voiceBounds: { x: 0, y: 0, width: safeWidth, height: safeHeight },
    canvasBounds: { x: safeWidth - size, y: 0, width: size, height: safeHeight },
    dimmed: !collapsed && size > 900 && size < safeWidth,
  };
}

// Child views overlay the dashboard; opening, closing and dragging never change
// the native window or the dashboard's content width.
export function createCanvasWindowLayout({ parentWindow, applyLayout }) {
  return {
    update(options) {
      if (parentWindow.isDestroyed?.() || parentWindow.isMinimized?.()) return;
      applyLayout(computePanelLayout({ ...parentWindow.getContentBounds(), ...options }));
    },
  };
}
