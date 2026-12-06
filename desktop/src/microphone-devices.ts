import { validMicrophoneId } from './config.ts';
import type { VoiceDesktopMicrophoneDevice } from './types.d.ts';

export function sanitizeMicrophones(value: unknown): VoiceDesktopMicrophoneDevice[] | null {
  if (!Array.isArray(value) || value.length > 64) return null;
  const seen = new Set<string>();
  const clean: VoiceDesktopMicrophoneDevice[] = [];
  for (const device of value) {
    if (!device || typeof device !== 'object') return null;
    const record = device as Record<string, unknown>;
    if (!validMicrophoneId(record.deviceId) || typeof record.label !== 'string' || record.label.length > 200) return null;
    if (record.deviceId === 'default' || seen.has(record.deviceId)) continue;
    seen.add(record.deviceId);
    clean.push({ deviceId: record.deviceId, label: record.label.replace(/[\u0000-\u001f\u007f]/g, '') });
  }
  return clean;
}
