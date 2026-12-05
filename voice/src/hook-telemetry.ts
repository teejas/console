import path from 'node:path';
import { loadPrivateFile, voiceStateDir } from './config.mjs';
import { ensureStateDirectory, writePrivateText } from './private-state.ts';
import { createTelemetry } from './telemetry.mjs';

export interface HookTelemetryCloser {
  flush: (options?: { timeoutMs?: number }) => Promise<unknown>;
  close: (options?: { timeoutMs?: number }) => Promise<unknown>;
}

export interface HookTelemetryClient extends HookTelemetryCloser {
  log: (name: string, attributes?: Record<string, string | number | boolean>) => void;
  counter?: (name: string, value?: number, attributes?: Record<string, string | number | boolean>) => void;
}

export interface EmitHookErrorOptions {
  errorClass: string;
  identity: { sessionId?: string } | null;
  requestId?: string | null;
  env?: NodeJS.ProcessEnv;
  telemetry?: HookTelemetryClient | null;
  now?: () => number;
}

// Ephemeral hooks cannot wait for the SDK's periodic exporter. Keep draining
// within the command-hook deadline, and never change a tool policy decision.
export async function closeHookTelemetry(telemetry: HookTelemetryCloser): Promise<void> {
  try { await telemetry.flush({ timeoutMs: 200 }); } catch {}
  try { await telemetry.close({ timeoutMs: 200 }); } catch {}
}

const HOOK_ERROR_RATE_LIMIT_MS = 60_000;
const HOOK_ERROR_CLASS_RE = /^[a-z0-9_.-]{1,64}$/;
const lastHookErrorAt = new Map<string, number>();

function rateLimitFile(stateDir: string | null, errorClass: string): string | null {
  if (!stateDir || !HOOK_ERROR_CLASS_RE.test(errorClass)) return null;
  try {
    ensureStateDirectory(stateDir, { create: false });
    return path.join(stateDir, `hook-error-${errorClass}.ts`);
  } catch { return null; }
}

function readPersistedRateLimit(file: string | null): number | null {
  if (!file) return null;
  try {
    const ts = Number(loadPrivateFile(file, { exactMode: 0o600, requireOwner: true }).trim());
    return Number.isFinite(ts) ? ts : null;
  } catch { return null; }
}

/**
 * Emit a rate-limited hook.error log + counter for an authenticated hook identity.
 * Silent no-op when identity is null/missing or rate-limited within 60 s per errorClass.
 * Rate-limit timestamps are persisted in VOICE_STATE_DIR (when present) before loading
 * the OTel SDK so repeated CLI hook failures never pay SDK startup on every tool call.
 */
export async function emitHookError({ errorClass, identity, requestId = null, env = process.env, telemetry = null, now = Date.now }: EmitHookErrorOptions): Promise<boolean> {
  if (!identity || typeof errorClass !== 'string' || !HOOK_ERROR_CLASS_RE.test(errorClass)) return false;
  if (!telemetry && !env?.OTEL_EXPORTER_OTLP_ENDPOINT) return false;
  const ts = now();
  const stateDir = env?.VOICE_STATE_DIR ? path.resolve(env.VOICE_STATE_DIR) : (() => { try { return path.resolve(voiceStateDir(env)); } catch { return null; } })();
  const memKey = `${stateDir ?? ''}:${errorClass}`;
  const lastMem = lastHookErrorAt.get(memKey);
  if (lastMem !== undefined && ts >= lastMem && ts - lastMem < HOOK_ERROR_RATE_LIMIT_MS) return false;
  const file = rateLimitFile(stateDir, errorClass);
  const lastDisk = readPersistedRateLimit(file);
  if (lastDisk !== null && ts >= lastDisk && ts - lastDisk < HOOK_ERROR_RATE_LIMIT_MS) {
    lastHookErrorAt.set(memKey, lastDisk);
    return false;
  }
  lastHookErrorAt.set(memKey, ts);
  if (lastHookErrorAt.size > 64) {
    const oldest = lastHookErrorAt.keys().next().value;
    if (oldest !== undefined) lastHookErrorAt.delete(oldest);
  }
  if (file) {
    try { writePrivateText(file, `${ts}\n`); } catch {}
  }
  const ownsTelemetry = !telemetry;
  const resolved: HookTelemetryClient | null = telemetry ?? (env?.OTEL_EXPORTER_OTLP_ENDPOINT ? createTelemetry({ env }) : null);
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
