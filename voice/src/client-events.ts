import { containsSecret } from './secret-redaction.ts';

export const CLIENT_EVENT_SOURCES = Object.freeze([
  'desktop_main',
  'desktop_renderer',
  'browser',
] as const);

export type ClientEventSource = (typeof CLIENT_EVENT_SOURCES)[number];

export const CLIENT_ERROR_CLASSES = Object.freeze([
  // Audio / CoreAudio — main process (2)
  'audio_service_gone',
  'mic_os_permission_denied',
  // Audio / CoreAudio — renderer / browser (9)
  'audio_device_not_found',
  'audio_device_not_readable',
  'audio_device_overconstrained',
  'audio_device_error',
  'audio_track_ended',
  'audio_track_muted',
  'audio_context_failed',
  'audio_input_silent',
  'audio_capture_recovery_failed',
  // Browser WebRTC & session (8)
  'webrtc_failed',
  'mic_denied',
  'ice_timeout',
  'data_channel_timeout',
  'data_channel_closed',
  'session_start_timeout',
  'autoplay_blocked',
  'close_unconfirmed',
  // Electron main / voice view (6)
  'renderer_gone_crashed',
  'renderer_gone_oom',
  'renderer_gone_killed',
  'renderer_gone_other',
  'child_process_gone',
  'app_start_failed',
  // Canvas (4)
  'canvas_renderer_gone',
  'canvas_crash_loop',
  'canvas_subframe_recovery',
  'canvas_sse_error',
  // PTT helper (4)
  'ptt_helper_stopped',
  'ptt_helper_timeout',
  'ptt_helper_unavailable',
  'ptt_input_monitoring_required',
] as const);

export type ClientErrorClass = (typeof CLIENT_ERROR_CLASSES)[number];

const CLIENT_ERROR_SET: ReadonlySet<string> = new Set(CLIENT_ERROR_CLASSES);
const CLIENT_SOURCE_SET: ReadonlySet<string> = new Set(CLIENT_EVENT_SOURCES);
const ALLOWED_BODY_KEYS: ReadonlySet<string> = new Set(['errorClass', 'source', 'sessionId']);
const SESSION_ID_PATTERN = /^[a-zA-Z0-9_.:-]{1,128}$/;

export interface ParsedClientEvent {
  errorClass: ClientErrorClass;
  source: ClientEventSource;
  sessionId?: string;
}

export function parseClientEventPayload(body: unknown): ParsedClientEvent | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const record = body as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!ALLOWED_BODY_KEYS.has(key)) return null;
  }
  const { errorClass, source, sessionId } = record;
  if (typeof errorClass !== 'string' || !CLIENT_ERROR_SET.has(errorClass)) return null;
  if (typeof source !== 'string' || !CLIENT_SOURCE_SET.has(source)) return null;
  if (sessionId !== undefined && sessionId !== null) {
    if (typeof sessionId !== 'string' || !SESSION_ID_PATTERN.test(sessionId) || containsSecret(sessionId)) {
      return null;
    }
    return {
      errorClass: errorClass as ClientErrorClass,
      source: source as ClientEventSource,
      sessionId,
    };
  }
  return {
    errorClass: errorClass as ClientErrorClass,
    source: source as ClientEventSource,
  };
}

export interface ClientEventRateLimitOptions {
  limit?: number;
  windowMs?: number;
  now?: () => number;
}

export interface ClientEventRateLimitResult {
  allowed: boolean;
  retryAfterSec: number;
}

export interface ClientEventRateLimiter {
  allow: () => ClientEventRateLimitResult;
}

export function createClientEventRateLimiter({
  limit = 60,
  windowMs = 60_000,
  now = Date.now,
}: ClientEventRateLimitOptions = {}): ClientEventRateLimiter {
  const timestamps: number[] = [];
  return {
    allow(): ClientEventRateLimitResult {
      const ts = now();
      const cutoff = ts - windowMs;
      while (timestamps.length > 0 && timestamps[0] <= cutoff) timestamps.shift();
      if (timestamps.length >= limit) {
        const retryMs = Math.max(1000, timestamps[0] + windowMs - ts);
        return { allowed: false, retryAfterSec: Math.ceil(retryMs / 1000) };
      }
      timestamps.push(ts);
      return { allowed: true, retryAfterSec: 0 };
    },
  };
}
