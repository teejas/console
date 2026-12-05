import { createTelemetry } from './telemetry.mjs';

// Ephemeral hooks cannot wait for the SDK's periodic exporter. Keep draining
// within the command-hook deadline, and never change a tool policy decision.
/** @param {{ flush: (options?: { timeoutMs?: number }) => Promise<unknown>, close: (options?: { timeoutMs?: number }) => Promise<unknown> }} telemetry */
export async function closeHookTelemetry(telemetry) {
  try { await telemetry.flush({ timeoutMs: 200 }); } catch {}
  try { await telemetry.close({ timeoutMs: 200 }); } catch {}
}

const HOOK_ERROR_RATE_LIMIT_MS = 60_000;
const lastHookErrorAt = new Map();

/**
 * Emit a rate-limited hook.error log + counter for an authenticated hook identity.
 * Silent no-op when identity is null/missing or rate-limited within 60 s per errorClass.
 * @param {{ errorClass: string, identity: { sessionId?: string } | null, requestId?: string | null, env?: NodeJS.ProcessEnv, telemetry?: any, now?: () => number }} options
 */
export async function emitHookError({ errorClass, identity, requestId = null, env = process.env, telemetry = null, now = Date.now }) {
  if (!identity || typeof errorClass !== 'string' || !errorClass) return false;
  const ts = now();
  const last = lastHookErrorAt.get(errorClass);
  if (last !== undefined && ts >= last && ts - last < HOOK_ERROR_RATE_LIMIT_MS) return false;
  lastHookErrorAt.set(errorClass, ts);
  if (lastHookErrorAt.size > 64) lastHookErrorAt.delete(lastHookErrorAt.keys().next().value);
  const ownsTelemetry = !telemetry;
  const resolved = telemetry ?? (env?.OTEL_EXPORTER_OTLP_ENDPOINT ? createTelemetry({ env }) : null);
  if (!resolved) return false;
  try {
    resolved.log('hook.error', {
      error_class: errorClass,
      ...(identity.sessionId ? { 'orch.session_id': identity.sessionId } : {}),
      ...(requestId ? { 'voice.request_id': requestId, correlation_id: requestId } : {}),
    });
    resolved.counter?.('hook.error', 1, { error_class: errorClass });
    return true;
  } finally {
    if (ownsTelemetry) await closeHookTelemetry(resolved);
  }
}
