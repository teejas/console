// Voice's public entrypoint cannot widen its attribute contract or service identity.
import { createTelemetry as createTelemetryCore, safeAttributes as filterAttributes } from '../../observability/telemetry-core.mjs';
import { VOICE_SAFE_ATTRIBUTE_KEYS } from '../../observability/safe-attributes.mjs';
export { parseTraceparent, formatTraceparent, TRANSCRIPT_BODY_MAX_BYTES } from '../../observability/telemetry-core.mjs';
export const SAFE_ATTRIBUTE_KEYS = VOICE_SAFE_ATTRIBUTE_KEYS;

/** @param {Record<string, any>} [attributes] */
export function safeAttributes(attributes = {}) {
  return filterAttributes(attributes, VOICE_SAFE_ATTRIBUTE_KEYS);
}

/** @param {Parameters<typeof createTelemetryCore>[0]} [options] */
export function createTelemetry(options = {}) {
  return createTelemetryCore({ ...options, serviceName: 'console-voice', scopeName: 'console.voice', allowedKeys: VOICE_SAFE_ATTRIBUTE_KEYS });
}
