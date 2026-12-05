// Voice's public entrypoint cannot widen its attribute contract or service identity.
import {
  createVoiceTelemetryForWrapper as createTelemetryCore,
  safeAttributes as filterAttributes,
  type SafeAttributes,
  type TelemetryClient,
  type TelemetryOptions,
} from '../../observability/telemetry-core.ts';
import { VOICE_SAFE_ATTRIBUTE_KEYS } from '../../observability/safe-attributes.ts';
export {
  parseTraceparent,
  formatTraceparent,
  TRANSCRIPT_BODY_MAX_BYTES,
  type SafeAttributeValue,
  type SafeAttributes,
  type TelemetryClient,
  type TelemetryDrop,
  type TelemetryLogContext,
  type TelemetryOptions,
  type TelemetrySpan,
  type TelemetrySpanOptions,
  type TelemetryTimeoutOptions,
  type TraceContext,
} from '../../observability/telemetry-core.ts';
export const SAFE_ATTRIBUTE_KEYS = VOICE_SAFE_ATTRIBUTE_KEYS;

export function safeAttributes(attributes: Record<string, unknown> = {}): SafeAttributes {
  return filterAttributes(attributes, VOICE_SAFE_ATTRIBUTE_KEYS);
}

export function createTelemetry(options: TelemetryOptions = {}): TelemetryClient {
  return createTelemetryCore(options);
}
