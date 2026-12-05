import type {
  CanvasWindowLayout,
  CanvasWindowLayoutOptions,
  CanvasWindowLayoutUpdate,
  NormalizePanelWidthOptions,
  PanelLayout,
  PanelLayoutInput,
} from './types.d.ts';

export const COLLAPSED_WIDTH = 32;
export const DETACHED_RAIL_WIDTH = 240;
export const MIN_PANEL_WIDTH = 360;
export const MAX_PANEL_WIDTH = Number.MAX_SAFE_INTEGER;
export const DEFAULT_PANEL_WIDTH = 531;
export const FULL_WIDTH_SNAP = 40;

export function normalizePanelWidth(width: unknown, windowWidth: number = MAX_PANEL_WIDTH, { snap = true }: NormalizePanelWidthOptions = {}): number {
  const maximum = Number.isFinite(windowWidth) ? Math.max(0, Math.floor(windowWidth)) : 0;
  const minimum = Math.min(MIN_PANEL_WIDTH, maximum);
  const clamped = Math.min(maximum, Math.max(minimum, Math.round(typeof width === 'number' && Number.isFinite(width) ? width : DEFAULT_PANEL_WIDTH)));
  return snap && maximum - clamped <= FULL_WIDTH_SNAP ? maximum : clamped;
}

export function computePanelLayout({ width, height, openCount, detachedCount = 0, collapsed, panelWidth = DEFAULT_PANEL_WIDTH }: PanelLayoutInput): PanelLayout {
  const safeWidth = Number.isFinite(width) ? Math.max(0, Math.floor(width)) : 0;
  const safeHeight = Number.isFinite(height) ? Math.max(0, Math.floor(height)) : 0;
  const hasAttached = openCount > 0;
  const hasDetached = detachedCount > 0;
  let size = 0;
  if ((hasAttached || hasDetached) && safeHeight > 0) {
    if (collapsed) size = Math.min(COLLAPSED_WIDTH, safeWidth);
    else if (hasAttached) size = normalizePanelWidth(panelWidth, safeWidth, { snap: false });
    else size = Math.min(DETACHED_RAIL_WIDTH, safeWidth);
  }
  return {
    canvasVisible: size > 0,
    voiceBounds: { x: 0, y: 0, width: safeWidth, height: safeHeight },
    canvasBounds: { x: safeWidth - size, y: 0, width: size, height: safeHeight },
    dimmed: hasAttached && !collapsed && size > 900 && size < safeWidth,
  };
}

export function createCanvasWindowLayout({ parentWindow, applyLayout }: CanvasWindowLayoutOptions): CanvasWindowLayout {
  return {
    update(options: CanvasWindowLayoutUpdate) {
      if (parentWindow.isDestroyed?.() || parentWindow.isMinimized?.()) return;
      applyLayout(computePanelLayout({ ...parentWindow.getContentBounds(), ...options }));
    },
  };
}
