import { sanitizeMicrophones } from './microphone-devices.mjs';

export function createTrustedIpc(ipcMain, isTrusted, untrustedMessage) {
  return Object.freeze({
    handle(channel, handler) {
      ipcMain.handle(channel, (event, ...args) => {
        if (!isTrusted(event)) throw new Error(untrustedMessage);
        return handler(event, ...args);
      });
    },
    on(channel, handler) {
      ipcMain.on(channel, (event, ...args) => {
        if (!isTrusted(event)) return;
        handler(event, ...args);
      });
    },
  });
}

export function registerVoiceAndSettingsIpc({
  ipcMain,
  isTrustedVoice,
  isTrustedSettings,
  getCapabilities,
  getAppearance,
  getMicrophone,
  onMicrophones,
  onState,
  onClientEvent,
  onCommandResult,
  loadSettings,
  previewAppearance,
  saveSettings,
}) {
  const voiceIpc = createTrustedIpc(ipcMain, isTrustedVoice, 'Untrusted voice frame');
  const settingsIpc = createTrustedIpc(ipcMain, isTrustedSettings, 'Untrusted settings frame');

  voiceIpc.handle('voice:capabilities', () => getCapabilities());
  voiceIpc.handle('voice:appearance', () => getAppearance());
  voiceIpc.handle('voice:microphone', () => getMicrophone());
  voiceIpc.on('voice:microphones', (_event, value) => {
    const devices = sanitizeMicrophones(value);
    if (!devices) return;
    onMicrophones(devices);
  });
  voiceIpc.on('voice:state', (_event, value) => { onState(value); });
  voiceIpc.on('voice:client-event', (_event, value) => { onClientEvent(value); });
  voiceIpc.on('voice:command-result', (_event, value) => { onCommandResult(value); });

  settingsIpc.handle('settings:load', () => loadSettings());
  settingsIpc.on('settings:preview-appearance', (_event, value) => {
    if (typeof value?.translucency !== 'number' || !Number.isFinite(value.translucency)
        || value.translucency < 0 || value.translucency > 1) return;
    previewAppearance(value.translucency);
  });
  settingsIpc.handle('settings:save', (_event, patch) => saveSettings(patch));
}
