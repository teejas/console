import type { AddressInfo } from 'node:net';
import type { ExecCommand } from '../../orch-telemetry/src/hc-client.ts';
import type { ActivityBridge } from './activity.ts';
import type { AlertPollerOptions } from './alert-poller.ts';
import type { AuthRequestLike } from './auth.ts';
import type { ManagedExecFile, OrchestratorStatus, ReadManagedTerminalsOptions, TerminalStatusInput, TimerHandle } from './blocked-alerts.ts';
import type { BridgeConfig } from './bridge.ts';
import type { CanvasHandlerOptions, CanvasUiState } from './canvas.ts';
import type { VoiceConfig } from './config.ts';
import type { DeliveryIdentity, InboxDeliveryOptions } from './inbox-delivery.ts';
import type { InboxEntry } from './inbox.ts';
import type { SidebandSocketConstructor } from './openai-live.ts';
import type { HcExecFile, TransportRequest, TransportResult } from './orchestrator-transport.ts';
import type { ReadTargetOptions } from './session-socket-transport.ts';
import type { VoiceSettingsValues } from './settings-schema.ts';
import type { AuthResult, TailnetWhois } from './tailnet-whois.ts';
import type { SafeAttributes, TelemetryClient, TelemetrySpan } from './telemetry.ts';
import type { ReadTodoitOptions } from './todoit.ts';
import { inspect, promisify } from 'node:util';
import { WatcherLiveness } from './orch-watch.ts';
import { todoitSink } from '../../orch-telemetry/src/sinks.ts';
import { wasEscalationSent, escalationTimingDetails, recordEscalationHandback, sentEscalations } from './secretary-escalations.ts';
import { randomUUID } from 'node:crypto';
import { SessionSocketTransport, readTarget, registerSocket, loadSocketRegistration, TESTED_CLAUDE_SOCKET_VERSIONS } from './session-socket-transport.ts';
import { summarizeOrchestratorStatus } from './blocked-alerts.ts';
import { DEFAULT_SETTINGS } from './settings-schema.ts';
import { questionsHash, validQuestions } from './question-session.ts';
import { execFileSync } from 'node:child_process';
import { readFileSync, unlinkSync } from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import https from 'node:https';
import { createSecureContext } from 'node:tls';
import { X509Certificate } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { authorizeClientRequest, authorizeInternalHook, authorizeTailnetRequest } from './auth.ts';
import { ensureHookToken, loadApiKey, loadConfig, loadPrivateFile } from './config.ts';
import { BlockedAlerts, readManagedTerminals } from './blocked-alerts.ts';
import { noticeSchema, VoiceNotices } from './notices.ts';
import { AlertPoller } from './alert-poller.ts';
import { escalationResultSchema } from './escalation-result.ts';
import { createJsonlLogger } from './log.ts';
import { createTelemetry, parseTraceparent, safeAttributes } from './telemetry.ts';
import { VoiceInbox, sameSession } from './inbox.ts';
import { InboxDelivery } from './inbox-delivery.ts';
import { VoiceBridge, spokenReply } from './bridge.ts';
import { sessionActivity } from './activity.ts';
import { SessionIdleTimer, SessionUsage } from './session-idle.ts';
import { DashboardAssets } from './dashboard-assets.ts';
import { CanvasStore, createCanvasHandler, ensureCanvasToken } from './canvas.ts';
import { createWatcherSpoolAdapter } from './canvas-actions.ts';
import { writePrivateJson, writePrivateText } from './private-state.ts';
import { createTailnetWhois, isTailscaleIpv4 } from './tailnet-whois.ts';
import { VoiceSettings } from './settings.ts';
import { SettingsValidationError } from './settings-schema.ts';
import { readTodoitQueue, TodoitError } from './todoit.ts';
import { OrchestratorTransport } from './orchestrator-transport.ts';
import { attachSideband, buildSessionPayload, createLiveWebRTCSession, InvalidSessionInput, UpstreamError } from './openai-live.ts';
import { createTypedMessageHandler, truncateTypedReply } from './typed-messages.ts';
import { createClientEventRateLimiter, parseClientEventPayload } from './client-events.ts';

const indexUrl = new URL('../public/index.html', import.meta.url);
const maxBodyBytes = 64 * 1024;
const csp = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; media-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";
const voiceVersion = (() => {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    if (typeof pkg.version === 'string' && pkg.version) return pkg.version;
  } catch {}
  try {
    const sha = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      encoding: 'utf8',
      timeout: 500,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (/^[0-9a-f]{7,12}$/.test(sha)) return sha;
  } catch {}
  return '0.0.0';
})();
const STATIC_HTTP_ROUTES = new Set((
  '/ /api/health /api/history /api/inbox /api/todoit'
  + ' /api/assets/version /api/assets/events /api/session /api/settings /api/orch/message /api/client-event'
  + ' /api/canvas /api/canvas/events /api/canvas/state /api/canvas/open'
  + ' /internal/notice /internal/escalation-result /internal/question'
  + ' /internal/hook/claim /internal/hook/ack /internal/hook/stop'
  + ' /internal/hook/state /internal/hook/register'
  + ' /internal/canvas /internal/canvas/render /internal/canvas/set-data'
  + ' /internal/canvas/close /internal/canvas/action-status /internal/canvas/navigate /internal/canvas/wait'
).split(' '));
const QUIET_HTTP_ROUTES = new Set([
  'GET /',
  'GET /api/health',
  'GET /api/assets/version',
  'GET /api/assets/events',
  'GET /api/inbox',
  'GET /api/session/:id/status',
  'GET /api/canvas/events',
  'POST /internal/hook/state',
]);
const HTTP_STATUS_ERROR_CLASSES = new Map([
  [400, 'bad_request'], [401, 'unauthorized'], [403, 'forbidden'], [404, 'not_found'],
  [405, 'method_not_allowed'], [409, 'conflict'], [413, 'payload_too_large'], [415, 'unsupported_media_type'],
  [429, 'rate_limited'], [502, 'bad_gateway'], [503, 'service_unavailable'], [504, 'gateway_timeout'],
]);

type ListenerKind = 'loopback' | 'tailnet';
type ServerRequest = http.IncomingMessage & { method: string; url: string };
type SetTimerFn = (fn: () => void, ms: number) => TimerHandle;
type ClearTimerFn = (id: TimerHandle | undefined) => void;
type InputMode = 'ptt' | 'hands_free';

export type ServerConfig = Omit<VoiceConfig, 'tailnetTls'> & Partial<BridgeConfig> & {
  tailnetTls?: Partial<VoiceConfig['tailnetTls']> & { enabled: boolean; bindHost?: string };
};

export interface ServerLogEntry {
  event: string;
  ts?: string;
  [key: string]: unknown;
}

export interface ServerTargetStatus extends TerminalStatusInput {
  state?: string;
  address?: string | null;
  status?: { app?: string; state?: string } | null;
}

export interface ServerTransportLike {
  send?(request: TransportRequest & Record<string, unknown>): Promise<TransportResult | { status: string; [key: string]: unknown }>;
  close?(): void;
}

export interface ServerAlertPollerLike {
  start(): void;
  close(): Promise<void> | void;
}

export interface CreateAppServerOptions {
  config: ServerConfig;
  apiKey: string;
  fetchImpl?: typeof fetch;
  WebSocketImpl?: SidebandSocketConstructor;
  transport?: ServerTransportLike;
  typedTransport?: ServerTransportLike;
  bridgeSetTimer?: SetTimerFn;
  bridgeClearTimer?: ClearTimerFn;
  sessionSetTimer?: SetTimerFn;
  sessionClearTimer?: ClearTimerFn;
  idleSetTimer?: typeof setTimeout;
  idleClearTimer?: typeof clearTimeout;
  hcExecFileImpl?: HcExecFile | ManagedExecFile;
  deliverySetTimer?: SetTimerFn;
  deliveryClearTimer?: ClearTimerFn;
  readTargetImpl?: (options?: ReadTargetOptions) => Promise<ServerTargetStatus | null | undefined>;
  socketTransport?: InboxDeliveryOptions['socketTransport'] | null;
  hookToken?: string;
  canvasToken?: string;
  canvasStore?: CanvasStore;
  canvasActionSink?: CanvasHandlerOptions['actionSink'];
  canvasSpoolEnv?: NodeJS.ProcessEnv;
  todoitExecFileImpl?: ReadTodoitOptions['execFileImpl'] | ((bin: string, args: readonly string[], options: Record<string, unknown>, cb: (error: NodeJS.ErrnoException | null, stdout: string, stderr: string) => void) => unknown);
  dashboardAssets?: DashboardAssets;
  watcherHeartbeatPath?: string | null;
  stateDir?: string;
  now?: () => number;
  closeTimeoutMs?: number;
  closeRetryMs?: number;
  statusRetentionMs?: number;
  telemetryCloseTimeoutMs?: number;
  serverHeartbeatMs?: number;
  sessionHeartbeatMs?: number;
  hookIdleSettleMs?: number;
  screenStabilityMs?: number;
  readOrchestratorStatus?: (options?: { signal?: AbortSignal }) => Promise<OrchestratorStatus | { state: string; kind?: string }>;
  readManagedTerminalsImpl?: (options?: ReadManagedTerminalsOptions) => Promise<Awaited<ReturnType<typeof readManagedTerminals>>>;
  onQuestionWait?: (qid: string, active: boolean) => void;
  log?(entry: ServerLogEntry): void;
  telemetry?: TelemetryClient;
  tailnetWhois?: TailnetWhois;
  allowLoopbackTlsForTest?: boolean;
  alertPollerFactory?: (options: AlertPollerOptions) => ServerAlertPollerLike;
}

export interface MainOptions {
  config?: ServerConfig;
  apiKey?: string;
  log?(entry: ServerLogEntry): void;
  createServer?: (options: CreateAppServerOptions) => AppServer;
  exit?: ((code?: number) => void) | null;
  telemetry?: TelemetryClient | null;
  telemetryCloseTimeoutMs?: number;
  crashCloseTimeoutMs?: number;
}

export type AppServer = http.Server & {
  shutdown: () => Promise<boolean>;
  tlsServer: https.Server | null;
  recordCrash: (errorClass: string) => boolean;
};

interface TurnState {
  state: 'idle' | 'working';
  atMs: number;
  idleSinceMs: number | null;
  terminalId: string | null;
  sessionId: string | null;
  hookEvent: string | null;
  voiceRequestId: string | null;
}

interface PendingUpdateSpan {
  span: TelemetrySpan | undefined;
  escalationSpan: TelemetrySpan | null;
  sessionId: string | null;
  requestId: string;
  createdAtMs: number;
  escalationDispatchMs: number | undefined;
  timing: Record<string, number>;
}

interface ActiveSession {
  id: string;
  confirmed: boolean;
  closing: boolean;
  ended: boolean;
  started: boolean;
  startedAtMs: number;
  inputMode: InputMode;
  closeConfirmedLogged: boolean;
  closeUnconfirmedLogged: boolean;
  heartbeatTimer: ReturnType<typeof setInterval> | null;
  closeAttempts: number;
  retryDeadlineMs: number;
  usage: SessionUsage;
  whenClosed: Promise<boolean>;
  resolveClosed: (confirmed: boolean) => void;
  bridge: VoiceBridge | null;
  alerts: BlockedAlerts | null;
  sideband: ReturnType<typeof attachSideband> | null;
  capTimer?: TimerHandle;
  retryTimer?: TimerHandle;
  pruneTimer?: TimerHandle;
  idleTimer?: SessionIdleTimer;
  closePromise?: Promise<boolean> | null;
  reason?: string;
  usageLogged?: boolean;
  usageSeconds?: number;
  idleCloseMs?: number;
  offlineNoticeSent?: boolean;
}

function httpRouteTemplate(pathname: string) {
  if (STATIC_HTTP_ROUTES.has(pathname)) return pathname;
  if (/^\/api\/session\/[^/]+\/close$/.test(pathname)) return '/api/session/:id/close';
  if (/^\/api\/session\/[^/]+\/status$/.test(pathname)) return '/api/session/:id/status';
  if (/^\/api\/session\/[^/]+\/mic-state$/.test(pathname)) return '/api/session/:id/mic-state';
  if (/^\/api\/canvas\/[^/]+\/action$/.test(pathname)) return '/api/canvas/:id/action';
  if (/^\/internal\/question\/q-[a-f0-9-]{36}\/wait$/.test(pathname)) return '/internal/question/:qid/wait';
  return 'unmatched';
}

function httpStatusErrorClass(statusCode: number) {
  return HTTP_STATUS_ERROR_CLASSES.get(statusCode) ?? (statusCode >= 500 ? 'http_5xx' : 'http_4xx');
}

class RequestError extends Error {
  declare status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  if (Number(req.headers['content-length']) > maxBodyBytes) {
    req.resume();
    throw new RequestError(413, 'Request body too large');
  }
  const chunks: Buffer[] = [];
  let size = 0;
  await new Promise<void>((resolve, reject) => {
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBodyBytes) {
        chunks.length = 0;
        reject(new RequestError(413, 'Request body too large'));
      } else {
        chunks.push(chunk);
      }
    });
    req.once('end', resolve as () => void);
    req.once('error', () => reject(new RequestError(400, 'Invalid request body')));
    req.once('aborted', () => reject(new RequestError(400, 'Invalid request body')));
  });
  try {
    const result = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error();
    return result as Record<string, unknown>;
  } catch {
    throw new RequestError(400, 'Invalid JSON body');
  }
}

function json(res: http.ServerResponse, status: number, body: unknown, extraHeaders: http.OutgoingHttpHeaders = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...extraHeaders });
  res.end(JSON.stringify(body));
}

export function loadTailnetTlsCredentials(
  config: { tailnetTls: Pick<VoiceConfig['tailnetTls'], 'keyPath' | 'certPath'> },
  { now = Date.now }: { now?: () => number } = {},
) {
  const key = loadPrivateFile(config.tailnetTls.keyPath, { exactMode: 0o600, requireOwner: true });
  const cert = loadPrivateFile(config.tailnetTls.certPath, { exactMode: 0o600, requireOwner: true });
  const x509 = new X509Certificate(cert);
  const validToMs = Date.parse(x509.validTo), validFromMs = Date.parse(x509.validFrom);
  if (!Number.isFinite(validToMs) || now() >= validToMs) throw new Error('TLS certificate is expired');
  if (!Number.isFinite(validFromMs) || now() < validFromMs) throw new Error('TLS certificate is not yet valid');
  const minVersion = 'TLSv1.2' as const;
  createSecureContext({ key, cert, minVersion });
  return { key, cert, minVersion, validToMs };
}

export function createAppServer({ config, apiKey, fetchImpl = fetch, WebSocketImpl = WebSocket,
  transport, typedTransport, bridgeSetTimer, bridgeClearTimer, sessionSetTimer = setTimeout, sessionClearTimer = clearTimeout, idleSetTimer, idleClearTimer, hcExecFileImpl, deliverySetTimer, deliveryClearTimer, readTargetImpl, socketTransport, hookToken, canvasToken, canvasStore, canvasActionSink, canvasSpoolEnv = process.env, todoitExecFileImpl, dashboardAssets = new DashboardAssets({ file: indexUrl }), watcherHeartbeatPath = process.env.ORCH_WATCH_HEARTBEAT_PATH, stateDir = config.stateDir, now = Date.now, closeTimeoutMs = 10_000,
  closeRetryMs = 10_000, statusRetentionMs = 30_000, telemetryCloseTimeoutMs = 2000, serverHeartbeatMs = 60_000, sessionHeartbeatMs = 60_000, hookIdleSettleMs, screenStabilityMs, readOrchestratorStatus, readManagedTerminalsImpl, onQuestionWait,
  telemetry = createTelemetry(), log = createJsonlLogger(config, { telemetry }), tailnetWhois, allowLoopbackTlsForTest = false,
  alertPollerFactory = options => new AlertPoller(options) }: CreateAppServerOptions): AppServer {
  if (config.host !== '127.0.0.1') throw new Error('Server must bind to 127.0.0.1');
  if (config.tailnetTls?.enabled && !isTailscaleIpv4(config.tailnetTls.bindHost)
      && !(allowLoopbackTlsForTest && config.tailnetTls.bindHost === '127.0.0.1')) {
    throw new Error('TLS listener must bind to a Tailscale IPv4 address');
  }
  const credentials = config.tailnetTls?.enabled ? loadTailnetTlsCredentials(config as { tailnetTls: Pick<VoiceConfig['tailnetTls'], 'keyPath' | 'certPath'> }, { now }) : null;
  const whois = credentials ? (tailnetWhois ?? createTailnetWhois({
    tailscaleBin: config.tailnetTls!.tailscaleBin!, allowedLogin: config.allowedTailscaleLogin,
    timeoutMs: config.tailnetTls!.whoisTimeoutMs!, positiveTtlMs: config.tailnetTls!.whoisCacheTtlMs!, now,
  })) : null;
  const requestListener = new WeakMap<AuthRequestLike, ListenerKind>();
  let expiryTimer: ReturnType<typeof setInterval> | null = null;

  if (Object.keys(config.removedSettingsEnv ?? {}).length) {
    log({ ts: new Date().toISOString(), event: 'settings.removed_env', level: 'warn',
      message: 'Removed environment settings are ignored; use the replacement settings.json keys.',
      replacements: config.removedSettingsEnv });
  }
  const clientMode = config.mode === 'client';
  const token = clientMode ? (hookToken ?? ensureHookToken(stateDir)) : null;
  const canvasEnabled = clientMode || Boolean(canvasStore);
  const resolvedCanvasToken = canvasEnabled ? (canvasToken ?? ensureCanvasToken(stateDir)) : null;
  const resolvedCanvasStore = canvasEnabled ? (canvasStore ?? new CanvasStore({ stateDir, now, telemetry, initialize: false })) : null;
  const settings = new VoiceSettings({ file: config.settingsPath, defaults: Object.freeze({ ...DEFAULT_SETTINGS, orchTransport: config.orchTransport ?? 'hc' }),
    telemetry, log: entry => log({ ts: new Date().toISOString(), ...entry }) });
  const getSettings = (): Readonly<VoiceSettingsValues> => Object.freeze({ ...settings.snapshot(),
    ...(hookIdleSettleMs === undefined ? {} : { settleMs: hookIdleSettleMs }),
    ...(screenStabilityMs === undefined ? {} : { stabilityGapMs: screenStabilityMs }) });
  let canvasHandler: ReturnType<typeof createCanvasHandler> | null = null;
  const orchIdleFlag = clientMode ? path.join(stateDir, 'orch-idle.flag') : null;
  const turnStateFile = clientMode ? path.join(stateDir, 'turn-state.json') : null;
  let active: ActiveSession | null = null, creating: Promise<Awaited<ReturnType<typeof createLiveWebRTCSession>>> | null = null, stopping = false, inboxReady = false;
  let shutdownPromise: Promise<boolean> | null = null;
  const notices = new VoiceNotices({ getSession: () => active, now, telemetry,
    isEscalationActive: id => {
      const entry = inbox!.entries.get(id);
      return Boolean(entry && entry.sessionId === active?.id && entry.targetName === config.orchestratorTerminal
        && ['acked', 'answered'].includes(inbox!.state(entry)) && !entry.updates?.length
        && wasEscalationSent(stateDir, id, now(), config.escalationUpdateTtlMs));
    } });
  const clientEventRateLimiter = createClientEventRateLimiter({ now });
  const alertOrchestrator = clientMode ? new OrchestratorTransport({
    hcBin: config.hcBin, terminal: config.blockedTerminal || 'orch',
    redactValues: [apiKey, token, resolvedCanvasToken, stateDir] as string[],
    ...(hcExecFileImpl ? { execFileImpl: hcExecFileImpl as HcExecFile } : {}),
  }) : null;
  const alertPoller = clientMode ? alertPollerFactory({ stateDir, now,
    enabled: () => !stopping && getSettings().alertNoticesEnabled,
    routeNotice: notice => notices.route(notice),
    routeOrch: async (notice, { signal }) => {
      const result = await alertOrchestrator!.send({ requestId: notice.key, text: `[voice-alert] ${notice.text}`, signal, retry: false });
      return { status: result.status === 'sent' ? 200 : 503 };
    }, log: entry => log({ ts: new Date().toISOString(), ...entry } as unknown as ServerLogEntry) }) : null;
  const separateTypedTarget = config.orchestratorTerminal !== 'orch';
  const turnStateByTerminal = new Map<string | null, TurnState>();
  const idleSettleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  interface TargetResolver {
    resolve: (options?: ReadTargetOptions) => Promise<ServerTargetStatus | null | undefined>;
    matches: (terminalId: unknown) => Promise<boolean>;
    observe: (target: ServerTargetStatus | null | undefined) => ServerTargetStatus | null | undefined;
    getAddress: () => string | null;
    getState: () => string;
  }
  const createTargetResolver = (terminal: string): TargetResolver => {
    let address: string | null = null, state = 'unavailable', lastMismatchResolveMs = -Infinity, mismatchResolution: Promise<ServerTargetStatus | null | undefined> | null = null;
    const observe = (target: ServerTargetStatus | null | undefined) => {
      address = target?.state === 'live' && target.status?.app === 'claude-code' ? (target.address as string) : null;
      state = address ? (target!.status!.state as string) : 'unavailable';
      return target;
    };
    const resolve = async (options: ReadTargetOptions = {}) => observe(await (readTargetImpl ?? readTarget)({ hcBin: config.hcBin,
      terminal, ...(hcExecFileImpl ? { execFileImpl: hcExecFileImpl as ManagedExecFile } : {}), ...options }));
    const matches = async (terminalId: unknown) => {
      if (typeof terminalId !== 'string' || !terminalId) return false;
      if (terminalId !== address) {
        if (!mismatchResolution && now() - lastMismatchResolveMs >= 3000) {
          lastMismatchResolveMs = now();
          mismatchResolution = resolve({ timeoutMs: 700 }).finally(() => { mismatchResolution = null; });
        }
        if (mismatchResolution) await mismatchResolution;
      }
      return terminalId === address;
    };
    return { resolve, matches, observe, getAddress: () => address, getState: () => state };
  };
  const primaryResolver = createTargetResolver(config.orchestratorTerminal);
  const typedResolver = separateTypedTarget ? createTargetResolver('orch') : primaryResolver;
  const resolveTarget = primaryResolver.resolve;
  const isTarget = primaryResolver.matches;
  settings.subscribe(() => { active?.bridge?.onSettingsReload(getSettings()); delivery?.onSettingsReload(getSettings()); });
  const syncOrchIdleFlag = (isIdle = [...turnStateByTerminal.values()].some(entry => entry.state === 'idle')) => {
    if (!orchIdleFlag || !inboxReady) return;
    try {
      if (isIdle) writePrivateText(orchIdleFlag, '');
      else unlinkSync(orchIdleFlag);
    } catch {}
  };
  const persistTurnState = () => {
    if (!turnStateFile || !inboxReady) return;
    const terminals: Record<string, Omit<TurnState, 'voiceRequestId'>> = {};
    for (const [key, value] of turnStateByTerminal) {
      if (typeof key !== 'string' || !key) continue;
      terminals[key] = {
        state: value.state,
        atMs: value.atMs,
        idleSinceMs: value.idleSinceMs,
        terminalId: value.terminalId,
        sessionId: value.sessionId,
        hookEvent: value.hookEvent,
      };
    }
    try { writePrivateJson(turnStateFile, { terminals }); } catch {}
  };
  const restoreTurnState = () => {
    if (!turnStateFile) return;
    try {
      const parsed = JSON.parse(loadPrivateFile(turnStateFile, { label: 'turn state', exactMode: 0o600, requireOwner: true })) as { terminals?: Record<string, unknown> } | null;
      const terminals = parsed && typeof parsed === 'object' ? parsed.terminals : null;
      if (!terminals || typeof terminals !== 'object') return;
      for (const [key, value] of Object.entries(terminals as Record<string, Record<string, unknown>>)) {
        if (!key || !value || typeof value !== 'object') continue;
        if (!['idle', 'working'].includes(value.state as string)) continue;
        if (!Number.isFinite(value.atMs)) continue;
        if (value.idleSinceMs !== null && !Number.isFinite(value.idleSinceMs)) continue;
        const terminalId = typeof value.terminalId === 'string' && value.terminalId ? value.terminalId : key;
        const sessionId = typeof value.sessionId === 'string' && value.sessionId ? value.sessionId : null;
        const hookEvent = typeof value.hookEvent === 'string' && value.hookEvent ? value.hookEvent : null;
        turnStateByTerminal.set(terminalId, {
          state: value.state as 'idle' | 'working',
          atMs: value.atMs as number,
          idleSinceMs: value.state === 'idle' ? (value.idleSinceMs as number | null) : null,
          terminalId,
          sessionId,
          hookEvent,
          voiceRequestId: null,
        });
      }
    } catch {}
  };
  interface OrchEventMeta {
    terminalId?: string | null;
    sessionId?: string | null;
    stopMs?: number;
    voiceRequestId?: string | null;
  }
  const recordOrchEvent = (
    hookEvent: string,
    meta: OrchEventMeta = {},
    { targetName = config.orchestratorTerminal, targetDelivery = delivery, isPrimary = true }: { targetName?: string; targetDelivery?: InboxDelivery | null; isPrimary?: boolean } = {},
  ) => {
    const defaultAddress = isPrimary ? primaryResolver.getAddress() : typedResolver.getAddress();
    const prev = turnStateByTerminal.get(meta.terminalId ?? defaultAddress);
    const prevState = prev?.state ?? null;
    const terminalId = meta.terminalId ?? defaultAddress ?? prev?.terminalId ?? null;
    const sessionId = meta.sessionId ?? prev?.sessionId ?? null;
    const isStop = ['Stop', 'StopFailure'].includes(hookEvent);
    const stopMs = meta.stopMs ?? now();
    const state = isStop ? 'idle' : 'working';
    if (isStop && prevState === 'idle' && prev?.sessionId === sessionId && prev?.terminalId === terminalId) {
      return state;
    }
    const idleSinceMs = isStop ? now() : null;
    const voiceRequestId = Object.hasOwn(meta, 'voiceRequestId') ? (meta.voiceRequestId as string | null)
      : hookEvent === 'UserPromptSubmit' || isStop || prev?.sessionId !== sessionId ? null : prev?.voiceRequestId ?? null;
    turnStateByTerminal.set(terminalId, { state, atMs: now(), idleSinceMs, terminalId, sessionId, hookEvent, voiceRequestId });
    const question = active?.bridge?.questions.current;
    if (isPrimary && question && (question.sessionId !== sessionId || question.terminalId !== terminalId
        || question.voiceRequestId !== voiceRequestId || isStop)) active!.bridge!.questions.cancel('turn_changed');
    if (isStop) targetDelivery?.onTargetStop(terminalId as string, stopMs);
    syncOrchIdleFlag();
    persistTurnState();
    const prevTimer = idleSettleTimers.get(targetName);
    if (prevTimer) { clearTimeout(prevTimer); idleSettleTimers.delete(targetName); }
    if (isStop && !stopping) {
      const pendingFilter = separateTypedTarget ? targetName : undefined;
      const remaining = Math.max(0, inbox?.oldestPending(pendingFilter)?.settings?.settleMs ?? getSettings().settleMs);
      if (remaining === 0) void targetDelivery?.poll();
      else {
        const timer = setTimeout(() => { idleSettleTimers.delete(targetName); void targetDelivery?.poll(); }, remaining);
        timer.unref?.();
        idleSettleTimers.set(targetName, timer);
      }
    }
    if (prevState !== state) {
      log({ ts: new Date().toISOString(), event: 'orch.hook_state', sessionId: active?.id ?? null,
        status: 200, ms: 0, state, hookEvent, ...safeAttributes({ 'orch.session_id': sessionId }) });
      telemetry.log('orch.hook_state', {
        'orch.session_id': sessionId,
        ...(active?.id ? { 'voice.session_id': active.id } : {}),
        'orch.state': state,
      });
    }
    return state;
  };
  const isHookIdle = (terminal: { address?: string } | null | undefined, request?: { settings?: { settleMs?: number } }) => {
    const orchTurnState = turnStateByTerminal.get(terminal?.address ?? primaryResolver.getAddress());
    if (orchTurnState?.state !== 'idle' || orchTurnState.idleSinceMs === null) return false;
    if (terminal?.address && orchTurnState.terminalId && terminal.address !== orchTurnState.terminalId) return false;
    return now() - orchTurnState.idleSinceMs >= (request?.settings?.settleMs ?? getSettings().settleMs);
  };
  const createOrchestratorTransport = (terminal: string, resolver: TargetResolver) => new OrchestratorTransport({
    hcBin: config.hcBin, terminal,
    redactValues: [apiKey, token, resolvedCanvasToken, stateDir] as string[],
    ...(hcExecFileImpl ? { execFileImpl: hcExecFileImpl as HcExecFile } : {}),
    isHookIdle: isHookIdle as NonNullable<ConstructorParameters<typeof OrchestratorTransport>[0]>['isHookIdle'], observeTarget: target => resolver.observe(target) as unknown as void, telemetry,
  });
  const orchestrator = clientMode ? (transport ?? createOrchestratorTransport(config.orchestratorTerminal, primaryResolver)) : null;
  const typedOrchestrator = !clientMode ? null
    : !separateTypedTarget ? orchestrator
    : (typedTransport ?? createOrchestratorTransport('orch', typedResolver));
  const inbox = clientMode ? new VoiceInbox({ stateDir, now, pendingTtlMs: getSettings().pendingTtlMs,
    deliveredTtlMs: config.inboxDeliveredTtlMs, escalationUpdateTtlMs: config.escalationUpdateTtlMs, telemetry, initialize: false }) : null;
  const requestAttributes = (id: string | undefined) => {
    const entry = inbox?.entries.get(id as string);
    return safeAttributes({ 'voice.request_id': id, correlation_id: entry?.correlation_id ?? id,
      'executor.transport': entry?.deliveryMethod,
      'orch.session_id': entry?.orch_session_id ?? entry?.orchSessionId });
  };
  const requestLog = (value: Record<string, unknown> & { event?: string; requestId?: string }) => {
    if (/^secretary\.socket_/.test(value.event ?? '')) {
      telemetry.log(value.event!, requestAttributes(value.requestId), { traceparent: inbox?.entries.get(value.requestId as string)?.traceparent });
    }
    const context = parseTraceparent(inbox?.entries.get(value.requestId as string)?.traceparent);
    log({ ts: new Date().toISOString(),
      ...(context ? { trace_id: context.traceId, span_id: context.spanId } : {}),
      ...requestAttributes(value.requestId), ...value } as ServerLogEntry);
  };
  const sessions = new Map<string, ActiveSession>();
  const updateSpans = new Map<string, PendingUpdateSpan>();
  const record = (event: string, sessionId: string | null, status = 200) => log({ ts: new Date().toISOString(), event, sessionId, status, ms: 0 });

  const delivery = clientMode ? new InboxDelivery({ inbox: inbox!, transport: orchestrator as InboxDeliveryOptions['transport'],
    targetName: separateTypedTarget ? config.orchestratorTerminal : undefined, now, getSettings, telemetry,
    ...(deliverySetTimer ? { setTimer: deliverySetTimer } : {}), ...(deliveryClearTimer ? { clearTimer: deliveryClearTimer } : {}), readTarget: resolveTarget, queueWhenTargetDown: config.orchestratorTerminal === 'secretary',
    socketTransport: (socketTransport ?? new SessionSocketTransport({ stateDir, timeoutMs: config.socketTimeoutMs, readTargetImpl: resolveTarget as NonNullable<ConstructorParameters<typeof SessionSocketTransport>[0]>['readTargetImpl'] })) as InboxDeliveryOptions['socketTransport'],
    onNotice: (kind, entry) => {
      if (entry?.kind === 'typed') return;
      const bridge = active?.bridge;
      if (!bridge) return;
      if (kind === 'offline') { if (active!.offlineNoticeSent) return; active!.offlineNoticeSent = true; }
      if (kind === 'unacked' && bridge.inFlight?.requestId === entry.id) return;
      if (kind === 'unanswered' && bridge.inFlight?.requestId === entry.id) { bridge.deliveryFailed(bridge.inFlight, 'unanswered_stop'); return; }
      if (kind === 'working') {
        if (bridge.inFlight?.requestId === entry.id) bridge.markSent(bridge.inFlight, 'working');
      } else bridge.enqueueNotice({ key: kind === 'offline' ? 'secretary_offline' : `socket_unacked_${entry.id}`,
        content: kind === 'unanswered' ? 'I couldn\'t finish that answer. Please ask again.' : kind === 'offline' ? "I can't start that yet — your request is queued."
          : "I couldn't confirm delivery. Check the terminal.", priority: 'urgent' });
    },
    log: entry => requestLog({ sessionId: active?.id ?? null,
      hookState: turnStateByTerminal.get(primaryResolver.getAddress())?.state ?? null, ...entry }),
    onDelivered: (entry, state) => {
      if (entry.deliveryMethod === 'hc-send') recordOrchEvent('hc-send');
      const bridge = active?.bridge;
      if (active) active.offlineNoticeSent = false;
      if (bridge?.inFlight?.requestId === entry.id) bridge.markSent(bridge.inFlight, state);
    },
    onBlocked: kind => active?.alerts?.observe({ state: 'blocked', kind }),
  }) : null;
  const typedDelivery = !clientMode ? null
    : !separateTypedTarget ? delivery
    : new InboxDelivery({
        inbox: inbox!, transport: typedOrchestrator as InboxDeliveryOptions['transport'], targetName: 'orch', now,
        getSettings: () => ({ ...getSettings(), orchTransport: 'hc' }),
        telemetry,
        ...(deliverySetTimer ? { setTimer: deliverySetTimer } : {}),
        ...(deliveryClearTimer ? { clearTimer: deliveryClearTimer } : {}),
        readTarget: typedResolver.resolve,
        queueWhenTargetDown: false,
        socketTransport: null as unknown as InboxDeliveryOptions['socketTransport'],
        onNotice: () => {},
        log: entry => requestLog({ sessionId: null,
          hookState: turnStateByTerminal.get(typedResolver.getAddress())?.state ?? null, ...entry }),
        onDelivered: entry => {
          if (entry.deliveryMethod === 'hc-send') {
            recordOrchEvent('hc-send', { terminalId: typedResolver.getAddress() },
              { targetName: 'orch', targetDelivery: typedDelivery, isPrimary: false });
          }
        },
        onBlocked: () => {},
      });
  const typedMessageHandler = createTypedMessageHandler({
    config, inbox, delivery: typedDelivery, now, telemetry,
    isClientMode: () => clientMode,
    isStopping: () => stopping,
  });
  const deliveryTimer = clientMode ? setInterval(() => {
    void delivery!.poll();
    if (separateTypedTarget) void typedDelivery!.poll();
  }, 2000) : null;
  const retentionTimer = clientMode ? setInterval(() => inbox!.compact(), 3_600_000) : null;
  deliveryTimer?.unref(); retentionTimer?.unref();
  const watcherLiveness = watcherHeartbeatPath ? new WatcherLiveness({ file: watcherHeartbeatPath, now, telemetry,
    todoit: todoitSink({ bin: config.todoitBin, ...(todoitExecFileImpl ? { execImpl: promisify(todoitExecFileImpl) as unknown as ExecCommand } : {}) }) }) : null;
  const watcherMaintenanceTimer = watcherLiveness ? setInterval(() => { void watcherLiveness.tick(); }, 60_000) : null;
  watcherMaintenanceTimer?.unref();

  function finishUpdateSpan(pending: PendingUpdateSpan | undefined, outcome: string) {
    if (!pending) return;
    pending.span?.end({ 'event.name': outcome });
    if (pending.escalationSpan) {
      const e2eMs = Number.isFinite(pending.createdAtMs) ? Math.max(0, now() - pending.createdAtMs) : undefined;
      const attrs = {
        ...requestAttributes(pending.requestId),
        ...(pending.escalationDispatchMs !== undefined ? { escalation_dispatch_ms: pending.escalationDispatchMs } : {}),
        ...(pending.timing ?? {}),
        ...(e2eMs !== undefined ? { escalation_e2e_ms: e2eMs, duration_ms: e2eMs } : {}),
        'event.name': outcome,
      };
      pending.escalationSpan.end(attrs);
      telemetry.log('escalation.completed', {
        ...attrs,
        ...(outcome !== 'spoken' ? { error_class: outcome } : {}),
      }, { traceparent: pending.escalationSpan.traceparent });
    }
  }

  function queueEscalationUpdate(id: string, message: string, { direct = false, receivedAtMs = now() } = {}) {
    inbox!.expire();
    const entry = inbox!.entries.get(id), checkedAtMs = now();
    if (!entry || entry.targetName !== config.orchestratorTerminal || entry.state !== 'answered'
        || !Number.isFinite(entry.answeredAtMs) || checkedAtMs < entry.answeredAtMs!
        || checkedAtMs - entry.answeredAtMs! >= inbox!.escalationUpdateTtlMs
        || !wasEscalationSent(stateDir, id, checkedAtMs, config.escalationUpdateTtlMs)) {
      return { status: 409, body: { accepted: false } };
    }
    if (direct && entry.updates?.some(update => update.replyText === message)) {
      return { status: 200, body: { ok: true, accepted: true, duplicate: true } };
    }
    const update = inbox!.recordUpdate(id, { updateId: `update_${randomUUID()}`,
      replyText: message, spokenText: spokenReply(message), queuedAtMs: now() });
    if (!update) return { status: 409, body: { accepted: false } };
    notices.complete(id);
    const isFirstUpdate = entry.updates!.length === 1;
    if (direct && isFirstUpdate) {
      try { recordEscalationHandback(stateDir, id, receivedAtMs, config.escalationUpdateTtlMs, { telemetry }); }
      catch {}
    }
    const timingDetails = isFirstUpdate
      ? escalationTimingDetails(stateDir, id, update.queuedAtMs, config.escalationUpdateTtlMs, direct ? receivedAtMs : undefined) : {};
    const timing: Record<string, number> = Number.isFinite(timingDetails.handbackAtMs) ? {
      ...(Number.isFinite(entry.createdAtMs)
        ? { orch_handback_ms: Math.max(0, timingDetails.handbackAtMs! - entry.createdAtMs) } : {}),
      orch_work_ms: timingDetails.orch_work_ms!,
      secretary_return_ms: timingDetails.secretary_return_ms!,
    } : {};
    const escalationDispatchMs = Number.isFinite(timingDetails.escalatedAtMs) && Number.isFinite(entry.createdAtMs)
      ? Math.max(0, timingDetails.escalatedAtMs! - entry.createdAtMs) : undefined;
    if (Object.keys(timing).length) {
      requestLog({ event: 'escalation.handback', requestId: id, ...timing });
      telemetry.log('escalation.handback', { ...requestAttributes(id), ...timing }, { traceparent: entry.traceparent });
    }
    if (direct) {
      requestLog({ event: 'escalation.direct_return', requestId: id, ...timing });
      telemetry.log('escalation.direct_return', { ...requestAttributes(id), ...timing }, { traceparent: entry.traceparent });
    }
    let escalationSpan: TelemetrySpan | null = null;
    if (isFirstUpdate) {
      if (Number.isFinite(timingDetails.escalatedAtMs) && Number.isFinite(timingDetails.handbackAtMs)) {
        const orchSpan = telemetry.startSpan?.('voice.escalation.orch', {
          parent: entry.traceparent,
          startTimeMs: timingDetails.escalatedAtMs,
          attributes: { ...requestAttributes(id), duration_ms: timingDetails.orch_work_ms, orch_work_ms: timingDetails.orch_work_ms },
        });
        orchSpan?.end({}, { endTimeMs: timingDetails.handbackAtMs });
      }
      escalationSpan = telemetry.startSpan?.('voice.escalation', {
        parent: entry.traceparent,
        ...(Number.isFinite(entry.createdAtMs) ? { startTimeMs: entry.createdAtMs } : {}),
        attributes: {
          ...requestAttributes(id),
          ...(escalationDispatchMs !== undefined ? { escalation_dispatch_ms: escalationDispatchMs } : {}),
          ...timing,
        },
      }) ?? null;
    }
    const updateParent = escalationSpan?.traceparent ?? entry.traceparent;
    const span = telemetry.startSpan('voice.reply.update', { parent: updateParent,
      attributes: { ...requestAttributes(id), ...timing } });
    const pendingSpan: PendingUpdateSpan = {
      span, escalationSpan, sessionId: entry.sessionId, requestId: id,
      createdAtMs: entry.createdAtMs, escalationDispatchMs, timing,
    };
    const live = active?.id === entry.sessionId && !active.closing && !active.ended && active.bridge;
    if (live) updateSpans.set(update.updateId, pendingSpan);
    if (live) active!.bridge!.enqueueReply({
      id: update.updateId, requestId: id, delegationId: null, spokenText: update.spokenText,
      queuedAtMs: update.queuedAtMs, priority: 'normal', late: true,
      traceparent: span?.traceparent ?? updateParent, replyKind: 'update',
    });
    if (!live) finishUpdateSpan(pendingSpan, 'deferred_on_close');
    return { status: 200, body: { ok: true, accepted: true } };
  }

  function surfacePriorSessionReplies({ includeSameSession = false } = {}) {
    if (!active?.started || active.closing || active.ended) return;
    const priorSession = includeSameSession ? null : active.id;
    const entries = [...inbox!.unspokenPriorReplies(priorSession, 5), ...inbox!.unspokenUpdates(priorSession, 5)];
    for (const entry of entries) {
      const event = { type: 'session.thinking.append', delegation_id: null,
        event_id: `late_${entry.id}`, content: `Late voice answer to ${JSON.stringify(entry.transcript)}: ${entry.spokenText}` };
      if (active.sideband?.send(event)) {
        if ((entry as { originalId?: string }).originalId) inbox!.markUpdateState((entry as { originalId: string }).originalId, entry.id, 'surfaced_silent');
        else inbox!.markReplyState(entry.id, 'surfaced_silent');
      }
    }
  }

  function socketRegistered() {
    try { return loadSocketRegistration(stateDir).terminalId === primaryResolver.getAddress(); } catch { return false; }
  }

  function acceptRegistration(body: Record<string, unknown>) {
    if (config.orchestratorTerminal !== 'secretary') throw new Error('Socket registration requires the secretary target');
    const reg = registerSocket(stateDir, body);
    requestLog({ event: 'secretary.socket_registered', claudeVersion: reg.claudeVersion });
    if (reg.claudeVersion && !TESTED_CLAUDE_SOCKET_VERSIONS.includes(reg.claudeVersion)) {
      requestLog({ event: 'secretary.socket_version_changed', claudeVersion: reg.claudeVersion });
    }
    delivery!.onSocketRegistered(reg);
  }

  const normalSessionCloseReasons = new Set(['closed', 'close_requested', 'remote_hangup', 'server_shutdown', 'idle_timeout']);
  const lastStopWithoutReplyAt = new Map<string, number>();

  function checkStopWithoutReply(body: Record<string, unknown>, targetName = config.orchestratorTerminal) {
    if (!inbox || body?.hookEvent !== 'Stop') return;
    const ts = now();
    for (const entry of inbox.entries.values()) {
      if ((entry.targetName ?? 'orch') !== targetName || !['delivered', 'acked'].includes(inbox.state(entry))) continue;
      if (entry.orchSessionId && !sameSession(entry, body as DeliveryIdentity)) continue;
      const last = lastStopWithoutReplyAt.get(entry.id);
      if (last !== undefined && ts - last < 60_000) continue;
      lastStopWithoutReplyAt.set(entry.id, ts);
      if (lastStopWithoutReplyAt.size > 200) lastStopWithoutReplyAt.delete(lastStopWithoutReplyAt.keys().next().value!);
      telemetry.log('hook.stop_without_reply', {
        ...requestAttributes(entry.id),
        'orch.session_id': body.sessionId,
        error_class: 'stop_without_reply',
      }, { traceparent: entry.traceparent });
      telemetry.counter?.('hook.stop_without_reply', 1, { error_class: 'stop_without_reply' });
    }
  }

  function sessionDurationMs(session: ActiveSession) {
    return Number.isFinite(session.startedAtMs) ? Math.max(0, now() - session.startedAtMs) : 0;
  }

  function activityForSession(session: ActiveSession, snapshotAtMs = now()) {
    const sentAtMs = new Map(sentEscalations(stateDir, snapshotAtMs, config.escalationUpdateTtlMs).map(record => [record.id, record.atMs]));
    return sessionActivity(session.bridge as unknown as ActivityBridge | null,
      inbox!.snapshot().filter(entry => entry.sessionId === session.id && entry.targetName === config.orchestratorTerminal), sentAtMs, snapshotAtMs);
  }

  function sessionUsageAttributes(session: ActiveSession) {
    const usage = session.usage.snapshot();
    const cost = ((usage.usage_seconds - usage.standby_seconds) * config.liveUsdPerMinute + usage.standby_seconds * 0.02) / 60;
    return { ...usage, input_mode: session.inputMode, close_reason: session.reason || 'none', cost_usd: Math.round(cost * 1e8) / 1e8 };
  }

  function emitMicState(session: ActiveSession) {
    log({ ts: new Date().toISOString(), event: 'voice.mic_state', sessionId: session.id,
      input_mode: session.inputMode, muted: session.usage.muted, latched: session.usage.latched });
    telemetry.log('voice.mic_state', {
      correlation_id: session.id, 'voice.session_id': session.id, input_mode: session.inputMode,
      muted: session.usage.muted, latched: session.usage.latched,
    });
  }

  function emitSessionClose(session: ActiveSession, confirmed: boolean, statusCode = confirmed ? 200 : 504) {
    if (confirmed && session.closeConfirmedLogged) return;
    if (!confirmed && session.closeUnconfirmedLogged) return;
    if (confirmed) session.closeConfirmedLogged = true;
    else session.closeUnconfirmedLogged = true;
    telemetry.log('session.close', {
      correlation_id: session.id,
      'voice.session_id': session.id,
      duration_ms: sessionDurationMs(session),
      'session.close_confirmed': Boolean(confirmed),
      'http.status_code': statusCode,
      close_reason: session.reason,
    });
  }

  function recordUsage(session: ActiveSession) {
    if (session.usageLogged) return;
    session.usageLogged = true;
    const reason = session.reason || 'closed';
    const usage = sessionUsageAttributes(session);
    session.usageSeconds = usage.usage_seconds;
    log({ ts: new Date().toISOString(), event: 'session.usage', sessionId: session.id,
      reason, usageSeconds: usage.usage_seconds, estUsd: usage.cost_usd, ...usage });
    telemetry.log('session.usage', {
      correlation_id: session.id,
      'voice.session_id': session.id,
      ...usage,
      'session.close_confirmed': Boolean(session.confirmed),
      ...(!normalSessionCloseReasons.has(reason) ? { error_class: reason } : {}),
    });
  }

  function forgetSession(session: ActiveSession) {
    session.idleTimer?.stop(); session.usage.finish();
    recordUsage(session);
    sessionClearTimer(session.capTimer); sessionClearTimer(session.retryTimer); sessionClearTimer(session.pruneTimer);
    clearInterval(session.heartbeatTimer as ReturnType<typeof setInterval>); session.heartbeatTimer = null;
    const key = encodeURIComponent(session.id);
    if (sessions.get(key) === session) {
      sessions.delete(key);
      const status = session.confirmed ? 200 : 504;
      record('session.pruned', session.id, status);
      telemetry.log('session.pruned', {
        correlation_id: session.id,
        'voice.session_id': session.id,
        duration_ms: sessionDurationMs(session),
        'session.close_confirmed': Boolean(session.confirmed),
        'http.status_code': status,
      });
    }
  }

  function finishSession(session: ActiveSession, confirmed: boolean) {
    session.idleTimer?.stop(); session.usage.finish();
    sessionClearTimer(session.capTimer); sessionClearTimer(session.retryTimer); sessionClearTimer(session.pruneTimer);
    clearInterval(session.heartbeatTimer as ReturnType<typeof setInterval>); session.heartbeatTimer = null;
    session.alerts?.stop();
    for (const [id, pending] of updateSpans) if (pending.sessionId === session.id) {
      finishUpdateSpan(pending, 'deferred_on_close'); updateSpans.delete(id);
    }
    session.ended = true; session.confirmed = confirmed || session.confirmed;
    session.bridge?.onSidebandEvent({ type: 'session.closed' });
    session.bridge = null;
    session.sideband?.dispose(); session.sideband = null;
    if (active === session) active = null;
    if (session.confirmed) {
      emitSessionClose(session, true, 200);
      recordUsage(session);
      if (stopping) forgetSession(session);
      else {
        session.pruneTimer = sessionSetTimer(() => forgetSession(session), statusRetentionMs);
        (session.pruneTimer as { unref?: () => void } | undefined)?.unref?.();
      }
    }
  }

  function openSideband(session: ActiveSession) {
    session.sideband = attachSideband({ sessionId: session.id, apiKey, WebSocketImpl, sessionStarted: session.started,
      onAudioActivity: sample => session.bridge?.onAudioActivity(sample as Parameters<VoiceBridge['onAudioActivity']>[0]),
      onParseError: errorClass => {
        telemetry.counter?.('sideband_parse_error', 1, { error_class: errorClass || 'invalid_json' });
      },
      onEvent: event => {
        if (event.type === 'session.started') { session.started = true; session.alerts?.start(); queueMicrotask(() => surfacePriorSessionReplies({ includeSameSession: true })); }
        if (Number.isFinite(event.usage?.seconds) && event.usage!.seconds! >= 0) {
          session.usageSeconds = event.usage!.seconds!;
          session.usage.setUsageSeconds(event.usage!.seconds!);
        }
        if (event.type === 'session.paused') session.usage.setPaused(true);
        if (event.type === 'session.resumed') session.usage.setPaused(false);
        if (event.type === 'session.input_audio.muted' || event.type === 'session.input_audio.unmuted') {
          session.usage.setMuted(event.type === 'session.input_audio.muted');
          emitMicState(session);
        }
        if (event.type === 'session.delegation.created' && event.delegation?.target === 'client') {
          session.alerts?.onTurn(event.delegation.id!);
        }
        session.bridge?.onSidebandEvent(event as Parameters<VoiceBridge['onSidebandEvent']>[0]);
        if (event.type === 'session.closed') {
          session.reason ||= ['close_requested', 'connection_lost', 'session_limit', 'expired', 'content', 'remote_hangup'].includes(event.reason as string) ? event.reason! : 'closed';
          session.resolveClosed(true); finishSession(session, true);
        }
      },
      onError: error => {
        const errorClass = error?.errorClass || 'sideband_ws_error';
        record('sideband.error', session.id, 502);
        telemetry.log('sideband.error', {
          correlation_id: session.id,
          'voice.session_id': session.id,
          'http.status_code': 502,
          error_class: errorClass,
        });
        if (active === session && !session.closing) void closeSession(session, 'sideband_lost');
      },
      onClose: (event: { code?: number } = {}) => {
        const { code } = event;
        if (active === session && !session.confirmed && !session.closing) {
          const errorClass = Number.isInteger(code) && code! >= 1000 && code! <= 4999 ? `close_${code}` : 'close_unknown';
          telemetry.log('sideband.error', {
            correlation_id: session.id,
            'voice.session_id': session.id,
            'http.status_code': 502,
            error_class: errorClass,
          });
          void closeSession(session, 'sideband_lost');
        }
      },
    });
    return session.sideband.ready;
  }

  async function closeSession(session: ActiveSession | null = active, reason = 'close_requested'): Promise<boolean> {
    if (!session || session.confirmed) return true;
    if (session.closePromise) return session.closePromise;
    if (session.closeAttempts && now() >= session.retryDeadlineMs) {
      finishSession(session, false); forgetSession(session); return false;
    }
    session.closePromise = (async () => {
      session.closeAttempts++;
      session.closing = true; session.reason ||= reason;
      session.idleTimer?.stop(); session.usage.sample();
      sessionClearTimer(session.capTimer); sessionClearTimer(session.retryTimer);
      clearInterval(session.heartbeatTimer as ReturnType<typeof setInterval>); session.heartbeatTimer = null;
      record('session.close_requested', session.id);
      telemetry.log('session.close_requested', {
        correlation_id: session.id,
        'voice.session_id': session.id,
        duration_ms: sessionDurationMs(session),
        'session.close_confirmed': false,
        close_reason: session.reason,
      });
      session.bridge?.onSidebandEvent({ type: 'session.closed' });
      const attempt = (async () => {
        if (!session.sideband || session.sideband.socket.readyState !== 1) {
          session.sideband?.dispose();
          await openSideband(session);
        }
        session.sideband?.requestClose();
        return session.whenClosed;
      })().catch(() => false);
      let timer: TimerHandle | undefined;
      const result = await Promise.race([attempt,
        new Promise<boolean>(resolve => { timer = sessionSetTimer(() => resolve(false), closeTimeoutMs); })]);
      const confirmed = session.confirmed || result;
      sessionClearTimer(timer); finishSession(session, confirmed);
      record(confirmed ? 'session.closed' : 'session.close_unconfirmed', session.id, confirmed ? 200 : 504);
      if (!confirmed) emitSessionClose(session, false, 504);
      const remaining = session.retryDeadlineMs - now();
      if (!confirmed && remaining <= 0) forgetSession(session);
      else if (!confirmed && !stopping) {
        session.retryTimer = sessionSetTimer(() => { void closeSession(session, session.reason); }, Math.min(closeRetryMs, remaining));
        (session.retryTimer as { unref?: () => void } | undefined)?.unref?.();
      }
      return confirmed;
    })().finally(() => { session.closing = false; session.closePromise = null; });
    return session.closePromise;
  }

  async function attachSession(id: string, sessionStartMs: number, inputMode: InputMode) {
    const session = { id, confirmed: false, closing: false, ended: false, started: false,
      startedAtMs: sessionStartMs, inputMode, closeConfirmedLogged: false, closeUnconfirmedLogged: false,
      heartbeatTimer: null, closeAttempts: 0, retryDeadlineMs: sessionStartMs + config.maxSessionMs } as ActiveSession;
    session.usage = new SessionUsage({ startedAtMs: sessionStartMs, now, getFloor: () => session.bridge?.floor ?? null });
    session.whenClosed = new Promise(resolve => { session.resolveClosed = resolve; });
    session.bridge = new VoiceBridge({ sessionId: id, config: { ...config, sessionStartMs, inputMode }, getSettings, now,
      canvasStore: resolvedCanvasStore as CanvasStore,
      telemetry, requestAttributes,
      ...(bridgeSetTimer ? { setTimer: bridgeSetTimer } : {}), ...(bridgeClearTimer ? { clearTimer: bridgeClearTimer } : {}),
      sendSideband: event => { if (!session.sideband?.send(event as unknown as { type: string; [key: string]: unknown })) throw new Error('Sideband unavailable'); },
      sendToOrchestrator: request => delivery!.send(request),
      createRequest: value => inbox!.create({ ...value, targetName: config.orchestratorTerminal }),
      retireRequest: (id, reason) => {
        if (['withdrawn', 'superseded', 'delivery_failed'].includes(reason)) inbox!.withdraw(id, reason);
      },
      answerRequest: ({ id, message, spokenText, failed, priority, queuedAtMs }) => inbox!.answer(id, {
        replyText: message as string, spokenText, replySpoken: false, late: false, failed,
        replyState: 'queued', replyPriority: priority ?? (failed ? 'urgent' : 'normal'),
        replyQueuedAtMs: queuedAtMs ?? now(),
      }),
      markReplyState: (id, replyState, fields) => {
        const original = [...inbox!.entries.values()].find(entry => entry.updates?.some(update => update.updateId === id));
        if (original) {
          inbox!.markUpdateState(original.id, id, replyState);
          if (['spoken', 'speak_failed', 'stale'].includes(replyState)) {
            finishUpdateSpan(updateSpans.get(id), replyState === 'spoken' ? 'spoken' : replyState === 'stale' ? 'stale' : 'speak_failed');
            updateSpans.delete(id);
          }
        }
        else inbox!.markReplyState(id, replyState, fields);
      },
      log: requestLog,
      notifyBlocked: kind => session.alerts?.observe({ state: 'blocked', kind }),
      isOrchestratorBlocked: () => session.alerts?.snapshot().state === 'blocked',
    });
    if (inputMode === 'ptt' && resolvedCanvasStore) {
      const state = resolvedCanvasStore.getUiState();
      const entry = state.activeCanvasId
        ? resolvedCanvasStore.getManifest(state.activeCanvasId, { htmlRevision: state.htmlRevision ?? undefined })
        : null;
      session.bridge.onCanvasState(state, entry?.manifest ?? null);
    }
    let alertSequence = 0, blockedTargetAddress: string | null = null;
    session.alerts = new BlockedAlerts({ pollMs: config.blockedPollMs,
      telemetry, sessionId: session.id, target: config.blockedTerminal || 'orch', now,
      readStatus: async options => {
        const target = await (readTargetImpl ?? readTarget)({ hcBin: config.hcBin,
          terminal: config.blockedTerminal || 'orch', ...(hcExecFileImpl ? { execFileImpl: hcExecFileImpl as ManagedExecFile } : {}), ...options });
        blockedTargetAddress = target?.state === 'live' ? (target.address as string) : null;
        return (readOrchestratorStatus ? readOrchestratorStatus(options) : summarizeOrchestratorStatus(target)) as OrchestratorStatus | Promise<OrchestratorStatus>;
      },
      readWorkers: options => (readManagedTerminalsImpl ?? readManagedTerminals)({ ...options, hcBin: config.hcBin,
        ...(hcExecFileImpl ? { execFileImpl: hcExecFileImpl as ManagedExecFile } : {}) }),
      excludeWorkers: () => ['orch', config.blockedTerminal || 'orch', blockedTargetAddress, config.orchestratorTerminal, primaryResolver.getAddress(), typedResolver.getAddress()] as string[],
      speakWorker: (content, address) => Boolean(session.bridge?.enqueueNotice({ key: `worker:${address}`, content, priority: 'urgent' })),
      cancelWorker: address => session.bridge?.dropNotice(`worker:${address}`) as unknown as void,
      log: entry => log({ ts: new Date().toISOString(), sessionId: session.id, ...entry } as unknown as ServerLogEntry),
      speak: (message, state, delegationId) => Boolean(session.bridge?.enqueueNotice({
        key: state === 'reminder' ? 'blocked_reminder' : 'blocked_status',
        delegationId,
        content: message,
        priority: 'urgent',
        eventId: `orch_alert_${++alertSequence}`,
      })),
    });
    active = session; sessions.set(encodeURIComponent(id), session);
    session.capTimer = sessionSetTimer(() => { void closeSession(session, 'session_limit'); }, Math.max(0, session.retryDeadlineMs - now()));
    (session.capTimer as { unref?: () => void } | undefined)?.unref?.();
    try {
      await openSideband(session);
      if (session.ended) throw new Error('Session closed during attachment');
    } catch (error) {
      await closeSession(session, 'setup_failed');
      throw new UpstreamError(502, 'Voice sideband connection failed',
        (error as { errorClass?: string } | null | undefined)?.errorClass ? { errorClass: (error as { errorClass: string }).errorClass } : {});
    }
    session.idleTimer = new SessionIdleTimer({ startedAtMs: sessionStartMs, inputMode, now, getSettings,
      getFloor: () => session.bridge!.floor, getActivity: () => activityForSession(session),
      onCheck: () => session.usage.sample(),
      onIdle: idleCloseMs => { session.idleCloseMs = idleCloseMs; void closeSession(session, 'idle_timeout'); },
      ...(idleSetTimer ? { setTimer: idleSetTimer } : {}), ...(idleClearTimer ? { clearTimer: idleClearTimer } : {}),
    });
    telemetry.log('session.open', {
      correlation_id: session.id,
      'voice.session_id': session.id,
      duration_ms: sessionDurationMs(session),
      'session.close_confirmed': false,
      input_mode: session.inputMode,
    });
    session.heartbeatTimer = setInterval(() => {
      if (session.ended || session.closing) return;
      telemetry.log('session.heartbeat', {
        correlation_id: session.id,
        'voice.session_id': session.id,
        duration_ms: sessionDurationMs(session),
        'session.close_confirmed': false,
        ...sessionUsageAttributes(session),
      });
    }, sessionHeartbeatMs);
    session.heartbeatTimer.unref?.();
  }

  function activeDesktopSession() {
    for (const session of sessions.values()) {
      if (!session.ended && !session.closing && session.bridge?.inputMode === 'ptt') return session;
    }
    return null;
  }

  let unsubscribeCanvasState: (() => void) | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let crashRecorded = false;

  function routingTelemetryAttributes() {
    return {
      'voice.mode': config.mode,
      'voice.delivery_target': config.orchestratorTerminal,
      'voice.announcer_target': config.blockedTerminal || 'orch',
      'executor.transport': getSettings().orchTransport,
    };
  }

  function emitServerStart() {
    telemetry.log('server.start', {
      'service.version': voiceVersion,
      ...routingTelemetryAttributes(),
      'voice.max_session_ms': config.maxSessionMs,
      'voice.telemetry_enabled': Boolean(telemetry.enabled),
      'voice.tailnet_tls_enabled': Boolean(config.tailnetTls?.enabled),
    });
  }

  function emitServerHeartbeat() {
    const pending = inbox ? [...inbox.entries.values()].filter(entry => inbox.state(entry) === 'pending').length : 0;
    telemetry.log('server.heartbeat', {
      ...routingTelemetryAttributes(),
      'voice.session_active': Boolean(active && !active.ended && !active.closing),
      'queue.depth': pending,
    });
  }

  function recordCrash(errorClass: string) {
    if (crashRecorded) return false;
    crashRecorded = true;
    log({ ts: new Date().toISOString(), event: 'server.crash', sessionId: active?.id ?? null, status: 500, ms: 0, errorClass });
    telemetry.log('server.crash', { error_class: errorClass });
    telemetry.counter?.('server.crash', 1, { error_class: errorClass });
    return true;
  }

  function shutdown() {
    shutdownPromise ??= (async () => {
      stopping = true;
      await alertPoller?.close();
      alertOrchestrator?.close();
      clearInterval(expiryTimer as ReturnType<typeof setInterval>);
      clearInterval(heartbeatTimer as ReturnType<typeof setInterval>); heartbeatTimer = null;
      whois?.clearCache();
      if (tlsServer?.listening) tlsServer.close();
      tlsServer?.closeAllConnections();
      for (const timer of idleSettleTimers.values()) clearTimeout(timer);
      idleSettleTimers.clear();
      syncOrchIdleFlag(false);
      dashboardAssets.close(); settings.close();
      unsubscribeCanvasState?.(); unsubscribeCanvasState = null;
      canvasHandler?.closeAllStreams();
      clearInterval(deliveryTimer as ReturnType<typeof setInterval>); clearInterval(retentionTimer as ReturnType<typeof setInterval>); clearInterval(watcherMaintenanceTimer as ReturnType<typeof setInterval>);
      delivery?.close();
      if (typedDelivery && typedDelivery !== delivery) typedDelivery.close();
      if (creating) { try { await creating; } catch {} }
      const tracked = [...sessions.values()];
      for (const session of tracked) { sessionClearTimer(session.retryTimer); sessionClearTimer(session.pruneTimer); }
      const results = await Promise.all(tracked.map(session => closeSession(session, 'server_shutdown')));
      for (const session of tracked) forgetSession(session);
      orchestrator?.close?.();
      if (typedOrchestrator && typedOrchestrator !== orchestrator) typedOrchestrator.close?.();
      const confirmed = results.every(Boolean);
      if (!crashRecorded) telemetry.log('server.stop', { 'session.close_confirmed': confirmed });
      await telemetry.close({ timeoutMs: telemetryCloseTimeoutMs });
      return confirmed;
    })();
    return shutdownPromise;
  }

  function recordTailnetAuthFailure(result: AuthResult) {
    if (result.kind === 'whois_failed') {
      log({ ts: new Date().toISOString(), event: 'auth.whois_failed', sessionId: null, status: 403, ms: 0, errorClass: result.reason });
      telemetry.log('auth.whois_failed', { error_class: result.reason, 'http.status_code': 403 });
    } else {
      log({ ts: new Date().toISOString(), event: 'auth.denied', sessionId: null, status: 403, ms: 0, errorClass: result.reason });
      telemetry.log('auth.denied', { error_class: result.reason, 'http.status_code': 403 });
    }
  }
  const authorizeRequest = (req: AuthRequestLike) => requestListener.get(req) === 'tailnet'
    ? authorizeTailnetRequest(req, { tailscaleHost: config.tailscaleHost, bindHost: config.tailnetTls!.bindHost!,
        port: config.tailnetTls!.port || (tlsServer!.address() as AddressInfo).port, whois: whois! })
    : authorizeClientRequest(req, { ...config, port: config.port || ((server.address() as AddressInfo | null)?.port as number) });

  async function handleRequest(req: ServerRequest, res: http.ServerResponse, listener: ListenerKind) {
    requestListener.set(req, listener);
    const started = performance.now();
    let sessionId: string | null = null, requestId: string | null = null;
    let upstreamDetails: Record<string, unknown> = {};
    let quietStatusPoll = false;
    let httpRoute = 'unmatched';
    let httpErrorClass: string | null = null;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.once('finish', () => {
      const durationMs = Math.max(0, Math.round(performance.now() - started));
      if (!(res.statusCode === 200 && QUIET_HTTP_ROUTES.has(`${req.method} ${httpRoute}`))) {
        const errorClass = httpErrorClass ?? (res.statusCode >= 400 ? httpStatusErrorClass(res.statusCode) : null);
        const reqAttrs = requestId ? requestAttributes(requestId) : {};
        telemetry.log('http.request', {
          'http.request.method': req.method,
          'http.route': httpRoute,
          'http.status_code': res.statusCode,
          duration_ms: durationMs,
          ...reqAttrs,
          ...(sessionId ? { 'voice.session_id': sessionId } : {}),
          ...(!reqAttrs.correlation_id && sessionId ? { correlation_id: sessionId } : {}),
          ...(errorClass ? { error_class: errorClass } : {}),
        }, { traceparent: requestId ? inbox?.entries.get(requestId)?.traceparent : undefined });
      }
      if (quietStatusPoll && res.statusCode === 200) return;
      requestLog({ event: 'request.completed', sessionId, ...(requestId ? { requestId } : {}),
        status: res.statusCode, ms: durationMs, ...upstreamDetails });
    });
    try {
      const pathname = new URL(req.url, 'http://localhost').pathname;
      httpRoute = httpRouteTemplate(pathname);
      let authResult: AuthResult | null = null;
      if (listener === 'tailnet') {
        if (/^\/internal(?:\/|$)/.test(pathname)) {
          recordTailnetAuthFailure({ kind: 'denied', reason: 'internal_route_blocked' } as AuthResult);
          req.resume(); json(res, 403, { error: 'forbidden' }); return;
        }
        authResult = await authorizeRequest(req);
        if (!authResult.ok) {
          recordTailnetAuthFailure(authResult);
          req.resume(); json(res, 403, { error: 'forbidden' }); return;
        }
      }
      if (pathname === '/internal/notice') {
        if (req.method !== 'POST') { req.resume(); json(res, 405, { error: 'Method not allowed' }, { Allow: 'POST' }); return; }
        if (!clientMode || !authorizeInternalHook(req, token!).ok) {
          req.resume(); json(res, 401, { error: 'unauthorized' }); return;
        }
        const parsed = noticeSchema.safeParse(await readJson(req));
        if (!parsed.success) { json(res, 400, { error: 'invalid_notice' }); return; }
        const result = notices.route(parsed.data);
        if (result.status === 429) res.setHeader('Retry-After', String(result.retryAfterSeconds ?? 60));
        json(res, result.status, result.body); return;
      }
      if (pathname === '/internal/escalation-result') {
        if (req.method !== 'POST') { req.resume(); json(res, 405, { error: 'Method not allowed' }, { Allow: 'POST' }); return; }
        if (!clientMode || !authorizeInternalHook(req, token!).ok) {
          req.resume(); json(res, 403, { error: 'forbidden' }); return;
        }
        const parsed = escalationResultSchema.safeParse(await readJson(req));
        if (!parsed.success) { json(res, 400, { error: 'invalid_escalation_result' }); return; }
        requestId = parsed.data.id;
        const result = queueEscalationUpdate(parsed.data.id, parsed.data.message, { direct: true, receivedAtMs: now() });
        json(res, result.status, result.body); return;
      }
      if (pathname === '/internal/question' || pathname.startsWith('/internal/question/')) {
        if (!clientMode || !authorizeInternalHook(req, token!).ok) {
          req.resume(); json(res, 403, { error: 'forbidden' }); return;
        }
        const waiting = pathname.match(/^\/internal\/question\/(q-[a-f0-9-]{36})\/wait$/);
        if (pathname !== '/internal/question' && !waiting) { req.resume(); json(res, 404, { error: 'Not found' }); return; }
        if (req.method !== 'POST') { req.resume(); json(res, 405, { error: 'Method not allowed' }, { Allow: 'POST' }); return; }
        const body = await readJson(req);
        if (Object.hasOwn(body, 'agent_id') || body.hookEvent !== 'PreToolUse' || body.toolName !== 'AskUserQuestion') {
          json(res, 400, { error: 'AskUserQuestion top-level PreToolUse required' }); return;
        }
        if (typeof body.sessionId !== 'string' || !body.sessionId || body.sessionId.length > 256
            || typeof body.terminalId !== 'string' || !Number.isInteger(body.interactivePid) || (body.interactivePid as number) < 1
            || typeof body.toolUseId !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(body.toolUseId)
            || typeof body.questionsHash !== 'string' || !/^[a-f0-9]{64}$/.test(body.questionsHash)) {
          throw new RequestError(400, 'Invalid question binding');
        }
        if (!waiting && (!validQuestions(body.questions) || questionsHash(body.questions) !== body.questionsHash)) {
          throw new RequestError(400, 'Invalid single-choice question');
        }
        if (!await isTarget(body.terminalId)) { json(res, 409, { error: 'Non-target hook' }); return; }
        const live = active;
        const turn = turnStateByTerminal.get(body.terminalId);
        const entry = inbox!.entries.get(turn?.voiceRequestId as string);
        const voiceTurn = () => active === live && live?.started && !live.closing && !live.ended && live.bridge
          && getSettings().voiceAnswersEnabled && turnStateByTerminal.get(body.terminalId as string)?.voiceRequestId === turn?.voiceRequestId
          && turnStateByTerminal.get(body.terminalId as string)?.sessionId === body.sessionId
          && turnStateByTerminal.get(body.terminalId as string)?.state === 'working'
          && turn?.state === 'working' && turn.sessionId === body.sessionId && entry?.state === 'acked'
          && entry.interactivePid === body.interactivePid && entry.sessionId === live.id && entry.targetName === config.orchestratorTerminal && sameSession(entry, body as unknown as DeliveryIdentity);
        if (!voiceTurn()) { json(res, 409, { error: 'No active voice turn' }); return; }
        if (!waiting) {
          const opened = live!.bridge!.questions.start({ ...body, voiceRequestId: entry!.id } as Parameters<VoiceBridge['questions']['start']>[0], body.questions as Parameters<VoiceBridge['questions']['start']>[1], getSettings().voiceAnswerWindowMs);
          json(res, 200, { ok: true, ...opened }); return;
        }
        const controller = new AbortController();
        const disconnected = () => { if (!res.writableEnded) controller.abort(); };
        res.once('close', disconnected);
        let result;
        const waitPromise = live!.bridge!.questions.wait(waiting[1], body as unknown as Parameters<VoiceBridge['questions']['wait']>[1], controller.signal);
        onQuestionWait?.(waiting[1], Boolean(live!.bridge!.questions.current?.qid === waiting[1] && live!.bridge!.questions.current.waiters.size > 0));
        try { result = await waitPromise; }
        finally { res.off('close', disconnected); }
        if (!result || !voiceTurn() || live!.bridge!.questions.current?.qid !== waiting[1]) {
          json(res, 409, { error: 'Stale question' }); return;
        }
        json(res, 200, { ok: true, ...result }); return;
      }
      if (pathname.startsWith('/internal/hook/')) {
        if (!clientMode || !authorizeInternalHook(req, token!).ok) {
          req.resume(); json(res, 403, { error: 'forbidden' }); return;
        }
        if (!['/internal/hook/claim', '/internal/hook/ack', '/internal/hook/stop', '/internal/hook/state', '/internal/hook/register'].includes(pathname)) {
          req.resume(); json(res, 404, { error: 'Not found' }); return;
        }
        if (req.method !== 'POST') { req.resume(); json(res, 405, { error: 'Method not allowed' }, { Allow: 'POST' }); return; }
        const body = await readJson(req);
        const stopMs = now();
        if (Object.hasOwn(body, 'agent_id')) { json(res, 403, { error: 'Top-level hook required' }); return; }
        if ((pathname.endsWith('/claim') || pathname.endsWith('/ack') || pathname.endsWith('/state'))
            && (typeof body.sessionId !== 'string' || !body.sessionId || typeof body.terminalId !== 'string'
              || !Number.isInteger(body.interactivePid) || (body.interactivePid as number) < 1)) throw new RequestError(400, 'Invalid hook identity');
        const shouldCheckTypedHook = separateTypedTarget && !pathname.endsWith('/register') && (
          [...inbox!.entries.values()].some(entry => entry.kind === 'typed')
          || (pathname.endsWith('/state') && ['Stop', 'StopFailure', 'UserPromptSubmit'].includes(body.hookEvent as string))
          || (typeof body.id === 'string' && body.id.startsWith('t-'))
          || body.matchedBy === 'typed-binding'
          || (body.reply as { matchedBy?: unknown } | undefined)?.matchedBy === 'typed-binding'
        );
        const hookTarget = await isTarget(body.terminalId)
          ? { role: 'primary' as const, targetName: config.orchestratorTerminal }
          : (shouldCheckTypedHook && await typedResolver.matches(body.terminalId)
              ? { role: 'typed' as const, targetName: 'orch' } : null);
        if (!hookTarget) {
          if (pathname.endsWith('/state') || pathname.endsWith('/claim')) json(res, 200, { ok: true, ignored: true });
          else json(res, 409, { ok: false, error: 'Non-target hook' });
          return;
        }
        const hookDelivery = (hookTarget.role === 'typed' ? typedDelivery : delivery)!;
        const hookEventTarget = { targetName: hookTarget.targetName, targetDelivery: hookDelivery, isPrimary: hookTarget.role === 'primary' };
        if (pathname.endsWith('/register')) {
          if (hookTarget.role !== 'primary') { json(res, 409, { ok: false, error: 'Non-target hook' }); return; }
          try { acceptRegistration(body); }
          catch { throw new RequestError(400, 'Invalid socket registration'); }
          json(res, 200, { ok: true }); return;
        }
        if (pathname.endsWith('/claim') || pathname.endsWith('/ack') || pathname.endsWith('/state')) {
          if (typeof body.sessionId !== 'string' || !body.sessionId || body.sessionId.length > 256
              || typeof body.terminalId !== 'string' || !Number.isInteger(body.interactivePid) || (body.interactivePid as number) < 1) {
            throw new RequestError(400, 'Invalid hook identity');
          }
          const allowedEvents = pathname.endsWith('/claim') ? ['PostToolUse', 'PostToolUseFailure', 'Stop']
            : pathname.endsWith('/ack') ? ['UserPromptSubmit']
            : ['UserPromptSubmit', 'PostToolUse', 'PostToolUseFailure', 'Stop', 'StopFailure'];
          if (!allowedEvents.includes(body.hookEvent as string)) throw new RequestError(400, 'Invalid hook event');
          if (pathname.endsWith('/state')) {
            quietStatusPoll = true;
            if (hookTarget.role === 'primary' && config.orchestratorTerminal === 'secretary' && body.socketPath) {
              let current;
              try { current = loadSocketRegistration(stateDir); } catch {}
              if (!current || current.sessionId !== body.sessionId || current.terminalId !== body.terminalId || current.socketPath !== body.socketPath) {
                try { acceptRegistration({ sessionId: body.sessionId, terminalId: body.terminalId,
                  interactivePid: body.interactivePid, socketPath: body.socketPath }); } catch {}
              }
            }
            if (body.hookEvent === 'UserPromptSubmit') {
              inbox!.expire();
              const promptId = typeof body.promptId === 'string' && body.promptId.length > 0 && body.promptId.length <= 256 ? body.promptId : null;
              let withdrew = false;
              for (const entry of inbox!.entries.values()) {
                if (entry.kind !== 'typed' || inbox!.state(entry) !== 'acked' || !sameSession(entry, body as unknown as DeliveryIdentity)) continue;
                if (entry.orchPromptId && promptId && entry.orchPromptId === promptId) continue;
                inbox!.withdraw(entry.id, 'interrupted');
                withdrew = true;
              }
              if (withdrew) void typedDelivery!.poll();
            }
            checkStopWithoutReply(body, hookTarget.targetName);
            const state = recordOrchEvent(body.hookEvent as string, { ...body, stopMs } as OrchEventMeta, hookEventTarget);
            json(res, 200, { ok: true, state }); return;
          }
          if (pathname.endsWith('/claim')) {
            checkStopWithoutReply(body, hookTarget.targetName);
            const entry = hookDelivery.claim(body as unknown as DeliveryIdentity);
            recordOrchEvent(entry && body.hookEvent === 'Stop' ? 'Stop-claim' : (body.hookEvent as string),
              { ...body, stopMs, ...(entry ? { voiceRequestId: entry.id } : {}) } as OrchEventMeta, hookEventTarget);
            json(res, 200, { ok: true, entry }); return;
          }
          const ackEntry = inbox!.entries.get(body.id as string);
          if (separateTypedTarget && ackEntry && (ackEntry.targetName ?? 'orch') !== hookTarget.targetName) {
            json(res, 409, { ok: false, valid: false, error: 'Non-target hook' }); return;
          }
          const result = hookDelivery.ack(body.id as string, body as unknown as DeliveryIdentity);
          recordOrchEvent('UserPromptSubmit', { ...body, voiceRequestId: result.valid ? result.entry!.id : null } as OrchEventMeta, hookEventTarget);
          json(res, result.valid ? 200 : 409, { ok: result.valid, ...result }); return;
        }
        recordOrchEvent(body.hookEvent === 'StopFailure' ? 'StopFailure' : 'Stop', { ...body, stopMs } as OrchEventMeta, hookEventTarget);
        interface HookReplyResponse { status: number; body: Record<string, unknown> }
        const processItem = (body: Record<string, unknown>): HookReplyResponse => {
          if (typeof body.id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(body.id) || typeof body.message !== 'string') {
            throw new RequestError(400, 'Invalid hook reply');
          }
          requestId = body.id;
          let orchSessionId = body.orch_session_id;
          if (Object.hasOwn(body, 'orch_session_id') && (typeof orchSessionId !== 'string'
              || safeAttributes({ 'orch.session_id': orchSessionId })['orch.session_id'] !== orchSessionId
              || orchSessionId !== body.sessionId)) {
            orchSessionId = undefined;
            requestLog({ event: 'hook.orch_session_id_invalid', requestId });
            telemetry.log('hook.orch_session_id_invalid', requestAttributes(requestId),
              { traceparent: inbox!.entries.get(requestId)?.traceparent });
          }
          inbox!.expire();
          const entry = inbox!.entries.get(body.id);
          if (separateTypedTarget && entry && (entry.targetName ?? 'orch') !== hookTarget.targetName) {
            return { status: 409, body: { accepted: false, error: 'Non-target hook' } };
          }
          if (body.update === true) {
            if (hookTarget.role !== 'primary') return { status: 409, body: { accepted: false, error: 'Non-target hook' } };
            return queueEscalationUpdate(body.id, body.message);
          }
          if (entry?.state === 'answered') { return { status: 200, body: { accepted: false, duplicate: true } }; }
          if (body.matchedBy === 'typed-binding') {
            const promptId = typeof body.promptId === 'string' && body.promptId.length > 0 && body.promptId.length <= 256 ? body.promptId : null;
            if (!entry || entry.kind !== 'typed' || inbox!.state(entry) !== 'acked'
                || !sameSession(entry, body as DeliveryIdentity) || (entry.orchPromptId && promptId && entry.orchPromptId !== promptId)) {
              return { status: 409, body: { accepted: false, error: 'No matching active typed request' } };
            }
          }
          if (entry && ['delivered', 'acked'].includes(inbox!.state(entry)) && entry.orchSessionId
              && body.terminalId === entry.terminalId && typeof body.sessionId === 'string' && !sameSession(entry, body as DeliveryIdentity)) {
            inbox!.withdraw(entry.id, 'orch_session_changed');
            telemetry.log('request.lost', {
              ...requestAttributes(entry.id),
              'voice.session_id': entry.sessionId,
              'orch.session_id': body.sessionId,
              error_class: 'orch_session_changed',
            }, { traceparent: entry.traceparent });
            telemetry.counter?.('request.lost', 1, { error_class: 'orch_session_changed' });
            if (entry.kind !== 'typed') {
              if (active?.bridge?.inFlight?.requestId === entry.id) {
                active.bridge.retire('session_changed'); active.bridge.scheduleFollowUp();
              }
              if (active?.started && !active.closing && !active.ended) {
                active.bridge?.enqueueNotice({
                  key: `voice_lost_${entry.id}`,
                  delegationId: null,
                  content: 'I lost track of that, please ask again.',
                  priority: 'urgent',
                  eventId: `voice_lost_${entry.id}`,
                });
              }
            }
            void (entry.kind === 'typed' ? typedDelivery : delivery)!.poll();
            return { status: 409, body: { accepted: false, reason: 'session_changed', error: 'Orchestrator session changed' } };
          }
          if (!entry || !['delivered', 'acked'].includes(inbox!.state(entry))
              || (entry.orchSessionId && !sameSession(entry, body as DeliveryIdentity))) {
            return { status: 409, body: { accepted: false, error: 'No matching active request' } };
          }
          sessionId = entry.sessionId;
          if (orchSessionId && entry.orch_session_id !== orchSessionId) {
            inbox!.transition(entry.id, entry.state, { orch_session_id: orchSessionId as string });
          }
          if (entry.kind === 'typed') {
            const replyText = truncateTypedReply(body.message);
            const result = inbox!.answer(entry.id, {
              replyText,
              spokenText: null,
              replyState: 'text_only',
              replySpoken: false,
              late: false,
              failed: body.failed === true,
              error: body.failed ? (body.error as string) || 'unknown' : null,
            });
            if (body.hookEvent === 'StopFailure' || !idleSettleTimers.has(hookTarget.targetName)) void typedDelivery!.poll();
            return { status: 200, body: { ok: true, ...result } };
          }
          const spokenText = body.failed ? 'I hit an error — check chat for details.'
            : spokenReply(body.message, config.maxCommentaryChars);
          const replyKind = body.escalationIntended === true || wasEscalationSent(stateDir, entry.id, now(), config.escalationUpdateTtlMs)
            ? 'receipt' : 'answer';
          const bridge = active?.bridge;
          let result: { accepted: boolean; deferred?: boolean; [key: string]: unknown };
          if (active?.id === entry.sessionId && !active.closing && bridge?.inFlight?.requestId === entry.id
              && now() - (entry.deliveredAtMs ?? entry.createdAtMs) < bridge.inFlight.answerTimeoutMs) {
            result = bridge.onHookReply({ id: entry.id, message: body.message, hookEvent: body.hookEvent as string | undefined, failed: body.failed === true, replyKind });
            if (result.accepted && !result.deferred && body.failed) inbox!.transition(entry.id, 'answered', { error: (body.error as string) || 'unknown' });
          } else {
            const priority = body.failed === true ? 'urgent' : 'normal';
            const queuedAtMs = now();
            result = inbox!.answer(entry.id, { replyText: body.message, spokenText, replySpoken: false,
              late: true, lateSurfacedAtMs: null, failed: body.failed === true,
              error: body.failed ? (body.error as string) || 'unknown' : null,
              replyState: 'queued', replyPriority: priority, replyQueuedAtMs: queuedAtMs });
            if (result.accepted) {
              if (bridge?.inFlight?.requestId === entry.id) bridge.endRequestSpan(bridge.inFlight, 'timed_out');
              const replyContext = { parent: entry.traceparent, attributes: requestAttributes(entry.id) };
              const replySpan = telemetry.startSpan('voice.reply', replyContext);
              replySpan.end({ 'event.name': body.failed ? 'failed' : 'answered' });
              requestLog({ event: 'hook_late_accepted', sessionId, requestId: entry.id,
                trace_id: replySpan.traceId, span_id: replySpan.spanId });
            }
            if (active?.id === entry.sessionId && !active.closing && !active.ended && active.bridge) {
              active.bridge.enqueueReply({
                id: entry.id, requestId: entry.id, delegationId: null, spokenText, priority, queuedAtMs, late: true,
                traceparent: entry.traceparent, replyKind,
              });
            } else {
              surfacePriorSessionReplies();
            }
          }
          if (result.accepted && body.escalationIntended === true && body.failed !== true && body.hookEvent !== 'StopFailure'
              && active?.id === entry.sessionId && !active.closing && !active.ended && bridge) {
            bridge.watchEscalation(entry.id, () => wasEscalationSent(stateDir, entry.id, now(), config.escalationUpdateTtlMs));
          }
          void delivery!.poll();
          return { status: 200, body: { ok: true, ...result } };
        };
        if (Object.hasOwn(body, 'reply') || Object.hasOwn(body, 'updates')) {
          if ((body.reply !== undefined && (!body.reply || typeof body.reply !== 'object' || Array.isArray(body.reply)))
              || !Array.isArray(body.updates) || body.updates.length > 5) throw new RequestError(400, 'Invalid batched hook reply');
          const validItem = (item: unknown) => item && typeof (item as { id?: unknown }).id === 'string' && /^[A-Za-z0-9_-]+$/.test((item as { id: string }).id) && typeof (item as { message?: unknown }).message === 'string';
          if ((body.reply && !validItem(body.reply)) || body.updates.some(item => !validItem(item))) throw new RequestError(400, 'Invalid batched hook reply');
          const identity = { sessionId: body.sessionId, terminalId: body.terminalId, interactivePid: body.interactivePid,
            hookEvent: body.hookEvent, orch_session_id: body.orch_session_id,
            ...(typeof body.promptId === 'string' ? { promptId: body.promptId } : {}) };
          const reply = body.reply ? processItem({ ...(body.reply as Record<string, unknown>), ...identity, update: false }) : null;
          const updates = (body.updates as Record<string, unknown>[]).map(item => processItem({ ...item, ...identity, update: true }));
          const accepted = [reply, ...updates].some(result => result?.body.accepted === true);
          json(res, accepted || reply?.body.duplicate ? 200 : 409, { ok: accepted || reply?.body.duplicate === true,
            accepted, reply: reply?.body ?? null, updates: updates.map(result => result.body) }); return;
        }
        const result = processItem(body);
        json(res, result.status, result.body); return;
      }
      if (pathname === '/internal/canvas' || pathname.startsWith('/internal/canvas/')) {
        if (!canvasHandler) { req.resume(); json(res, 403, { error: 'forbidden' }); return; }
        await canvasHandler.handleRequest(req, res, pathname);
        return;
      }
      if (listener === 'loopback') {
        authResult = await authorizeRequest(req);
        if (!authResult.ok) {
          req.resume(); json(res, 403, { error: 'forbidden' }); return;
        }
      }
      if (pathname === '/api/settings') {
        if (!['GET', 'POST'].includes(req.method)) {
          req.resume(); json(res, 405, { error: 'Method not allowed' }, { Allow: 'GET, POST' }); return;
        }
        if (req.method === 'GET') { req.resume(); json(res, 200, settings.describe()); return; }
        if (stopping) { req.resume(); json(res, 503, { error: 'Server is shutting down' }); return; }
        const patch = await readJson(req);
        json(res, 200, settings.update(patch)); return;
      }
      if (canvasHandler && (pathname === '/api/canvas' || pathname.startsWith('/api/canvas/'))) {
        if (pathname === '/api/canvas/events') {
          quietStatusPoll = true;
          if (stopping) { req.resume(); json(res, 503, { error: 'Server is shutting down' }); return; }
        }
        await canvasHandler.handleRequest(req, res, pathname);
        return;
      }
      const closeMatch = pathname.match(/^\/api\/session\/([^/]+)\/(close|status|mic-state)$/);
      if (closeMatch) {
        const method = closeMatch[2] === 'status' ? 'GET' : 'POST';
        if (req.method !== method) { req.resume(); json(res, 405, { error: 'Method not allowed' }, { Allow: method }); return; }
        if (closeMatch[2] !== 'mic-state') req.resume();
        if (!clientMode) { json(res, 409, { error: 'Sideband control requires client mode' }); return; }
        const session = sessions.get(closeMatch[1]);
        if (!session) { json(res, 404, { error: 'Session not found' }); return; }
        sessionId = session.id;
        if (method === 'GET') {
          quietStatusPoll = true;
          const snapshotAtMs = now();
          const activity = activityForSession(session, snapshotAtMs);
          json(res, 200, { ok: true, activity,
            echoCaption: (session.bridge?.echoCaption?.expiresAtMs as number) > snapshotAtMs ? session.bridge!.echoCaption : null,
            state: session.ended ? 'ended' : session.closing ? 'closing' : 'active',
            closed: session.confirmed, reason: session.reason || null, usageSeconds: session.usageSeconds, idleCloseMs: session.idleCloseMs ?? null,
            target: { terminal: config.orchestratorTerminal, state: primaryResolver.getState(), socketRegistered: socketRegistered(), circuitState: delivery!.breaker.state },
            orchestrator: session.alerts?.snapshot() }); return;
        }
        if (closeMatch[2] === 'mic-state') {
          const body = await readJson(req);
          if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 1 || typeof body.latched !== 'boolean') {
            throw new RequestError(400, 'Invalid microphone state');
          }
          if (session.ended || session.closing || session.inputMode !== 'ptt') {
            throw new RequestError(409, 'No active push-to-talk session');
          }
          const wasLatched = session.usage.latched;
          session.usage.setLatched(body.latched);
          if (wasLatched !== session.usage.latched) emitMicState(session);
          json(res, 200, { ok: true }); return;
        }
        const confirmed = await closeSession(session);
        json(res, confirmed ? 200 : 504, { ok: confirmed, closed: confirmed }); return;
      }
      const methods = { '/': 'GET', '/api/health': 'GET', '/api/history': 'GET', '/api/inbox': 'GET', '/api/todoit': 'GET',
        '/api/assets/version': 'GET', '/api/assets/events': 'GET', '/api/session': 'POST', '/api/orch/message': 'POST',
        '/api/client-event': 'POST' } as const;
      if (!Object.hasOwn(methods, pathname)) {
        req.resume(); json(res, 404, { error: 'Not found' });
      } else if (req.method !== methods[pathname as keyof typeof methods]) {
        req.resume(); json(res, 405, { error: 'Method not allowed' }, { Allow: methods[pathname as keyof typeof methods] });
      } else if (pathname === '/api/client-event') {
        if (stopping) { req.resume(); json(res, 503, { error: 'Server is shutting down' }); return; }
        const body = await readJson(req);
        const event = parseClientEventPayload(body);
        if (!event) {
          httpErrorClass = 'invalid_client_event';
          json(res, 400, { error: 'Invalid client event' });
          return;
        }
        const rate = clientEventRateLimiter.allow();
        if (!rate.allowed) {
          httpErrorClass = 'rate_limited';
          telemetry.counter?.('client.event_dropped', 1, { error_class: 'rate_limited' });
          json(res, 429, { error: 'rate_limited', retryAfterSec: rate.retryAfterSec }, { 'Retry-After': String(rate.retryAfterSec) });
          return;
        }
        if (event.sessionId) sessionId = event.sessionId;
        telemetry.log('client.error', {
          error_class: event.errorClass,
          'client.source': event.source,
          ...(event.sessionId ? { 'voice.session_id': event.sessionId, correlation_id: event.sessionId } : {}),
        });
        telemetry.counter?.('client.error', 1, {
          error_class: event.errorClass,
          'client.source': event.source,
        });
        requestLog({
          event: 'client.error',
          errorClass: event.errorClass,
          source: event.source,
          ...(event.sessionId ? { sessionId: event.sessionId } : {}),
        });
        json(res, 200, { ok: true });
      } else if (pathname === '/api/orch/message') {
        const result = await typedMessageHandler.handle(req, { listener, authResult, readJson }) as {
          status: number;
          body: unknown;
          headers?: http.OutgoingHttpHeaders;
          requestId?: string;
          errorClass?: string;
        };
        if (result.requestId) requestId = result.requestId;
        if (result.errorClass) httpErrorClass = result.errorClass;
        json(res, result.status, result.body, result.headers);
      } else if (pathname === '/') {
        const html = dashboardAssets.html();
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': csp }); res.end(html);
      } else if (pathname === '/api/assets/version') {
        quietStatusPoll = true;
        json(res, 200, { hash: dashboardAssets.read().hash });
      } else if (pathname === '/api/assets/events') {
        quietStatusPoll = true;
        if (stopping) { json(res, 503, { error: 'Server is shutting down' }); return; }
        dashboardAssets.subscribe(res);
      } else if (pathname === '/api/inbox') {
        quietStatusPoll = true;
        const sinceParam = new URL(req.url, 'http://localhost').searchParams.get('since');
        const snapshotAtMs = now();
        const sentAtMs = new Map(clientMode ? sentEscalations(stateDir, snapshotAtMs, config.escalationUpdateTtlMs).map(record => [record.id, record.atMs]) : []);
        let rawEntries: InboxEntry[], cursor: string | null = null, reset: boolean | undefined;
        if (sinceParam !== null && inbox) {
          inbox.expire();
          const delta = inbox.changedSince(sinceParam);
          rawEntries = delta.entries;
          cursor = delta.cursor;
          reset = delta.reset;
        } else {
          rawEntries = inbox?.snapshot() ?? [];
          cursor = inbox?.cursor() ?? null;
        }
        const entries = rawEntries.map(entry => ({ id: entry.id, kind: entry.kind === 'typed' ? 'typed' : 'voice',
          sessionId: entry.sessionId ?? null, createdAtMs: entry.createdAtMs,
          escalated: sentAtMs.has(entry.id), escalationSentAtMs: sentAtMs.get(entry.id) ?? null,
          transcript: entry.transcript, state: entry.state,
          replyText: entry.state === 'answered' ? entry.replyText ?? null : null,
          replySpoken: entry.state === 'answered' ? Boolean(entry.replySpoken) : null,
          replyState: entry.state === 'answered' ? entry.replyState ?? null : null,
          ...(entry.state === 'withdrawn' && entry.reason ? { reason: entry.reason } : {}),
          ...(entry.updates?.length ? { updates: entry.updates } : {}) }));
        json(res, 200, { entries, ...(cursor !== null ? { cursor } : {}), ...(sinceParam !== null ? { reset } : {}) });
      } else if (pathname === '/api/todoit') {
        quietStatusPoll = true;
        const rows = await readTodoitQueue({ bin: config.todoitBin, timeoutMs: config.todoitTimeoutMs, execFileImpl: todoitExecFileImpl as ReadTodoitOptions['execFileImpl'] });
        json(res, 200, { rows });
      } else if (pathname === '/api/history') {
        const query = new URL(req.url, 'http://localhost').searchParams;
        const limit = Number(query.get('limit') ?? 50), since = Number(query.get('since') ?? 0);
        if (!Number.isInteger(limit) || limit < 1 || limit > 200 || !Number.isFinite(since) || since < 0) {
          throw new RequestError(400, 'Invalid history query');
        }
        const fields = ['id', 'kind', 'seq', 'state', 'createdAtMs', 'deliveredAtMs', 'ackedAtMs', 'answeredAtMs',
          'transcript', 'spokenText', 'replyText', 'replySpoken', 'replyState', 'replyPriority',
          'replyQueuedAtMs', 'replySpokenAtMs', 'late', 'lateSurfacedAtMs', 'failed', 'error', 'reason', 'updates'] as const;
        const entries = (inbox?.history({ limit, since }) ?? []).map(entry =>
          Object.fromEntries(fields.filter(key => entry[key] !== undefined).map(key => [key, entry[key]])));
        json(res, 200, { entries });
      } else if (pathname === '/api/health') {
        json(res, 200, { ok: true, mode: config.mode, voice: config.voice, liveUsdPerMinute: config.liveUsdPerMinute, maxSessionMs: config.maxSessionMs, typedBox: config.typedBox });
      } else {
        const { sdp, inputMode = 'hands_free' } = await readJson(req);
        if (!['ptt', 'hands_free'].includes(inputMode as string)) throw new RequestError(400, 'Invalid input mode');
        buildSessionPayload({ mode: config.mode, sdp: sdp as string, config });
        if (stopping) { json(res, 503, { error: 'Server is shutting down' }); return; }
        if (creating) { json(res, 409, { error: 'Session creation already in progress' }); return; }
        const createStartMs = now();
        const createSpan = telemetry.startSpan?.('voice.session.create', {
          attributes: { 'voice.mode': config.mode, input_mode: inputMode },
        });
        creating = (async () => {
          if (clientMode && !await closeSession()) throw new RequestError(503, 'Previous session closure is unconfirmed');
          const sessionStartMs = now();
          const result = await createLiveWebRTCSession({ apiKey, mode: config.mode, sdp: sdp as string, config, fetchImpl });
          sessionId = result.session.id;
          if (clientMode) await attachSession(sessionId, sessionStartMs, inputMode as InputMode);
          return result;
        })();
        try {
          const result = await creating;
          if (clientMode && (stopping || res.destroyed)) {
            await closeSession();
            createSpan?.end({ ...(sessionId ? { 'voice.session_id': sessionId, correlation_id: sessionId } : {}),
              'http.status_code': 503, duration_ms: Math.max(0, now() - createStartMs), error_class: 'session_closed_during_setup' });
            if (!res.destroyed) json(res, 503, { error: 'Session closed during setup' });
          } else {
            createSpan?.end({ 'voice.session_id': sessionId, correlation_id: sessionId,
              'http.status_code': 201, duration_ms: Math.max(0, now() - createStartMs) });
            json(res, 201, result);
          }
        } catch (error) {
          const errStatus = error instanceof RequestError ? (error.status || 400)
            : error instanceof UpstreamError ? (error.status === 504 ? 504 : 502) : 500;
          const errClass = error instanceof UpstreamError
            ? (error.status === 504 ? 'upstream_timeout' : (error.errorClass ?? 'upstream_error'))
            : error instanceof RequestError ? httpStatusErrorClass(errStatus) : 'internal_error';
          createSpan?.end({ ...(sessionId ? { 'voice.session_id': sessionId, correlation_id: sessionId } : {}),
            'http.status_code': errStatus, duration_ms: Math.max(0, now() - createStartMs), error_class: errClass });
          throw error;
        } finally { creating = null; }
      }
    } catch (error) {
      if (res.destroyed || res.writableEnded) return;
      if (error instanceof SettingsValidationError) {
        httpErrorClass = 'settings_validation';
        json(res, 400, { error: error.message, errors: error.errors });
      } else if (error instanceof TodoitError) {
        httpErrorClass = 'todoit_error';
        json(res, error.status, { error: error.message });
      } else if (error instanceof RequestError || error instanceof InvalidSessionInput) {
        const status = error instanceof RequestError ? (error.status || 400) : 400;
        httpErrorClass = error instanceof InvalidSessionInput ? 'invalid_session_input' : httpStatusErrorClass(status);
        json(res, status, { error: error.message });
      } else if (error instanceof UpstreamError) {
        httpErrorClass = error.status === 504 ? 'upstream_timeout' : 'upstream_error';
        upstreamDetails = Object.fromEntries(Object.entries({ upstreamStatus: error.upstreamStatus,
          upstreamCode: error.upstreamCode, type: error.type, requestId: error.requestId }).filter(([, value]) => value !== undefined));
        json(res, error.status === 504 ? 504 : 502, { error: error.message,
          upstreamStatus: error.upstreamStatus, upstreamCode: error.upstreamCode });
      } else {
        httpErrorClass = 'internal_error';
        json(res, 500, { error: 'Internal server error' });
      }
    }
  }
  const server: AppServer = Object.assign(http.createServer((req, res) => { void handleRequest(req as ServerRequest, res, 'loopback'); }), { shutdown, tlsServer: null as https.Server | null, recordCrash });
  const tlsServer = credentials ? https.createServer(credentials, (req, res) => { void handleRequest(req as ServerRequest, res, 'tailnet'); }) : null;
  server.tlsServer = tlsServer;
  if (tlsServer) {
    tlsServer.requestTimeout = 30_000;
    tlsServer.headersTimeout = 15_000;
    tlsServer.once('listening', () => {
      telemetry.log('server.tailnet_listening', { 'voice.tailnet_tls_enabled': true });
    });
    const checkCertExpiry = () => {
      const remaining = credentials!.validToMs - now();
      if (remaining < 14 * 86_400_000) {
        const errorClass = remaining <= 0 ? 'cert_expired' : 'cert_expiring_soon';
        log({ ts: new Date().toISOString(), event: 'tls.cert_expiring', sessionId: null, status: 200, ms: 0,
          daysRemaining: Math.max(0, Math.ceil(remaining / 86_400_000)), errorClass });
        telemetry.log('tls.cert_expiring', { error_class: errorClass });
      }
    };
    checkCertExpiry();
    expiryTimer = setInterval(checkCertExpiry, 86_400_000);
    expiryTimer.unref();
  }
  if (canvasEnabled) {
    let resolvedActionSink = canvasActionSink;
    if (resolvedActionSink === undefined && canvasSpoolEnv?.VOICE_CANVAS_SPOOL_ENABLED === '1') {
      const watcherPort = Number(canvasSpoolEnv.ORCH_WATCH_PORT || 4792);
      const watcherStateDir = canvasSpoolEnv.ORCH_WATCH_STATE_DIR || path.join(os.homedir(), '.local/state/console-orch');
      if (Number.isInteger(watcherPort) && watcherPort >= 1 && watcherPort <= 65535) {
        resolvedActionSink = createWatcherSpoolAdapter({
          watcherPort,
          watcherStateDir,
          getCallbackPort: () => {
            const addr = server.address();
            return typeof addr === 'object' && addr ? addr.port : null;
          },
          fetchImpl,
        });
      }
    }
    canvasHandler = createCanvasHandler({
      store: resolvedCanvasStore!,
      canvasToken: resolvedCanvasToken!,
      authorizeClient: authorizeRequest,
      actionSink: resolvedActionSink,
    });
    unsubscribeCanvasState = resolvedCanvasStore!.subscribeState((state: CanvasUiState) => {
      const entry = state.activeCanvasId
        ? resolvedCanvasStore!.getManifest(state.activeCanvasId, { htmlRevision: state.htmlRevision ?? undefined })
        : null;
      activeDesktopSession()?.bridge?.onCanvasState(state, entry?.manifest ?? null);
    });
  }
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;
  server.once('listening', () => {
    let initStage = 'inbox';
    try {
      inbox?.initialize();
      initStage = 'startup';
      resolvedCanvasStore?.initialize();
      inboxReady = true;
      restoreTurnState();
      alertPoller?.start();
      syncOrchIdleFlag();
      void delivery?.poll();
      if (separateTypedTarget) void typedDelivery?.poll();
      emitServerStart();
      heartbeatTimer = setInterval(emitServerHeartbeat, serverHeartbeatMs);
      heartbeatTimer.unref?.();
    } catch (error) {
      recordCrash(initStage === 'inbox' ? 'inbox_corrupt' : 'startup_failed');
      server.close();
      server.emit('error', error);
    }
  });
  const fatalError = () => {
    recordCrash('startup_failed');
    server.close(); server.closeAllConnections();
    tlsServer?.close(); tlsServer?.closeAllConnections();
    void shutdown();
  };
  server.on('error', fatalError); tlsServer?.on('error', fatalError);
  server.once('close', () => { void shutdown(); });
  return server;
}

export function main({ config = loadConfig(), apiKey = loadApiKey(config.keyPath), log, createServer = createAppServer, exit = null, telemetry = null, telemetryCloseTimeoutMs = 2000, crashCloseTimeoutMs = 1000 }: MainOptions = {}): AppServer {
  const dropEvent = 'telemetry.dropped';
  let resolvedTelemetry: TelemetryClient | undefined;
  log ??= createJsonlLogger(config, { telemetry: { log: (name, attrs, context) => resolvedTelemetry?.log(name, attrs as SafeAttributes | undefined, context) as boolean } });
  resolvedTelemetry = telemetry ?? createTelemetry({
    onDrop: drop => log({ ts: new Date().toISOString(), event: dropEvent, ...drop }),
  });
  const server = createServer({ config, apiKey, log, telemetry: resolvedTelemetry, telemetryCloseTimeoutMs });
  let shuttingDown = false;
  let crashStopping: Promise<void> | null = null;
  const stop = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    server.close(); server.tlsServer?.close();
    const confirmed = await server.shutdown();
    server.closeAllConnections(); server.tlsServer?.closeAllConnections();
    const code = confirmed && !process.exitCode ? 0 : 1;
    if (exit) exit(code);
    else if (code) process.exitCode = code;
  };
  const stopForCrash = (errorClass: string) => {
    process.exitCode = 1;
    if (crashStopping) return crashStopping;
    crashStopping = (async () => {
      server.recordCrash?.(errorClass);
      shuttingDown = true;
      server.close(); server.tlsServer?.close();
      await resolvedTelemetry!.flush({ timeoutMs: 1000 });
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        server.shutdown(),
        new Promise<void>(resolve => { timer = setTimeout(resolve, crashCloseTimeoutMs); timer.unref?.(); }),
      ]).finally(() => { clearTimeout(timer); });
      server.closeAllConnections(); server.tlsServer?.closeAllConnections();
      if (exit) exit(1);
    })();
    return crashStopping;
  };
  const writeCrashError = (value: unknown) => {
    process.stderr.write(`${typeof (value as { stack?: unknown } | null | undefined)?.stack === 'string' ? (value as { stack: string }).stack : inspect(value)}\n`);
  };
  const onUncaught = (err: unknown) => {
    writeCrashError(err);
    void stopForCrash('uncaught_exception');
  };
  const onUnhandled = (reason: unknown) => {
    writeCrashError(reason);
    void stopForCrash('unhandled_rejection');
  };
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  process.once('uncaughtException', onUncaught); process.once('unhandledRejection', onUnhandled);
  server.once('close', () => {
    process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop);
    process.removeListener('uncaughtException', onUncaught); process.removeListener('unhandledRejection', onUnhandled);
  });
  const onError = () => {
    process.stderr.write('Voice server listener failed\n');
    void stopForCrash('startup_failed');
  };
  server.on('error', onError); server.tlsServer?.on('error', onError);
  server.listen(config.port, config.host, () => {
    if (shuttingDown || !server.listening) return;
    log({ ts: new Date().toISOString(), event: 'server.listening',
      sessionId: null, status: 200, ms: 0, host: config.host, port: (server.address() as AddressInfo).port,
      telemetryEnabled: Boolean(resolvedTelemetry!.enabled),
      mode: config.mode,
      deliveryTarget: config.orchestratorTerminal,
      announcerTarget: config.blockedTerminal || 'orch',
    });
    server.tlsServer?.listen(config.tailnetTls!.port!, config.tailnetTls!.bindHost!, () => {
      log({ ts: new Date().toISOString(), event: 'server.tailnet_listening', sessionId: null, status: 200, ms: 0,
        host: config.tailnetTls!.bindHost!, port: (server.tlsServer!.address() as AddressInfo).port });
    });
  });
  return server;
}

if (process.argv[1] && [import.meta.url, new URL('./server.mjs', import.meta.url).href].includes(pathToFileURL(path.resolve(process.argv[1])).href)) {
  try { main({ exit: process.exit }); } catch (error) {
    process.stderr.write(`${(error as { message?: unknown }).message}\n`);
    process.exitCode = 1;
  }
}
