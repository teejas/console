import { contextBridge, ipcRenderer } from 'electron';
import type { IpcRendererEvent } from 'electron';
import type {
  VoiceDesktopAppearance,
  VoiceDesktopCommandDetail,
  VoiceDesktopCommandName,
  VoiceDesktopCommandResult,
} from './types.d.ts';

const commands: ReadonlySet<string> = new Set([
  'toggle-mute', 'disconnect', 'set-mic', 'capabilities', 'microphone', 'refresh-microphones', 'chirp',
]);
const rendererClientErrorClasses: ReadonlySet<string> = new Set([
  'audio_device_not_found', 'audio_device_not_readable', 'audio_device_overconstrained', 'audio_device_error',
  'audio_track_ended', 'audio_track_muted', 'audio_context_failed', 'audio_input_silent', 'audio_capture_recovery_failed',
  'webrtc_failed', 'mic_denied', 'ice_timeout', 'data_channel_timeout', 'data_channel_closed',
  'session_start_timeout', 'autoplay_blocked', 'close_unconfirmed',
]);
const sessionIdPattern = /^[a-zA-Z0-9_.:-]{1,128}$/;
const unit = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;

function cleanAppearance(payload: unknown): VoiceDesktopAppearance | null {
  if (!payload || typeof payload !== 'object') return null;
  const record = payload as Record<string, unknown>;
  if (!unit(record.translucency) || !unit(record.bgAlpha) || !unit(record.panelAlpha)
      || !unit(record.bubbleAlpha) || !unit(record.controlAlpha)) {
    return null;
  }
  return Object.freeze({
    translucency: record.translucency,
    bgAlpha: record.bgAlpha,
    panelAlpha: record.panelAlpha,
    bubbleAlpha: record.bubbleAlpha,
    controlAlpha: record.controlAlpha,
  });
}

contextBridge.exposeInMainWorld('consoleVoiceDesktop', Object.freeze({
  onCommand(callback: (command: VoiceDesktopCommandName, detail?: VoiceDesktopCommandDetail) => VoiceDesktopCommandResult | Promise<VoiceDesktopCommandResult>): () => void {
    if (typeof callback !== 'function') throw new TypeError('Command callback required');
    const listener = async (_event: IpcRendererEvent, payload: unknown): Promise<void> => {
      if (!payload || typeof payload !== 'object') return;
      const record = payload as Record<string, unknown>;
      if (typeof record.command !== 'string' || !commands.has(record.command)
          || (record.id !== undefined && (typeof record.id !== 'string' || record.id.length > 64))) return;
      let detail: VoiceDesktopCommandDetail | undefined;
      if (record.command === 'set-mic') {
        if (typeof record.muted !== 'boolean' || typeof record.pttActive !== 'boolean' || typeof record.latched !== 'boolean'
            || (record.muted && (record.pttActive || record.latched)) || (record.pttActive && record.latched)) return;
        detail = { muted: record.muted, pttActive: record.pttActive, latched: record.latched };
      }
      if (record.command === 'microphone') {
        if (typeof record.deviceId !== 'string' || !record.deviceId || record.deviceId.length > 1024 || /[\u0000-\u001f\u007f]/.test(record.deviceId) || record.deviceId.trim() !== record.deviceId) return;
        detail = { deviceId: record.deviceId };
      }
      if (record.command === 'capabilities') {
        if (typeof record.pushToTalk !== 'boolean' || typeof record.warning !== 'string' || record.warning.length > 400) return;
        detail = { pushToTalk: record.pushToTalk, warning: record.warning };
      }
      let result: unknown;
      try { result = await callback(record.command as VoiceDesktopCommandName, ...(detail ? [detail] : [])); } catch {}
      const confirmed = typeof result === 'object' && result !== null && 'closed' in result && result.closed === true;
      if (record.id) ipcRenderer.send('voice:command-result', { id: record.id, confirmed });
    };
    ipcRenderer.on('voice:command', listener);
    return () => ipcRenderer.removeListener('voice:command', listener);
  },
  reportState(value: unknown): void {
    if (!value || typeof value !== 'object') return;
    const record = value as Record<string, unknown>;
    if (typeof record.phase !== 'string' || !['idle', 'connecting', 'connected', 'closing'].includes(record.phase)
        || typeof record.muted !== 'boolean' || typeof record.pttActive !== 'boolean' || (record.muted && record.pttActive)
        || (record.userAction !== undefined && record.userAction !== 'toggle-mute')) return;
    ipcRenderer.send('voice:state', { phase: record.phase, muted: record.muted, pttActive: record.pttActive,
      ...(record.userAction ? { userAction: record.userAction } : {}) });
  },
  getMicrophone(): Promise<unknown> { return ipcRenderer.invoke('voice:microphone'); },
  reportMicrophones(value: unknown): void {
    if (!Array.isArray(value) || value.length > 64 || value.some(d => !d || typeof d !== 'object'
        || typeof (d as Record<string, unknown>).deviceId !== 'string' || !(d as Record<string, unknown>).deviceId
        || ((d as Record<string, unknown>).deviceId as string).length > 1024
        || typeof (d as Record<string, unknown>).label !== 'string'
        || ((d as Record<string, unknown>).label as string).length > 200)) return;
    ipcRenderer.send('voice:microphones', value.map(d => {
      const item = d as { deviceId: string; label: string };
      return { deviceId: item.deviceId, label: item.label };
    }));
  },
  reportClientEvent(errorClass: unknown, sessionId?: unknown): void {
    if (typeof errorClass !== 'string' || !rendererClientErrorClasses.has(errorClass)) return;
    const sid = typeof sessionId === 'string' && sessionIdPattern.test(sessionId) ? sessionId : undefined;
    ipcRenderer.send('voice:client-event', { errorClass, ...(sid ? { sessionId: sid } : {}) });
  },
  getCapabilities(): Promise<unknown> { return ipcRenderer.invoke('voice:capabilities'); },
  getAppearance(): Promise<VoiceDesktopAppearance | null> { return ipcRenderer.invoke('voice:appearance').then(cleanAppearance); },
  onAppearance(callback: (appearance: VoiceDesktopAppearance) => void): () => void {
    if (typeof callback !== 'function') throw new TypeError('Appearance callback required');
    const listener = (_event: IpcRendererEvent, payload: unknown): void => {
      const appearance = cleanAppearance(payload);
      if (!appearance) return;
      try { callback(appearance); } catch {}
    };
    ipcRenderer.on('voice:appearance', listener);
    return () => ipcRenderer.removeListener('voice:appearance', listener);
  },
}));
