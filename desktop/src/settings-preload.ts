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
  if (patch.microphone !== undefined) {
    if (!patch.microphone || typeof patch.microphone !== 'object' || Array.isArray(patch.microphone)) throw new TypeError('Invalid microphone update.');
    clean.microphone = { deviceId: patch.microphone.deviceId };
  }
  if (patch.muteShortcut !== undefined) clean.muteShortcut = patch.muteShortcut;
  return clean;
}

contextBridge.exposeInMainWorld('consoleDesktopSettings', Object.freeze({
  load() { return ipcRenderer.invoke('settings:load'); },
  save(patch) { return ipcRenderer.invoke('settings:save', sanitizePatch(patch)); },
  onMicrophones(callback) {
    if (typeof callback !== 'function') throw new TypeError('Microphone callback required');
    const listener = (_event, value) => {
      if (!Array.isArray(value) || value.length > 64 || value.some(d => !d || typeof d.deviceId !== 'string' || !d.deviceId || d.deviceId.length > 1024 || typeof d.label !== 'string' || d.label.length > 200)) return;
      try { callback(value.map(d => ({ deviceId: d.deviceId, label: d.label }))); } catch {}
    };
    ipcRenderer.on('settings:microphones', listener);
    return () => ipcRenderer.removeListener('settings:microphones', listener);
  },
  previewAppearance(translucency) {
    if (typeof translucency !== 'number' || !Number.isFinite(translucency) || translucency < 0 || translucency > 1) return;
    ipcRenderer.send('settings:preview-appearance', { translucency });
  },
}));
