'use strict';
const { contextBridge, ipcRenderer } = require('electron');

function sanitizePatch(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new TypeError('Settings payload must be an object.');
  }
  const clean = {};
  if (patch.appearance !== undefined) {
    if (!patch.appearance || typeof patch.appearance !== 'object' || Array.isArray(patch.appearance)) {
      throw new TypeError('Invalid appearance update.');
    }
    clean.appearance = { translucency: patch.appearance.translucency };
  }
  if (patch.ptt !== undefined) {
    if (!patch.ptt || typeof patch.ptt !== 'object' || Array.isArray(patch.ptt)) {
      throw new TypeError('Invalid push-to-talk update.');
    }
    clean.ptt = {
      ...(patch.ptt.modifier !== undefined ? { modifier: patch.ptt.modifier } : {}),
      ...(patch.ptt.holdDelayMs !== undefined ? { holdDelayMs: patch.ptt.holdDelayMs } : {}),
      ...(patch.ptt.doubleTapMs !== undefined ? { doubleTapMs: patch.ptt.doubleTapMs } : {}),
    };
  }
  if (patch.muteShortcut !== undefined) clean.muteShortcut = patch.muteShortcut;
  return clean;
}

contextBridge.exposeInMainWorld('consoleDesktopSettings', Object.freeze({
  load() { return ipcRenderer.invoke('settings:load'); },
  save(patch) { return ipcRenderer.invoke('settings:save', sanitizePatch(patch)); },
  previewAppearance(translucency) {
    if (typeof translucency !== 'number' || !Number.isFinite(translucency) || translucency < 0 || translucency > 1) return;
    ipcRenderer.send('settings:preview-appearance', { translucency });
  },
}));
