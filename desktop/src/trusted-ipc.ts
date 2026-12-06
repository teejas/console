import { sanitizeMicrophones } from './microphone-devices.ts';
import type {
  GuardIpcEvent,
  IpcMainLike,
  RegisterVoiceAndSettingsIpcOptions,
  TrustedIpcRegistrar,
} from './types.d.ts';

export function createTrustedIpc(
  ipcMain: IpcMainLike,
  isTrusted: (event: GuardIpcEvent) => boolean,
  untrustedMessage: string,
): TrustedIpcRegistrar {
  return Object.freeze({
    handle(channel: string, handler: (event: GuardIpcEvent, ...args: unknown[]) => unknown) {
      ipcMain.handle(channel, (event, ...args) => {
        if (!isTrusted(event)) throw new Error(untrustedMessage);
        return handler(event, ...args);
      });
    },
    on(channel: string, handler: (event: GuardIpcEvent, ...args: unknown[]) => void) {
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
}: RegisterVoiceAndSettingsIpcOptions): void {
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
  voiceIpc.on('voice:command-result', (_event, value) => {
    onCommandResult(value as { id?: unknown; confirmed?: unknown } | null | undefined);
  });

  settingsIpc.handle('settings:load', () => loadSettings());
  settingsIpc.on('settings:preview-appearance', (_event, value) => {
    if (!value || typeof value !== 'object') return;
    const translucency = (value as Record<string, unknown>).translucency;
    if (typeof translucency !== 'number' || !Number.isFinite(translucency)
        || translucency < 0 || translucency > 1) return;
    previewAppearance(translucency);
  });
  settingsIpc.handle('settings:save', (_event, patch) => saveSettings(patch));
}
