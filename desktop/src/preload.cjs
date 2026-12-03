'use strict';
const { contextBridge, ipcRenderer } = require('electron');
const commands = new Set(['toggle-mute', 'disconnect', 'set-mic', 'capabilities']);
const unit = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;

function cleanAppearance(payload) {
  if (!payload || typeof payload !== 'object' || !unit(payload.translucency)
      || !unit(payload.bgAlpha) || !unit(payload.panelAlpha) || !unit(payload.bubbleAlpha) || !unit(payload.controlAlpha)) {
    return null;
  }
  return Object.freeze({
    translucency: payload.translucency,
    bgAlpha: payload.bgAlpha,
    panelAlpha: payload.panelAlpha,
    bubbleAlpha: payload.bubbleAlpha,
    controlAlpha: payload.controlAlpha,
  });
}

contextBridge.exposeInMainWorld('consoleVoiceDesktop', Object.freeze({
  onCommand(callback) {
    if (typeof callback !== 'function') throw new TypeError('Command callback required');
    const listener = async (_event, payload) => {
      if (!payload || !commands.has(payload.command)
          || (payload.id !== undefined && (typeof payload.id !== 'string' || payload.id.length > 64))) return;
      let detail;
      if (payload.command === 'set-mic') {
        if (typeof payload.muted !== 'boolean' || typeof payload.pttActive !== 'boolean' || typeof payload.latched !== 'boolean'
            || (payload.muted && (payload.pttActive || payload.latched)) || (payload.pttActive && payload.latched)) return;
        detail = { muted: payload.muted, pttActive: payload.pttActive, latched: payload.latched };
      }
      if (payload.command === 'capabilities') {
        if (typeof payload.pushToTalk !== 'boolean' || typeof payload.warning !== 'string' || payload.warning.length > 400) return;
        detail = { pushToTalk: payload.pushToTalk, warning: payload.warning };
      }
      let result;
      try { result = await callback(payload.command, ...(detail ? [detail] : [])); } catch {}
      if (payload.id) ipcRenderer.send('voice:command-result', { id: payload.id, confirmed: result?.closed === true });
    };
    ipcRenderer.on('voice:command', listener);
    return () => ipcRenderer.removeListener('voice:command', listener);
  },
  reportState(value) {
    if (!value || !['idle', 'connecting', 'connected', 'closing'].includes(value.phase)
        || typeof value.muted !== 'boolean' || typeof value.pttActive !== 'boolean' || (value.muted && value.pttActive)
        || (value.userAction !== undefined && value.userAction !== 'toggle-mute')) return;
    ipcRenderer.send('voice:state', { phase: value.phase, muted: value.muted, pttActive: value.pttActive,
      ...(value.userAction ? { userAction: value.userAction } : {}) });
  },
  getCapabilities() { return ipcRenderer.invoke('voice:capabilities'); },
  getAppearance() { return ipcRenderer.invoke('voice:appearance').then(cleanAppearance); },
  onAppearance(callback) {
    if (typeof callback !== 'function') throw new TypeError('Appearance callback required');
    const listener = (_event, payload) => {
      const appearance = cleanAppearance(payload);
      if (!appearance) return;
      try { callback(appearance); } catch {}
    };
    ipcRenderer.on('voice:appearance', listener);
    return () => ipcRenderer.removeListener('voice:appearance', listener);
  },
}));
