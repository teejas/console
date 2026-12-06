import { contextBridge, ipcRenderer } from 'electron';
import type { IpcRendererEvent } from 'electron';
import type { DesktopSettingsPatch, VoiceDesktopMicrophoneDevice } from './types.d.ts';

function sanitizePatch(patch: unknown): DesktopSettingsPatch {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new TypeError('Settings payload must be an object.');
  }
  const record = patch as Record<string, unknown>;
  const clean: DesktopSettingsPatch = {};
  if (record.appearance !== undefined) {
    if (!record.appearance || typeof record.appearance !== 'object' || Array.isArray(record.appearance)) {
      throw new TypeError('Invalid appearance update.');
    }
    const appearance = record.appearance as Record<string, unknown>;
    clean.appearance = { translucency: appearance.translucency };
  }
  if (record.ptt !== undefined) {
    if (!record.ptt || typeof record.ptt !== 'object' || Array.isArray(record.ptt)) {
      throw new TypeError('Invalid push-to-talk update.');
    }
    const ptt = record.ptt as Record<string, unknown>;
    clean.ptt = {
      ...(ptt.modifier !== undefined ? { modifier: ptt.modifier } : {}),
      ...(ptt.holdDelayMs !== undefined ? { holdDelayMs: ptt.holdDelayMs } : {}),
      ...(ptt.doubleTapMs !== undefined ? { doubleTapMs: ptt.doubleTapMs } : {}),
    };
  }
  if (record.microphone !== undefined) {
    if (!record.microphone || typeof record.microphone !== 'object' || Array.isArray(record.microphone)) throw new TypeError('Invalid microphone update.');
    const microphone = record.microphone as Record<string, unknown>;
    clean.microphone = { deviceId: microphone.deviceId };
  }
  if (record.muteShortcut !== undefined) clean.muteShortcut = record.muteShortcut;
  return clean;
}

contextBridge.exposeInMainWorld('consoleDesktopSettings', Object.freeze({
  load(): Promise<unknown> { return ipcRenderer.invoke('settings:load'); },
  save(patch: unknown): Promise<unknown> { return ipcRenderer.invoke('settings:save', sanitizePatch(patch)); },
  onMicrophones(callback: (devices: VoiceDesktopMicrophoneDevice[]) => void): () => void {
    if (typeof callback !== 'function') throw new TypeError('Microphone callback required');
    const listener = (_event: IpcRendererEvent, value: unknown): void => {
      if (!Array.isArray(value) || value.length > 64 || value.some(d => !d || typeof d !== 'object'
          || typeof (d as Record<string, unknown>).deviceId !== 'string' || !(d as Record<string, unknown>).deviceId
          || ((d as Record<string, unknown>).deviceId as string).length > 1024
          || typeof (d as Record<string, unknown>).label !== 'string'
          || ((d as Record<string, unknown>).label as string).length > 200)) return;
      try {
        callback(value.map(d => {
          const item = d as { deviceId: string; label: string };
          return { deviceId: item.deviceId, label: item.label };
        }));
      } catch {}
    };
    ipcRenderer.on('settings:microphones', listener);
    return () => ipcRenderer.removeListener('settings:microphones', listener);
  },
  previewAppearance(translucency: unknown): void {
    if (typeof translucency !== 'number' || !Number.isFinite(translucency) || translucency < 0 || translucency > 1) return;
    ipcRenderer.send('settings:preview-appearance', { translucency });
  },
}));
