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
]);

export const RENDERER_CLIENT_ERROR_CLASSES = Object.freeze(new Set([
  'audio_device_not_found',
  'audio_device_not_readable',
  'audio_device_overconstrained',
  'audio_device_error',
  'audio_track_ended',
  'audio_track_muted',
  'audio_context_failed',
  'audio_input_silent',
  'audio_capture_recovery_failed',
  'webrtc_failed',
  'mic_denied',
  'ice_timeout',
  'data_channel_timeout',
  'data_channel_closed',
  'session_start_timeout',
  'autoplay_blocked',
  'close_unconfirmed',
]));

const CLIENT_ERROR_SET = new Set(CLIENT_ERROR_CLASSES);
const SESSION_ID_PATTERN = /^[a-zA-Z0-9_.:-]{1,128}$/;

/** @param {unknown} value */
function cleanSessionId(value) {
  return typeof value === 'string' && SESSION_ID_PATTERN.test(value) ? value : null;
}

/** @param {{ serviceName?: string, name?: string, reason?: string } | null | undefined} details */
export function classifyChildProcessGone(details) {
  if (!details || details.reason === 'clean-exit') return null;
  const serviceName = typeof details.serviceName === 'string' ? details.serviceName : '';
  const name = typeof details.name === 'string' ? details.name : '';
  if (serviceName === 'audio.mojom.AudioService' || /audio/i.test(serviceName) || /audio/i.test(name)) {
    return 'audio_service_gone';
  }
  return 'child_process_gone';
}

/** @param {{ reason?: string } | null | undefined} details */
export function classifyRenderProcessGone(details) {
  const reason = typeof details?.reason === 'string' ? details.reason : '';
  if (reason === 'clean-exit') return null;
  if (reason === 'crashed' || reason === 'launch-failed') return 'renderer_gone_crashed';
  if (reason === 'oom') return 'renderer_gone_oom';
  if (reason === 'killed') return 'renderer_gone_killed';
  return 'renderer_gone_other';
}

/** @param {string | null | undefined} reason */
export function classifyPttHelperReason(reason) {
  if (reason === 'helper_stopped') return 'ptt_helper_stopped';
  if (reason === 'helper_timeout') return 'ptt_helper_timeout';
  if (reason === 'helper_unavailable') return 'ptt_helper_unavailable';
  if (reason === 'input_monitoring_required') return 'ptt_input_monitoring_required';
  return null;
}

/**
 * Lightweight main-process telemetry forwarder (zero Electron OTel SDK).
 * @param {{ origin: string, fetchImpl: typeof fetch, timeoutMs?: number, onWarn?: (message: string) => void }} options
 */
export function createTelemetryClient({ origin, fetchImpl, timeoutMs = 1500, onWarn = () => {} }) {
  /**
   * @param {string} errorClass
   * @param {'desktop_main' | 'desktop_renderer'} source
   * @param {unknown} sessionId
   */
  async function send(errorClass, source, sessionId) {
    const cleanSid = cleanSessionId(sessionId);
    const body = { errorClass, source, ...(cleanSid ? { sessionId: cleanSid } : {}) };
    try {
      const res = await fetchImpl(`${origin}/api/client-event`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: origin,
        },
        body: JSON.stringify(body),
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.timeout(timeoutMs),
      });
      void res.body?.cancel?.().catch(() => {});
      if (!res.ok) {
        onWarn(`[telemetry] client-event status=${res.status}`);
        return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  return Object.freeze({
    /** @param {string} errorClass @param {string | null} [sessionId] */
    report(errorClass, sessionId = null) {
      if (typeof errorClass !== 'string' || !CLIENT_ERROR_SET.has(errorClass)) return Promise.resolve(false);
      return send(errorClass, 'desktop_main', sessionId);
    },
    /** @param {unknown} payload */
    reportFromRenderer(payload) {
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return Promise.resolve(false);
      const record = /** @type {Record<string, unknown>} */ (payload);
      if (typeof record.errorClass !== 'string' || !RENDERER_CLIENT_ERROR_CLASSES.has(record.errorClass)) {
        return Promise.resolve(false);
      }
      return send(record.errorClass, 'desktop_renderer', record.sessionId);
    },
  });
}
