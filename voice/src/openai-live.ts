import { pcm16Rms } from './floor-gate.ts';
import { buildM4aBackendInstructions, buildM4aInstructions, buildM4bInstructions } from './prompts.ts';

import type { VoiceConfig } from './config.ts';

interface UpstreamDetails {
  errorClass?: string;
  upstreamStatus?: number;
  upstreamCode?: string;
  type?: string;
  requestId?: string;
}

interface SessionInput {
  mode: unknown;
  sdp: unknown;
  config: Pick<VoiceConfig, 'voice' | 'responsesModel'> & Record<string, unknown>;
}

interface SessionPayload {
  session: {
    model: string;
    audio: { output: { voice: string } };
    instructions: string;
    delegation: {
      type: string;
      responses?: { model: string; instructions: string; tools: { type: string }[]; tool_choice: string };
    };
    client?: { data_channel: { allowed_client_events: string[] } };
  };
  transport: { type: string; sdp: string };
}

interface UpstreamPayload {
  error?: { code?: unknown; type?: unknown };
  session?: { id?: unknown };
  transport?: { sdp?: unknown };
}

export interface SidebandEvent {
  type: string;
  event_id?: string;
  usage?: { seconds?: number };
  delegation?: { target?: string; id?: string };
  reason?: string;
  audio?: unknown;
  data?: unknown;
  delta?: unknown;
  start_ms?: number;
  end_ms?: number;
  [key: string]: unknown;
}

export interface AudioActivity {
  role: 'user' | 'assistant';
  rms: number;
  startMs: number | null;
  endMs: number | null;
}

interface SidebandSocket {
  readyState?: number;
  send?: (data: string) => void;
  close: () => void;
  addEventListener: (type: string, listener: (event: Event) => void) => void;
}

export interface SidebandSocketConstructor {
  new (url: string, options: { headers: { Authorization: string } }): SidebandSocket;
}

interface SidebandOptions {
  sessionId: string;
  apiKey: string;
  onEvent?: (event: SidebandEvent) => void;
  onClose?: (event: { code: number }) => void;
  onError?: (error: UpstreamError) => void;
  onParseError?: (errorClass: string) => void;
  onAudioActivity?: ((activity: AudioActivity) => void) | null;
  WebSocketImpl?: SidebandSocketConstructor | typeof WebSocket;
  sessionStarted?: boolean;
}

export class InvalidSessionInput extends Error {}

export class UpstreamError extends Error {
  declare status: number;
  declare errorClass: string | undefined;
  declare upstreamStatus: number | undefined;
  declare upstreamCode: string | undefined;
  declare type: string | undefined;
  declare requestId: string | undefined;

  constructor(status: number, safeMessage = 'Voice service request failed', details: UpstreamDetails = {}) {
    super(safeMessage);
    this.name = 'UpstreamError';
    this.status = status;
    this.errorClass = details.errorClass;
    Object.assign(this, details);
  }

  toJSON() {
    return { name: this.name, status: this.status, message: this.message,
      upstreamStatus: this.upstreamStatus, upstreamCode: this.upstreamCode,
      type: this.type, requestId: this.requestId };
  }
}

export function buildSessionPayload({ mode, sdp, config }: SessionInput): SessionPayload {
  if (typeof sdp !== 'string' || !sdp.startsWith('v=0')) {
    throw new InvalidSessionInput('A non-empty SDP offer starting with v=0 is required');
  }
  if (mode !== 'responses' && mode !== 'client') {
    throw new InvalidSessionInput('Unsupported delegation mode');
  }
  const session: SessionPayload['session'] = {
    model: 'gpt-live-1.1',
    audio: { output: { voice: config.voice } },
    instructions: mode === 'client' ? buildM4bInstructions() : buildM4aInstructions(),
    delegation: mode === 'responses' ? {
      type: 'responses',
      responses: {
        model: config.responsesModel,
        instructions: buildM4aBackendInstructions(),
        tools: [{ type: 'web_search' }],
        tool_choice: 'auto',
      },
    } : { type: 'client' },
  };
  if (mode === 'client') {
    session.client = { data_channel: { allowed_client_events: [
      'session.close', 'session.input_audio.mute', 'session.input_audio.unmute',
    ] } };
  }
  return { session, transport: { type: 'webrtc', sdp } };
}

export async function createLiveWebRTCSession({ apiKey, mode, sdp, config, fetchImpl = fetch }: SessionInput & { apiKey: string; fetchImpl?: typeof fetch }) {
  const payload = buildSessionPayload({ mode, sdp, config });
  try {
    const response = await fetchImpl('https://api.openai.com/v1/live/sessions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(20_000),
    });
    if (response.status < 200 || response.status >= 300) {
      let body: UpstreamPayload | undefined;
      try { body = await response.json() as UpstreamPayload; } catch {}
      const safeField = (value: unknown, pattern: RegExp) => typeof value === 'string' && pattern.test(value)
        && (!apiKey || !value.includes(apiKey)) ? value : undefined;
      throw new UpstreamError(response.status, 'Voice service rejected the session request', {
        upstreamStatus: response.status,
        upstreamCode: safeField(body?.error?.code, /^[a-z0-9_.-]{1,64}$/),
        type: safeField(body?.error?.type, /^[a-z0-9_.-]{1,64}$/),
        requestId: safeField(response.headers.get('x-request-id'), /^[a-zA-Z0-9_.:-]{1,128}$/),
      });
    }
    const result = await response.json() as UpstreamPayload;
    const id = result?.session?.id;
    const answer = result?.transport?.sdp;
    if (typeof id !== 'string' || !id.trim() || typeof answer !== 'string' || !answer.startsWith('v=0')
        || (apiKey && (id.includes(apiKey) || answer.includes(apiKey)))) {
      throw new UpstreamError(502, 'Voice service returned an invalid session');
    }
    return { session: { id }, transport: { type: 'webrtc', sdp: answer } };
  } catch (error) {
    if (error instanceof UpstreamError) throw error;
    if ((error as Error | null)?.name === 'TimeoutError' || (error as Error | null)?.name === 'AbortError') {
      throw new UpstreamError(504, 'Voice service request timed out');
    }
    throw new UpstreamError(502, 'Voice service request failed');
  }
}

export function attachSideband({ sessionId, apiKey, onEvent = () => {}, onClose = () => {},
  onError = () => {}, onParseError = (_errorClass) => {}, onAudioActivity = null, WebSocketImpl = WebSocket, sessionStarted = false }: SidebandOptions) {
  const socket = new (WebSocketImpl as SidebandSocketConstructor)(`wss://api.openai.com/v1/live/sessions/${encodeURIComponent(sessionId)}/attach`,
    { headers: { Authorization: `Bearer ${apiKey}` } });
  let opened = false, started = sessionStarted, disposed = false, closed = false, closing = false, closeSent = false;
  const seen = new Set<string>();
  let readyResolve!: () => void, readyReject!: (error: UpstreamError) => void;
  const ready = new Promise<void>((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
  const failure = (errorClass = 'sideband_ws_error') => new UpstreamError(502, 'Voice sideband connection failed', { errorClass });
  const timer = setTimeout(() => { const err = failure('sideband_timeout'); readyReject(err); onError(err); dispose(); }, 10_000);
  function send(event: { type: string; [key: string]: unknown }) {
    if (disposed || closed || !started || socket.readyState !== 1) return false;
    socket.send!(JSON.stringify(event));
    return true;
  }
  function requestClose() {
    closing = true;
    if (closeSent) return true;
    closeSent = send({ type: 'session.close' });
    return closeSent;
  }
  function dispose() {
    if (disposed) return;
    disposed = true; clearTimeout(timer);
    if (!opened) readyReject(failure('sideband_ws_error'));
    try { socket.close(); } catch {}
  }
  socket.addEventListener('open', () => { opened = true; clearTimeout(timer); readyResolve(); if (closing && started) requestClose(); });
  socket.addEventListener('message', message => {
    if (disposed) return;
    let event: SidebandEvent;
    try { event = JSON.parse((message as MessageEvent).data) as SidebandEvent; } catch { onParseError('invalid_json'); return; }
    if (!event || typeof event.type !== 'string') return;
    if (event.type === 'session.input_audio.append' || event.type === 'session.output_audio.delta') {
      if (onAudioActivity) {
        const role = event.type === 'session.input_audio.append' ? 'user' : 'assistant';
        const payload = role === 'user'
          ? (typeof event.audio === 'string' ? event.audio : typeof event.data === 'string' ? event.data : typeof event.delta === 'string' ? event.delta : '')
          : (typeof event.delta === 'string' ? event.delta : typeof event.data === 'string' ? event.data : typeof event.audio === 'string' ? event.audio : '');
        onAudioActivity({
          role,
          rms: pcm16Rms(payload),
          startMs: Number.isFinite(event.start_ms) ? event.start_ms! : null,
          endMs: Number.isFinite(event.end_ms) ? event.end_ms! : null,
        });
      }
      return;
    }
    if (typeof event.event_id === 'string' && event.event_id) {
      if (seen.has(event.event_id)) return;
      seen.add(event.event_id);
      if (seen.size > 2000) seen.delete(seen.values().next().value!);
    }
    if (event.type === 'session.started') { started = true; if (closing) requestClose(); }
    if (event.type === 'session.closed') closed = true;
    onEvent(event);
  });
  socket.addEventListener('error', () => {
    if (disposed) return;
    clearTimeout(timer); const err = failure('sideband_ws_error'); readyReject(err); onError(err);
  });
  socket.addEventListener('close', event => {
    clearTimeout(timer);
    if (!opened) readyReject(failure('sideband_ws_error'));
    onClose({ code: (event as Event & { code: number }).code });
  });
  return { socket, ready, send, requestClose, dispose };
}
