import { validMicrophoneId } from './config.mjs';

// Device labels/IDs are local renderer data, never command text or telemetry.
export function sanitizeMicrophones(value) {
  if (!Array.isArray(value) || value.length > 64) return null;
  const seen = new Set();
  const clean = [];
  for (const device of value) {
    if (!device || !validMicrophoneId(device.deviceId) || typeof device.label !== 'string' || device.label.length > 200) return null;
    if (device.deviceId === 'default' || seen.has(device.deviceId)) continue;
    seen.add(device.deviceId);
    clean.push({ deviceId: device.deviceId, label: device.label.replace(/[\u0000-\u001f\u007f]/g, '') });
  }
  return clean;
}
