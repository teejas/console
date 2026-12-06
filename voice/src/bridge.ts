import { randomUUID } from 'node:crypto';
import { blockedNotice } from './blocked-alerts.ts';
import { FloorGate } from './floor-gate.ts';
import { TranscriptBuffer } from './transcript-buffer.ts';
import { answerTokens, normalizedWords } from './answer-tokens.ts';
import { canvasContextMetadata, isCanvasCommandPrefix, parseCanvasCommand } from './canvas-context.ts';
import { CanvasError, type CanvasStore } from './canvas.mjs';
import { QuestionSession } from './question-session.ts';
import { DEFAULT_SETTINGS, type VoiceSettingsValues } from './settings-schema.ts';
import type { QuestionAudioSample, QuestionTimerHandle, QuestionSessionOptions } from './question-session.ts';
import type { CanvasCommand, CanvasContextMetadata } from './canvas-context.ts';
import type { TransportProgress, TransportResult } from './orchestrator-transport.ts';
import type { TelemetryLogContext, TelemetrySpan, TelemetrySpanOptions } from './telemetry.ts';

type Role = 'user' | 'assistant';
type Timer = QuestionTimerHandle | (() => void);
type ReplyKind = 'answer' | 'receipt' | 'update' | 'notice';
type Priority = 'urgent' | 'normal';
type Settings = Readonly<VoiceSettingsValues>;
type WellFormedString = string & { toWellFormed(): string };

export interface BridgeSidebandEvent {
  type: string;
  event_id?: string;
  delta?: string;
  start_ms?: number;
  end_ms?: number;
  offset_ms?: number;
  source?: string;
  delegation?: { target?: string; id?: string; type?: string } | null;
}
type TranscriptDelta = BridgeSidebandEvent & { delta: string; start_ms: number; end_ms: number };
export interface BridgeAppendEvent { type: string; delegation_id: string | null; content: string; event_id?: string }
export type BridgeTransportRequest = {
  requestId: string;
  text: string;
  supersedesId?: string | null;
  signal: AbortSignal;
  deadlineMs: number;
  settings: Settings;
  onProgress: (event: TransportProgress) => void;
};
export interface BridgePendingRequest { id: string; sentAtMs: number; traceparent?: string; correlation_id?: string }
export interface BridgeStoredRequest {
  id: string;
  sessionId: string;
  transcript: string;
  supersedesId?: string | null;
  followUpTo?: string;
  settings: Settings;
  canvasContext: CanvasContextMetadata | null;
  traceparent?: string;
  correlation_id?: string;
}
export interface BridgeHookReply { id: string; message?: unknown; hookEvent?: string; failed?: boolean; replyKind?: ReplyKind; error?: unknown }
export interface BridgeAnswerRequest { id: string; message: unknown; spokenText: string; failed: boolean; priority: Priority; queuedAtMs: number }
export interface BridgeConfig extends Partial<VoiceSettingsValues> {
  transcriptGraceMs?: number;
  transcriptMaxGraceMs?: number;
  stillWorkingMs?: number;
  maxCommentaryChars?: number;
  outboxCap?: number;
  replyStaleMs?: number;
  speakConfirmTimeoutMs?: number;
  maxSpeakRetries?: number;
  try2GraceMs?: number;
  localCommandQuietMs?: number;
  localCommandPttSettleMs?: number;
  localCommandPttMinQuietMs?: number;
  localCommandMaxDeferMs?: number;
  localCommandDedupWindowMs?: number;
  sessionStartMs?: number;
  maxSessionMs?: number;
  transcriptFutureMarginMs?: number;
  inputMode?: string;
}
type ResolvedBridgeConfig = Required<Omit<BridgeConfig, 'sessionStartMs' | 'maxSessionMs' | 'transcriptFutureMarginMs' | 'inputMode'>> & BridgeConfig;
export interface BridgeTelemetry {
  log: (name: string, attrs?: Record<string, unknown> | null, context?: TelemetryLogContext) => unknown;
  counter: (name: string, value?: number, attrs?: Record<string, unknown>) => unknown;
  startSpan: (name: string, options?: TelemetrySpanOptions) => TelemetrySpan | null;
}
export interface VoiceBridgeOptions {
  sessionId: string;
  sendSideband: (event: BridgeAppendEvent) => unknown;
  sendToOrchestrator: (request: BridgeTransportRequest) => unknown;
  writePendingRequest?: (request: BridgePendingRequest) => void;
  clearPendingRequest?: () => void;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => Timer;
  clearTimer?(timer: Timer | null | undefined): void;
  config?: BridgeConfig;
  getSettings?: () => Settings;
  log?: (entry: Record<string, unknown>) => void;
  notifyBlocked?: (kind: string) => void;
  createRequest?: (request: BridgeStoredRequest) => void;
  retireRequest?: (id: string, reason: any) => void;
  answerRequest?: (request: BridgeAnswerRequest) => void;
  markAnswerSpoken?: (id: string) => void;
  markReplyState?: (id: string, state: string, fields?: Record<string, unknown>) => void;
  isOrchestratorBlocked?: () => boolean;
  telemetry?: BridgeTelemetry;
  canvasStore?: CanvasStore;
  requestAttributes?: (id: string) => Record<string, unknown>;
}
interface AnswerContext { spoken: boolean; atMs?: number }
interface PendingDelegation {
  settings: Settings;
  delegationId: string;
  offsetMs: number;
  createdAt?: number;
  supersedesId?: string | null;
  protectedId?: string;
  followUpTo?: string;
  answerContext?: AnswerContext;
  afterMs: number;
  deferredForLocalCanvas?: boolean;
  deferredDelegationIds?: string[];
  timer?: Timer;
}
interface RequestJob {
  settings: Settings;
  requestId: string;
  delegationId: string;
  promptText: string;
  supersedesId?: string | null;
  followUpTo?: string;
  answerContext?: AnswerContext;
  offsetMs?: number;
  afterMs?: number;
  transcriptEndMs: number | null;
  originTurnSeq?: number;
  transcriptTiming?: { segmentCount: number; firstSegmentStartMs: number | null; lastSegmentEndMs: number | null };
  withdrawal?: boolean;
  waitingOnOwnRequest?: boolean;
}
interface ActiveRequest extends RequestJob {
  originTurnSeq: number;
  answerContext: AnswerContext;
  sessionId: string;
  startedAtMs: number;
  span?: TelemetrySpan | null;
  spanEnded?: boolean;
  context: { traceparent?: string; correlation_id?: string };
  answerTimeoutMs: number;
  queueTimeoutMs: number;
  sentAtMs: number;
  sent: boolean;
  sending: boolean;
  stillWorkingSent: boolean;
  controller: AbortController;
  stillTimer?: Timer;
  timeoutTimer?: Timer;
  busyReason?: string;
  workingReceiptSent?: boolean;
  blockedKind?: string;
  deferredReply?: BridgeHookReply;
}
export interface BridgeReplyOptions {
  id?: string;
  requestId?: string;
  delegationId?: string | null;
  spokenText?: string;
  priority?: Priority;
  originTurnSeq?: number;
  queuedAtMs?: number;
  late?: boolean;
  traceparent?: string;
  replyKind?: ReplyKind;
}
export interface BridgeNoticeOptions {
  key?: string;
  requestId?: string | null;
  delegationId?: string | null;
  content?: string;
  priority?: Priority;
  eventId?: string;
  staleMs?: number;
  onEmit?: () => void;
  progress?: boolean;
  genericWorking?: boolean;
}
interface OutboxEntry {
  seq: number;
  priority: Priority;
  staleAtMs: number;
  requestId?: string | null;
  delegationId: string | null;
  retryNotBeforeMs?: number | null;
  floorBlockedReason?: string | null;
  genericWorking?: boolean;
}
interface SpokenOutput { spokenText: string; output: string; lastStartMs: number | null; emittedAtMs: number; minOutputEndMs: number }
interface ReplyEntry extends OutboxEntry, Partial<SpokenOutput> {
  key?: never;
  kind: 'reply';
  id: string;
  requestId: string;
  replyKind: ReplyKind;
  spokenText: string;
  outputBytes: number;
  originTurnSeq: number;
  queuedAtMs: number;
  late: boolean;
  attempts: number;
  traceparent?: string;
  deliverySpan: TelemetrySpan | null;
  deliverySpanEnded: boolean;
  confirmTimer?: Timer | null;
  anchorMissCounted?: boolean;
}
interface NoticeEntry extends OutboxEntry {
  id?: never;
  kind: 'notice';
  key: string | null;
  requestId: string | null;
  content: string;
  eventId?: string;
  onEmit?: () => void;
  progress: boolean;
  genericWorking: boolean;
}
type OutboxItem = ReplyEntry | NoticeEntry;
interface ProgressUtterance extends SpokenOutput { kind: 'progress'; requestId: string | null }
interface TurnBuffer { text: string; lastStartMs: number | null; requestId: string | null; traceparent: string | null; timer: Timer | null }
interface LocalTurn { firstSeq: number; firstDeltaWallMs: number; lastDeltaWallMs: number; turnEndWallMs: number; canvasId: string | null; canvasRevision: number | null }
interface HandledCanvasCommand { startMs: number; endMs: number; handledAtMs: number; resultMessage: string; kind: CanvasCommand['kind']; page: number; canvasId: string; ok: boolean }
type UserTurn = NonNullable<ReturnType<TranscriptBuffer['unhandledUserTurn']>>;
type ActiveManifestCanvas = NonNullable<ReturnType<CanvasStore['getManifest']>> & { page: number };
type AssembledSpeech = ReturnType<TranscriptBuffer['assembleForDelegation']> & { newUserTexts: string[]; promptTurns: { role: Role; text: string }[] };
type SpeechContext = Pick<PendingDelegation, 'offsetMs' | 'afterMs' | 'settings'>;
type DeliveryResult = (Partial<TransportResult> & { then?: (resolve: (value: TransportResult) => void, reject: () => void) => unknown }) | null | undefined;

const withdrawal = /^(?:(?:actually|okay|ok|oh)[,\s]+)*(?:never\s*mind(?:\s+that)?|cancel\s+that|forget\s+it|scratch\s+that)\b(.*)$/is;
const clippedSuffix = ' Check chat for the full details.';
const topicAnchorPrefix = 'Back on that: ';
const PROGRESS_RECENT_MS = 12_000;
const PROGRESS_CONFIRM_MS = 30_000;
const TRANSCRIPT_FLUSH_BYTES = 7680;
const TRANSCRIPT_SILENCE_MS = 2000;
const UNPROMPTED_DISPATCH_WINDOW_MS = 5000;
const NOTICE_SPEAKING_WINDOW_MS = 10_000;
const SCRIPTED_REASSURANCE_PATTERNS = [
  /\bstill working on your last request\b/,
  /\bstill trying to confirm your request\b/,
  /\bsending your request\b/,
  /\bgot it i ll answer when i finish what i m doing\b/,
  /\bi didn t catch that clearly\b/,
  /\bheads up\b/,
  /\bit s clear now\b/,
  /\bi m still waiting on a prompt\b/,
  /\bi couldn t finish that answer\b/,
  /\bi can t start that yet\b/,
  /\bi couldn t confirm delivery\b/,
  /\bi lost track of that\b/,
  /^(?:on it|one moment|hold on|just a moment|checking on that|let me check|working on it|sent|checking)\b/,
];

function emptyTurnBuffer(): TurnBuffer {
  return { text: '', lastStartMs: null, requestId: null, traceparent: null, timer: null };
}

function isScriptedReassurance(text: unknown) {
  const norm = normalizedWords(String(text ?? ''));
  return !norm || SCRIPTED_REASSURANCE_PATTERNS.some(pattern => pattern.test(norm));
}

function isAlertNoticeKey(key: string | null | undefined) {
  return key === 'blocked_status' || key === 'blocked_reminder'
    || (typeof key === 'string' && key.startsWith('worker:'));
}

function plainWithdrawal(text: string) {
  let remaining = text;
  while (remaining) {
    const match = remaining.match(withdrawal);
    if (!match) return false;
    const tail = match[1].trim();
    if (/^[.!?…\s-]*$/.test(tail)) return true;
    const repeated = /^[,.]\s*(.*)$/s.exec(tail);
    if (!repeated) return false;
    remaining = repeated[1].trim();
  }
  return true;
}

function replyWeight(text: string) {
  let weight = 0;
  for (const char of text) weight += char.codePointAt(0)! <= 0x7f ? 0.5 : Buffer.byteLength(char);
  return weight;
}

function safeTranscript(turns: { role: Role; text: string }[], maxChars = DEFAULT_SETTINGS.transcriptCapChars) {
  let prompt = '', hasUser = false;
  for (let i = turns.length - 1; i >= 0; i--) {
    const prefix = `${turns[i].role === 'user' ? 'User' : 'Assistant'}: `;
    const text = (turns[i].text as WellFormedString).toWellFormed().replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').replace(/\s+/g, ' ')
      .replace(/\[(?=voice)/gi, '(').trim();
    const turn = prefix + text;
    if (turn.length + (prompt ? prompt.length + 1 : 0) > maxChars) {
      if (!prompt) {
        const truncatedPrefix = prefix + '(truncated) ';
        const tail = text.slice(-(maxChars - truncatedPrefix.length)).replace(/^[\uDC00-\uDFFF]/u, '');
        prompt = truncatedPrefix + tail; hasUser = turns[i].role === 'user';
      }
      break;
    }
    prompt = turn + (prompt ? ` ${prompt}` : '');
    hasUser ||= turns[i].role === 'user';
  }
  const latestUser = turns.findLastIndex(turn => turn.role === 'user');
  if (!hasUser && latestUser >= 0) return safeTranscript(turns.slice(0, latestUser + 1), maxChars);
  return prompt;
}

export function spokenReply(message: unknown, maxChars = 1400) {
  message = typeof message === 'string' ? message.split(/\r?\n\s*\r?\n|(?:^|\r?\n)\s*---(?:\s|$)/)[0] : message;
  const text = ((typeof message === 'string' ? message : '') as WellFormedString).toWellFormed()
    .replace(/```[^\n]*\n?([\s\S]*?)```/g, '$1')
    .replace(/!?\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/(^|\n)\s*(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)/g, ' ')
    .replace(/[*`~]/g, '').replace(/__([^_]+)__/g, '$1')
    .replace(/\s+/g, ' ').trim() || 'Check chat for the details.';
  if (text.length <= maxChars && replyWeight(text) <= 480) return text;
  const suffix = clippedSuffix.slice(0, maxChars);
  let prefix = '', weight = 0;
  for (const char of text) {
    const size = replyWeight(char);
    if (prefix.length + char.length > maxChars - suffix.length || weight + size > 480 - replyWeight(suffix)) break;
    prefix += char; weight += size;
  }
  const space = prefix.lastIndexOf(' ');
  if (space > prefix.length / 2) prefix = prefix.slice(0, space);
  return prefix.trimEnd() + suffix;
}

function formatOutboxReply(spokenText: string, anchored: boolean, maxChars: number) {
  if (!anchored || spokenText.startsWith(topicAnchorPrefix)) return spokenText;
  return spokenReply(`${topicAnchorPrefix}${spokenText}`, maxChars);
}

function confirmation(text: string) {
  return /(?:^|\s)(?:yes|yep|okay|ok|go ahead)(?:\s|$)/.test(normalizedWords(text));
}

function filler(text: string) {
  const words = normalizedWords(text);
  return !words || /^(?:(?:hello|hi|hey|go ahead|okay|ok|yes|yep|alright|all right|thanks|thank you|you there|are you there|still there)\s*)+$/.test(words);
}

function hasOpeningAnchor(opening: string[], outputWordList: string[]) {
  const needed = Math.min(2, opening.length);
  if (needed === 1) return outputWordList.includes(opening[0]);
  for (let i = 0; i < opening.length - 1; i++) {
    for (let p = 0; p < outputWordList.length; p++) {
      if (outputWordList[p] !== opening[i]) continue;
      const limit = Math.min(outputWordList.length, p + 10);
      for (let q = p + 1; q < limit; q++) {
        for (let j = i + 1; j < opening.length; j++) {
          if (outputWordList[q] === opening[j]) return true;
        }
      }
    }
  }
  return false;
}

export function matchSpokenAnswer(answerText: string, outputText: string, { onAnchorMiss }: { onAnchorMiss?: () => void } = {}) {
  const tokens = answerTokens(answerText);
  if (!tokens.length) return null;
  const outputWordList = normalizedWords(outputText).split(' ').filter(Boolean);
  if (!outputWordList.length) return null;
  const outputWords = new Set(outputWordList);
  const matched = tokens.filter(token => outputWords.has(token));
  const required = tokens.length <= 2 ? tokens.length : Math.min(5, Math.ceil(tokens.length * 0.5));
  if (matched.length < required) return null;
  if (!hasOpeningAnchor(tokens.slice(0, 4), outputWordList)) {
    onAnchorMiss?.();
    return null;
  }
  return matched;
}

export class VoiceBridge {
  declare sessionId: string;
  declare config: ResolvedBridgeConfig;
  declare lastAnswerContext: AnswerContext | null;
  declare now: () => number;
  declare setTimer: NonNullable<VoiceBridgeOptions['setTimer']>;
  declare clearTimer: NonNullable<VoiceBridgeOptions['clearTimer']>;
  declare log: NonNullable<VoiceBridgeOptions['log']>;
  declare writePendingRequest: NonNullable<VoiceBridgeOptions['writePendingRequest']>;
  declare clearPendingRequest: NonNullable<VoiceBridgeOptions['clearPendingRequest']>;
  declare requestAttributes: NonNullable<VoiceBridgeOptions['requestAttributes']>;
  declare floor: FloorGate;
  declare questions: QuestionSession;
  declare inputMode: 'ptt' | 'hands_free';
  declare seenIds: Set<string>;
  declare supersededIds: Set<string>;
  declare deliveredIds: Set<string>;
  declare retiredReasons: Map<string, string>;
  declare followUps: RequestJob[];
  declare followUpTimer: Timer | null;
  declare replyOutbox: OutboxItem[];
  declare progressUtterances: ProgressUtterance[];
  declare lastProgressSpokenAtMs: number;
  declare escalationWatches: Map<string, Timer>;
  declare drainingReply: ReplyEntry | null;
  declare drainTimer: Timer | null;
  declare turnBuffers: Record<Role, TurnBuffer>;
  declare lastDispatchAtMs: number;
  declare lastDispatchRequestId: string | null;
  declare lastDispatchedTranscriptEndMs: number;
  declare sawUserSpeechSinceDispatch: boolean;
  declare noticeEmittedAtMs: number;
  declare replySeq: number;
  declare userTurnSeq: number;
  declare lastDispatchedTurnSeq: number;
  declare requestTurnSeq: Map<string, number>;
  declare requestTraceparent: Map<string, string>;
  declare seq: number;
  declare pending: PendingDelegation | null;
  declare inFlight: ActiveRequest | null;
  declare closed: boolean;
  declare consumedThroughMs: number;
  declare maxOutputEndMs: number;
  declare emptyDelegations: number;
  declare sawNonZeroInputAudio: boolean;
  declare transcriptRejectReasons: Set<string | undefined>;
  declare canvasContext: CanvasContextMetadata | null;
  declare echoCaption: { seq: number; text: string; expiresAtMs: number } | null;
  declare echoCaptionSeq: number;
  declare reportedEchoSeqs: Set<number>;
  declare localCommandTimer: Timer | null;
  declare localFinalSeq: number;
  declare localTurn: LocalTurn | null;
  declare handledCanvasCommands: HandledCanvasCommand[];
  declare lastUserAudioWallMs: number;
  declare lastFinalizedWallMs: number;
  declare transcript: TranscriptBuffer;
  declare transcriptWindowMs: number;
  declare sendSideband: VoiceBridgeOptions['sendSideband'];
  declare sendToOrchestrator: VoiceBridgeOptions['sendToOrchestrator'];
  declare notifyBlocked: VoiceBridgeOptions['notifyBlocked'];
  declare createRequest: VoiceBridgeOptions['createRequest'];
  declare retireRequest: VoiceBridgeOptions['retireRequest'];
  declare answerRequest: VoiceBridgeOptions['answerRequest'];
  declare markAnswerSpoken: VoiceBridgeOptions['markAnswerSpoken'];
  declare markReplyState: VoiceBridgeOptions['markReplyState'];
  declare isOrchestratorBlocked: VoiceBridgeOptions['isOrchestratorBlocked'];
  declare getSettings: VoiceBridgeOptions['getSettings'];
  declare telemetry: VoiceBridgeOptions['telemetry'];
  declare canvasStore: VoiceBridgeOptions['canvasStore'];

  constructor({ sessionId, sendSideband, sendToOrchestrator, writePendingRequest = () => {},
    clearPendingRequest = () => {}, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout as NonNullable<VoiceBridgeOptions['clearTimer']>,
    config = {}, getSettings, log = () => {}, notifyBlocked, createRequest, retireRequest, answerRequest,
    markAnswerSpoken, markReplyState, isOrchestratorBlocked, telemetry, canvasStore, requestAttributes = (_id) => ({}) }: VoiceBridgeOptions) {
    this.sessionId = sessionId;
    this.sendSideband = sendSideband;
    this.sendToOrchestrator = sendToOrchestrator;
    this.writePendingRequest = writePendingRequest;
    this.clearPendingRequest = clearPendingRequest;
    this.now = now;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.log = log;
    this.notifyBlocked = notifyBlocked;
    this.createRequest = createRequest;
    this.retireRequest = retireRequest;
    this.answerRequest = answerRequest;
    this.markAnswerSpoken = markAnswerSpoken;
    this.markReplyState = markReplyState;
    this.isOrchestratorBlocked = isOrchestratorBlocked;
    this.getSettings = getSettings;
    this.telemetry = telemetry;
    this.requestAttributes = requestAttributes;
    this.canvasStore = canvasStore;
    this.lastAnswerContext = null;
    this.config = {
      transcriptGraceMs: 350, transcriptMaxGraceMs: 700, stillWorkingMs: 6000,
      ...DEFAULT_SETTINGS,
      maxCommentaryChars: 1400, outboxCap: 5, replyStaleMs: 300_000,
      speakConfirmTimeoutMs: 5000, maxSpeakRetries: 2,
      try2GraceMs: 2500,
      localCommandQuietMs: 1500, localCommandPttSettleMs: 300, localCommandPttMinQuietMs: 800,
      localCommandMaxDeferMs: 5000, localCommandDedupWindowMs: 5000,
      ...config,
    };
    const initialSettings = this.snapshotSettings();
    this.transcript = new TranscriptBuffer({
      now, sessionStartMs: this.config.sessionStartMs ?? now(),
      maxWindowMs: initialSettings.transcriptWindowMs,
      maxTimestampMs: 2 * (this.config.maxSessionMs ?? 1_800_000),
      futureMarginMs: this.config.transcriptFutureMarginMs,
    });
    this.transcriptWindowMs = this.transcript.maxWindowMs;
    this.floor = new FloorGate({
      now,
      hasPendingDelegation: () => Boolean(this.pending),
      userHoldOffMs: initialSettings.userHoldOffMs,
      pttUserHoldOffMs: initialSettings.pttUserHoldOffMs,
      assistantHoldOffMs: initialSettings.assistantHoldOffMs,
      userRmsThreshold: initialSettings.userRmsThreshold,
      assistantRmsThreshold: initialSettings.assistantRmsThreshold,
    });
    this.inputMode = config.inputMode === 'ptt' ? 'ptt' : 'hands_free';
    this.questions = new QuestionSession({ now, setTimer, clearTimer, floor: this.floor,
      sessionStartMs: this.config.sessionStartMs ?? now(),
      enqueueNotice: (notice: Parameters<QuestionSessionOptions['enqueueNotice']>[0]) => this.enqueueNotice(notice), dropNotice: (key: string) => this.dropNotice(key),
      log: (entry: Record<string, unknown>) => this.record(entry.event as string, (entry.requestId as string | null | undefined) ?? null, entry) } as unknown as QuestionSessionOptions);
    this.seenIds = new Set(); this.supersededIds = new Set(); this.deliveredIds = new Set();
    this.retiredReasons = new Map(); this.followUps = []; this.followUpTimer = null;
    this.replyOutbox = [];
    this.progressUtterances = []; this.lastProgressSpokenAtMs = -Infinity;
    this.escalationWatches = new Map();
    this.drainingReply = null;
    this.drainTimer = null;
    this.turnBuffers = { user: emptyTurnBuffer(), assistant: emptyTurnBuffer() };
    this.lastDispatchAtMs = -Infinity;
    this.lastDispatchRequestId = null;
    this.lastDispatchedTranscriptEndMs = -Infinity;
    this.sawUserSpeechSinceDispatch = false;
    this.noticeEmittedAtMs = -Infinity;
    this.replySeq = 0;
    this.userTurnSeq = 0;
    this.lastDispatchedTurnSeq = 0;
    this.requestTurnSeq = new Map();
    this.requestTraceparent = new Map();
    this.seq = 0; this.pending = null; this.inFlight = null; this.closed = false;
    this.consumedThroughMs = -Infinity; this.maxOutputEndMs = -Infinity;
    this.emptyDelegations = 0; this.sawNonZeroInputAudio = false; this.transcriptRejectReasons = new Set();
    this.canvasContext = null;
    this.echoCaption = null;
    this.echoCaptionSeq = 0; this.reportedEchoSeqs = new Set();
    this.localCommandTimer = null; this.localFinalSeq = -1; this.localTurn = null;
    this.handledCanvasCommands = []; this.lastUserAudioWallMs = -Infinity;
    this.lastFinalizedWallMs = -Infinity;
  }

  get canvasTainted() { return this.transcript.canvasTainted; }

  onCanvasState(state: { activeCanvasId?: string | null; page?: number | null; autoNarrate?: boolean; title?: string } | null, manifest: { pages?: ReadonlyArray<{ title: string }> } | null = null) {
    this.canvasContext = canvasContextMetadata({ id: state?.activeCanvasId, page: state?.page,
      total: manifest?.pages?.length, tainted: this.canvasTainted });
  }

  appendCanvas(type: string, content: string, eventId?: string) {
    if (this.closed) return;
    if (!['session.thinking.append', 'session.commentary.append'].includes(type)) throw new TypeError('Invalid canvas append');
    this.transcript.markCanvasTainted();
    this.emit(type, null, content, eventId);
  }

  canvasMetadata() {
    return canvasContextMetadata({ ...this.canvasContext, tainted: this.canvasTainted });
  }

  onSettingsReload(settings: Settings) {
    if (!settings.voiceAnswersEnabled) this.questions.cancel('disabled');
    this.transcriptWindowMs = settings.transcriptWindowMs;
    this.updateTranscriptRetention();
    this.floor.updateConfig(settings);
    this.scheduleDrain();
  }

  updateTranscriptRetention() {
    const busy = this.pending || this.inFlight || this.followUps.length || this.followUpTimer !== null;
    const windowMs = busy ? Math.max(this.transcript.maxWindowMs, this.transcriptWindowMs) : this.transcriptWindowMs;
    if (windowMs !== this.transcript.maxWindowMs) this.transcript.maxWindowMs = windowMs;
  }

  snapshotSettings(): Settings {
    const values = this.getSettings?.() ?? this.config;
    return Object.freeze(Object.fromEntries(Object.keys(DEFAULT_SETTINGS).map(key => [key, values[key as keyof VoiceSettingsValues]]))) as Settings;
  }

  record(event: string, requestId?: string | null, details: Record<string, unknown> = {}) {
    const span = this.inFlight && this.inFlight.requestId === requestId ? this.inFlight.span
      : this.drainingReply && this.drainingReply.id === requestId ? this.drainingReply.deliverySpan
      : this.replyOutbox.find((item): item is ReplyEntry => item.kind === 'reply' && item.id === requestId)?.deliverySpan ?? null;
    try { this.log({ event, sessionId: this.sessionId, requestId: requestId ?? null,
      ...(span ? { trace_id: span.traceId, span_id: span.spanId, correlation_id: requestId } : {}), ...details }); } catch {}
    if (this.telemetry && !['reply_draining', 'reply_requeued', 'reply_dropped'].includes(event)) {
      const errorClass = typeof details.reason === 'string' ? details.reason
        : (event === 'blocked' && typeof details.kind === 'string' ? details.kind : undefined);
      const durationMs = Number.isFinite(details.duration_ms) ? details.duration_ms
        : (Number.isFinite(details.ms) ? Math.max(0, details.ms as number) : undefined);
      const queueDepth = Number.isFinite(details.queueDepth) ? details.queueDepth
        : (Number.isFinite(details['queue.depth']) ? details['queue.depth'] : undefined);
      const attrs = {
        'voice.session_id': this.sessionId,
        ...(requestId ? { ...this.requestAttributes(requestId), 'voice.request_id': requestId, correlation_id: requestId }
          : { correlation_id: this.sessionId }),
        input_mode: this.inputMode,
        outbox_depth: Number.isFinite(details.outbox_depth) ? details.outbox_depth : this.replyOutbox.length,
        ...(durationMs !== undefined ? { duration_ms: durationMs } : {}),
        ...(queueDepth !== undefined ? { 'queue.depth': queueDepth } : {}),
        ...(errorClass ? { error_class: errorClass } : {}),
      };
      const traceparent = span?.traceparent ?? (requestId ? this.requestTraceparent.get(requestId) : undefined);
      this.telemetry.log?.(event, attrs, traceparent ? { traceparent } : undefined);
      if (event === 'sideband_send_failed') this.telemetry.counter?.('sideband_send_failed', 1);
    }
  }

  emit(type: string, delegationId: string | null, content: string, eventId?: string) {
    if (this.closed) return;
    const event: BridgeAppendEvent = { type, delegation_id: delegationId, content };
    if (eventId) event.event_id = eventId;
    try {
      const result = this.sendSideband(event) as { catch?: (onRejected: () => void) => unknown } | null | undefined;
      if (result?.catch) result.catch(() => this.record('sideband_send_failed'));
    } catch { this.record('sideband_send_failed'); }
  }

  clearPending() {
    try { this.clearPendingRequest(); } catch { this.record('pending_clear_failed'); }
  }

  protected(active: ActiveRequest | null = this.inFlight): active is ActiveRequest & ({ sent: true } | { sending: true }) { return Boolean(active && (active.sent || active.sending)); }

  endRequestSpan(active: ActiveRequest | null, outcome: string) {
    if (!active?.span || active.spanEnded) return;
    active.spanEnded = true;
    const duration_ms = Math.max(0, this.now() - active.startedAtMs);
    active.span.end({ ...this.requestAttributes(active.requestId), 'event.name': outcome, duration_ms });
    this.record('request.finished', active.requestId, { outcome, duration_ms });
  }

  endDeliverySpan(item: OutboxItem | null | undefined, outcome: string, { countDrop = false } = {}) {
    if (!item || item.kind !== 'reply') return;
    const reqId = item.requestId ?? item.id;
    const baseAttrs = {
      ...this.requestAttributes(reqId),
      'voice.request_id': reqId,
      correlation_id: reqId,
      ...(item.replyKind ? { 'voice.reply_kind': item.replyKind } : {}),
      ...(item.attempts > 0 ? { 'reply.attempt': Math.min(10, item.attempts) } : {}),
      ...(Number.isFinite(item.outputBytes) ? { output_bytes: item.outputBytes } : {}),
    };
    if (item.deliverySpan && !item.deliverySpanEnded) {
      item.deliverySpanEnded = true;
      const duration_ms = Math.max(0, this.now() - item.queuedAtMs);
      item.deliverySpan.end({ ...baseAttrs, 'event.name': outcome, duration_ms });
    }
    if (countDrop) {
      this.telemetry?.counter('reply_outbox_dropped', 1, item.replyKind ? { 'voice.reply_kind': item.replyKind } : {});
    }
  }

  deliveryTraceDetails(item: ReplyEntry | null | undefined) {
    const reqId = item?.requestId ?? item?.id;
    return item?.deliverySpan
      ? { trace_id: item.deliverySpan.traceId, span_id: item.deliverySpan.spanId, correlation_id: reqId }
      : {};
  }

  replyWaitDetails(item: ReplyEntry, { lastBlock = false } = {}) {
    return {
      floor_blocked_reason: lastBlock ? item.floorBlockedReason ?? this.floor.blockReason() : this.floor.blockReason(),
      input_mode: this.inputMode,
      outbox_depth: this.replyOutbox.length,
      ms_since_draining: Number.isFinite(item.emittedAtMs) ? Math.max(0, this.now() - item.emittedAtMs!) : 0,
    };
  }

  recordReplyEvent(event: string, item: ReplyEntry, details: Record<string, unknown> = {}) {
    const reqId = item.requestId ?? item.id;
    const attribution = this.replyWaitDetails(item, { lastBlock: event === 'reply_draining' });
    this.telemetry?.log(event.replace('reply_', 'reply.'), {
      ...this.requestAttributes(reqId), 'voice.request_id': reqId, correlation_id: reqId,
      ...(item.replyKind ? { 'voice.reply_kind': item.replyKind } : {}),
      ...(item.attempts > 0 ? { 'reply.attempt': Math.min(10, item.attempts) } : {}),
      ...(Number.isFinite(item.outputBytes) ? { output_bytes: item.outputBytes } : {}),
      ...attribution, ...(Number.isFinite(details.waitMs) ? { duration_ms: details.waitMs } : {}),
    }, { traceparent: item.deliverySpan?.traceparent ?? item.traceparent });
    this.record(event, item.id, { ...this.deliveryTraceDetails(item), ...details, ...attribution });
  }

  markNoticeSpeaking() {
    this.noticeEmittedAtMs = this.now();
  }

  isNoticeSpeaking() {
    return this.now() - this.noticeEmittedAtMs <= NOTICE_SPEAKING_WINDOW_MS;
  }

  appendTurnTranscript(role: Role, event: TranscriptDelta) {
    if (!this.telemetry) return;
    const buf = this.turnBuffers[role];
    const reqId = role === 'assistant'
      ? (this.drainingReply?.requestId ?? this.inFlight?.requestId ?? null)
      : (this.inFlight?.requestId ?? null);
    const traceparent = role === 'assistant'
      ? (this.drainingReply?.deliverySpan?.traceparent ?? this.drainingReply?.traceparent ?? this.inFlight?.span?.traceparent ?? (reqId ? this.requestTraceparent.get(reqId) : null))
      : (this.inFlight?.span?.traceparent ?? (reqId ? this.requestTraceparent.get(reqId) : null));
    if (buf.text && buf.lastStartMs !== null && buf.lastStartMs !== event.start_ms
        && !/\s$/.test(buf.text) && !/^\s/.test(event.delta)) {
      buf.text += ' ';
    }
    buf.text += event.delta;
    buf.lastStartMs = event.start_ms;
    if (!buf.requestId && reqId) buf.requestId = reqId;
    if (!buf.traceparent && traceparent) buf.traceparent = traceparent;
    if (Buffer.byteLength(buf.text, 'utf8') >= TRANSCRIPT_FLUSH_BYTES) {
      this.flushTurnBuffer(role);
      return;
    }
    this.clearTimer(buf.timer);
    buf.timer = this.setTimer(() => {
      buf.timer = null;
      this.flushTurnBuffer(role);
    }, TRANSCRIPT_SILENCE_MS);
    (buf.timer as NodeJS.Timeout | null)?.unref?.();
  }

  flushTurnBuffer(role: Role, { requestId = null, traceparent = null, checkUnprompted = true }: { requestId?: string | null; traceparent?: string | null; checkUnprompted?: boolean } = {}) {
    const buf = this.turnBuffers[role];
    this.clearTimer(buf.timer);
    const text = buf.text;
    const bufReqId = buf.requestId;
    const bufTraceparent = buf.traceparent;
    this.turnBuffers[role] = emptyTurnBuffer();
    if (!text.trim()) return;
    const reqId = requestId ?? bufReqId
      ?? (role === 'assistant'
        ? (this.drainingReply?.requestId ?? this.inFlight?.requestId ?? this.lastDispatchRequestId)
        : this.inFlight?.requestId)
      ?? null;
    const tp = traceparent ?? bufTraceparent
      ?? (role === 'assistant'
        ? (this.drainingReply?.deliverySpan?.traceparent ?? this.drainingReply?.traceparent ?? this.inFlight?.span?.traceparent)
        : this.inFlight?.span?.traceparent)
      ?? (reqId ? this.requestTraceparent.get(reqId) : null);
    const bytes = Buffer.byteLength(text, 'utf8');
    this.telemetry?.log('voice.transcript', {
      'voice.session_id': this.sessionId,
      'voice.turn.role': role,
      ...(reqId ? { ...this.requestAttributes(reqId), 'voice.request_id': reqId, correlation_id: reqId }
        : { correlation_id: this.sessionId }),
      [role === 'user' ? 'input_bytes' : 'output_bytes']: bytes,
    }, { body: text, ...(tp ? { traceparent: tp } : {}) });
    if (role === 'assistant') {
      const noticeSpeaking = this.isNoticeSpeaking();
      const noNewUserSpeech = !this.sawUserSpeechSinceDispatch;
      const delegatedRecently = Boolean(this.pending)
        || ((Boolean(this.inFlight) || this.now() - this.lastDispatchAtMs <= UNPROMPTED_DISPATCH_WINDOW_MS) && noNewUserSpeech);
      const words = normalizedWords(text).split(' ').filter(Boolean).length;
      if (checkUnprompted && !this.drainingReply && !noticeSpeaking
          && delegatedRecently && words > 6 && !isScriptedReassurance(text)) {
        this.telemetry?.log?.('voice.speaker_unprompted', {
          'voice.session_id': this.sessionId,
          ...(reqId ? { ...this.requestAttributes(reqId), 'voice.request_id': reqId, correlation_id: reqId }
            : { correlation_id: this.sessionId }),
          output_bytes: bytes,
          error_class: 'self_answer_while_delegated',
        }, tp ? { traceparent: tp } : undefined);
        this.telemetry?.counter?.('voice_speaker_unprompted', 1, { error_class: 'self_answer_while_delegated' });
      }
      if (noticeSpeaking) this.noticeEmittedAtMs = -Infinity;
    }
  }

  retire(reason: string | false = 'superseded', outcome?: string) {
    const active = this.inFlight;
    if (!active) return null;
    this.endRequestSpan(active, outcome ?? (reason === 'timeout' ? 'timed_out'
      : reason === 'closed' ? active.sent ? 'delivered' : 'failed'
        : reason === 'delivery_failed' || reason === 'session_changed' ? 'failed'
          : reason ? 'superseded' : 'answered'));
    this.inFlight = null;
    this.clearTimer(active.stillTimer); this.clearTimer(active.timeoutTimer);
    if (reason) { this.supersededIds.add(active.requestId); this.retiredReasons.set(active.requestId, reason); }
    if (reason === 'superseded') {
      this.telemetry?.log?.('superseded', {
        ...this.requestAttributes(active.requestId),
        'voice.session_id': this.sessionId,
        'voice.request_id': active.requestId,
        correlation_id: active.requestId,
        input_mode: this.inputMode,
        duration_ms: Math.max(0, this.now() - active.startedAtMs),
      }, active.span?.traceparent ? { traceparent: active.span.traceparent } : undefined);
    }
    this.retireRequest?.(active.requestId, reason);
    active.controller.abort(); this.clearPending();
    return active;
  }

  onAudioActivity(sample?: QuestionAudioSample) {
    if (this.closed) return;
    if (sample?.role === 'user' && !this.floor.inputMuted
        && (sample.active === true || (typeof sample.rms === 'number' && Number.isFinite(sample.rms) && sample.rms > 0))) {
      this.sawNonZeroInputAudio = true;
    }
    const result = this.floor.onAudioActivity(sample);
    this.questions.onAudio(sample!);
    if (result.active && result.role === 'user') {
      this.requeueDraining('user_speech');
      if (result.changed) {
        this.lastUserAudioWallMs = this.now();
        if (this.localTurn && !this.floor.inputMuted) this.scheduleLocalCommandTimer();
      }
    }
    if (result.changed) this.scheduleDrain();
  }

  onSidebandEvent(event: BridgeSidebandEvent, { source = null }: { source?: 'narration' | null } = {}) {
    if (this.closed || !event || typeof event.type !== 'string'
        || ['session.input_audio.append', 'session.output_audio.delta'].includes(event.type)) return;
    if (!['session.input_transcript.delta', 'session.output_transcript.delta'].includes(event.type)
        && typeof event.event_id === 'string' && event.event_id) {
      if (this.seenIds.has(event.event_id)) return;
      this.seenIds.add(event.event_id);
      if (this.seenIds.size > 2000) this.seenIds.delete(this.seenIds.values().next().value!);
    }
    if (event.type === 'session.input_audio.muted' || event.type === 'session.input_audio.unmuted') {
      this.floor.onMuteChange(event.type === 'session.input_audio.muted');
      if (this.localTurn) this.scheduleLocalCommandTimer();
      this.scheduleDrain();
      return;
    }
    if (event.type === 'session.closed') {
      this.flushTurnBuffer('user');
      this.flushTurnBuffer('assistant', { checkUnprompted: false });
      this.noticeEmittedAtMs = -Infinity;
      this.questions.cancel('closed');
      this.closed = true;
      this.clearTimer(this.localCommandTimer); this.localCommandTimer = null;
      this.localTurn = null; this.handledCanvasCommands = [];
      for (const timer of this.escalationWatches.values()) this.clearTimer(timer);
      this.escalationWatches.clear();
      if (this.pending) this.clearTimer(this.pending.timer);
      this.clearTimer(this.followUpTimer); this.followUps = [];
      this.clearTimer(this.drainTimer); this.drainTimer = null;
      if (this.drainingReply) {
        const draining = this.drainingReply;
        this.clearTimer(draining.confirmTimer);
        this.drainingReply = null;
        this.markReplyState?.(draining.id, 'queued');
        this.endDeliverySpan(draining, 'deferred_on_close', { countDrop: true });
        this.recordReplyEvent('reply_dropped', draining, { reason: 'deferred_on_close' });
      }
      for (const item of this.replyOutbox) {
        if (item.kind === 'reply') {
          this.endDeliverySpan(item, 'deferred_on_close', { countDrop: true });
          this.recordReplyEvent('reply_dropped', item, { reason: 'deferred_on_close' });
        }
      }
      this.replyOutbox = []; this.progressUtterances = [];
      this.pending = null;
      if (!this.retire('closed')) this.clearPending();
      return;
    }
    if (event.type === 'session.input_transcript.done') {
      this.flushTurnBuffer('user');
      return;
    }
    if (['session.output_transcript.done', 'session.output_audio.done', 'response.done', 'session.response.done'].includes(event.type)) {
      this.flushTurnBuffer('assistant');
      return;
    }
    if (['session.input_transcript.delta', 'session.output_transcript.delta'].includes(event.type)) {
      this.updateTranscriptRetention();
      const result = this.transcript.push(event, { source });
      if (result.accepted && event.delta!.trim()) {
        this.appendTurnTranscript(event.type === 'session.input_transcript.delta' ? 'user' : 'assistant', event as TranscriptDelta);
      }
      if (!result.accepted && !this.transcriptRejectReasons.has(result.reason)) {
        this.transcriptRejectReasons.add(result.reason);
        this.record('transcript_rejected', this.inFlight?.requestId, { reason: result.reason,
          end_ms: result.endMs, elapsedMs: result.elapsedMs, ceilingMs: result.ceilingMs });
      }
      if (result.accepted && event.type === 'session.input_transcript.delta') {
        if (this.questions.onTranscript(event)) {
          this.consumedThroughMs = Math.max(this.consumedThroughMs, event.end_ms!);
          this.clearLocalCommandState(true);
          this.floor.onTranscript({ role: 'user', text: event.delta });
          this.scheduleDrain();
          return;
        }
        this.emptyDelegations = 0;
        if (event.delta!.trim()) {
          const userHoldOff = this.floor.inputMuted ? this.floor.pttUserHoldOffMs : this.floor.userHoldOffMs;
          if (this.now() - this.floor.lastUserActivityMs >= userHoldOff) this.userTurnSeq++;
          const dispatchedEndMs = Number.isFinite(this.inFlight?.transcriptEndMs)
            ? this.inFlight!.transcriptEndMs : this.lastDispatchedTranscriptEndMs;
          if (Number.isFinite(event.start_ms) && Number.isFinite(dispatchedEndMs) && event.start_ms! > dispatchedEndMs!) {
            this.sawUserSpeechSinceDispatch = true;
          }
          this.floor.onTranscript({ role: 'user', text: event.delta });
          this.requeueDraining('user_speech');
          this.onLocalUserTranscriptDelta();
          this.scheduleDrain();
        }
      }
      if (result.accepted && event.type === 'session.output_transcript.delta') {
        this.questions.onTranscript(event);
        if (event.delta!.trim()) this.floor.onTranscript({ role: 'assistant', text: event.delta });
        this.observeOutputTranscript(event as TranscriptDelta);
        this.scheduleDrain();
      }
      if (result.accepted && event.type === 'session.input_transcript.delta' && this.pending
          && !this.pending.deferredForLocalCanvas && event.start_ms! <= this.pending.offsetMs + 500) {
        this.supersedeForSpeech(this.pending); this.debounce(this.pending);
      }
      return;
    }
    if (event.type !== 'session.delegation.created' || event.delegation?.target !== 'client'
        || typeof event.delegation.id !== 'string' || !event.delegation.id || !Number.isFinite(event.offset_ms)) return;
    if (this.questions.active || event.offset_ms! <= this.consumedThroughMs && this.questions.current) return;
    this.record('delegation_received', this.inFlight?.requestId, { offsetMs: event.offset_ms!,
      delegationId: /^[A-Za-z0-9_-]{1,128}$/.test(event.delegation.id) ? event.delegation.id : null });
    const supersedesId = this.pending?.supersedesId;
    const protectedId = this.protected() ? this.inFlight!.requestId : this.pending?.protectedId || this.followUps[0]?.followUpTo;
    const followUpTo = this.inFlight?.followUpTo || this.pending?.followUpTo;
    const answerContext = this.inFlight?.answerContext || this.pending?.answerContext || this.followUps[0]?.answerContext
      || (this.lastAnswerContext && this.now() - this.lastAnswerContext.atMs! <= 10_000 ? this.lastAnswerContext : undefined);
    const priorDelegationIds = this.pending?.deferredForLocalCanvas
      ? [...(this.pending.deferredDelegationIds ?? [this.pending.delegationId]), event.delegation.id]
      : [event.delegation.id];
    if (this.pending) this.clearTimer(this.pending.timer);
    const settings = this.snapshotSettings();
    this.pending = { settings, delegationId: event.delegation.id, offsetMs: event.offset_ms!,
      createdAt: this.now(), supersedesId, protectedId, followUpTo, answerContext, afterMs: this.consumedThroughMs,
      deferredForLocalCanvas: false, deferredDelegationIds: priorDelegationIds };
    this.clearTimer(this.drainTimer); this.drainTimer = null;
    this.supersedeForSpeech(this.pending); this.debounce(this.pending);
  }

  speech(pending: SpeechContext): AssembledSpeech {
    const speech = this.transcript.assembleForDelegation(pending.offsetMs,
      { afterMs: Math.max(pending.afterMs, this.consumedThroughMs), includeUserTurns: true,
        maxWindowMs: pending.settings?.transcriptWindowMs });
    if (speech.echoDroppedSeqs?.some(seq => !this.reportedEchoSeqs.has(seq))) {
      for (const seq of speech.echoDroppedSeqs) this.reportedEchoSeqs.add(seq);
      while (this.reportedEchoSeqs.size > 2000) this.reportedEchoSeqs.delete(this.reportedEchoSeqs.values().next().value!);
      this.echoCaption = { seq: ++this.echoCaptionSeq, text: 'Ignored as possible narration echo', expiresAtMs: this.now() + 6000 };
    }
    return speech as AssembledSpeech;
  }

  withdrawalFrom(speech: AssembledSpeech) {
    for (const text of [speech.newUserTexts.join(' ').trim(), (speech.newUserTexts.at(-1) ?? '').trim()]) {
      const match = text.match(withdrawal);
      if (!match) continue;
      const tail = match[1].trim();
      const remainder = plainWithdrawal(text) ? '' : /^[,.]\s*(.*)$/s.exec(tail)?.[1] ?? text;
      return { remainder, original: text };
    }
    return null;
  }

  supersedeForSpeech(pending: PendingDelegation) {
    if (this.activeManifestCanvas() && !this.questions.active) {
      const turn = this.transcript.unhandledUserTurn({ afterSeq: this.localFinalSeq, afterMs: this.consumedThroughMs });
      if (!turn || isCanvasCommandPrefix(turn.text)) return;
    }
    if (!this.speech(pending).empty && this.inFlight && !this.protected()) {
      pending.supersedesId = this.inFlight.requestId; this.retire();
    }
  }

  debounce(pending: PendingDelegation) {
    this.clearTimer(pending.timer);
    const due = Math.min(this.now() + this.config.transcriptGraceMs, pending.createdAt! + this.config.transcriptMaxGraceMs);
    pending.timer = this.setTimer(() => {
      if (this.closed || this.pending !== pending) return;
      if (this.shouldDeferPendingForLocalCanvas()) {
        pending.deferredForLocalCanvas = true;
        return;
      }
      this.recordUnavailableCanvasCommand();
      this.pending = null; this.dispatch(pending);
      this.scheduleDrain();
    }, Math.max(0, due - this.now()));
  }

  nextId() { return `v-${randomUUID()}`; }

  activeManifestCanvas() {
    const state = this.canvasStore?.getUiState();
    if (!state?.activeCanvasId || !this.canvasStore!.isCanvasOpen(state.activeCanvasId, state.htmlRevision)) return null;
    const result = this.canvasStore!.getManifest(state.activeCanvasId, { htmlRevision: state.htmlRevision! });
    return result ? { ...result, page: state.page ?? 1 } : null;
  }

  localAnswerContext(turnEndWallMs: number) {
    const context = this.inFlight?.answerContext || this.followUps[0]?.answerContext || this.lastAnswerContext;
    if (!context?.spoken) return undefined;
    if (Number.isFinite(context.atMs) && turnEndWallMs - context.atMs! > 10_000) return undefined;
    return context;
  }

  clearLocalCommandState(advanceSeq = false) {
    this.clearTimer(this.localCommandTimer);
    this.localCommandTimer = null;
    if (advanceSeq) {
      const turn = this.transcript.unhandledUserTurn({ afterSeq: this.localFinalSeq, afterMs: this.consumedThroughMs });
      if (turn) this.localFinalSeq = Math.max(this.localFinalSeq, turn.maxSeq);
    }
    this.localTurn = null;
  }

  recordUnavailableCanvasCommand() {
    if (!this.canvasStore || this.questions.active) return;
    const turn = this.transcript.unhandledUserTurn({ afterSeq: this.localFinalSeq, afterMs: this.consumedThroughMs });
    const command = turn ? parseCanvasCommand(turn.text) : null;
    if (!command || this.activeManifestCanvas()) return;
    this.record('canvas_command', null, { kind: command.kind, decision: 'unavailable', reason: 'canvas_not_open',
      source: 'local_transcript', duplicate: false });
  }

  isLocalCanvasCandidate(turn: UserTurn | null) {
    if (this.questions.active || !turn || !this.localTurn) return false;
    const canvas = this.activeManifestCanvas();
    if (!canvas || canvas.id !== this.localTurn.canvasId || canvas.htmlRevision !== this.localTurn.canvasRevision) return false;
    return isCanvasCommandPrefix(turn.text);
  }

  shouldDeferPendingForLocalCanvas() {
    if (!this.localTurn || this.localCommandTimer === null || this.questions.active) return false;
    const turn = this.transcript.unhandledUserTurn({ afterSeq: this.localFinalSeq, afterMs: this.consumedThroughMs });
    return this.isLocalCanvasCandidate(turn);
  }

  onLocalUserTranscriptDelta() {
    const turn = this.transcript.unhandledUserTurn({ afterSeq: this.localFinalSeq, afterMs: this.consumedThroughMs });
    if (!turn) {
      this.clearLocalCommandState(false);
      return;
    }
    const now = this.now();
    if (!this.localTurn || this.localTurn.firstSeq !== turn.seqs[0]) {
      const openCanvas = this.activeManifestCanvas();
      const audioEnd = this.lastUserAudioWallMs > this.lastFinalizedWallMs && this.lastUserAudioWallMs <= now
        ? this.lastUserAudioWallMs : now;
      this.localTurn = {
        firstSeq: turn.seqs[0],
        firstDeltaWallMs: now,
        lastDeltaWallMs: now,
        turnEndWallMs: audioEnd,
        canvasId: openCanvas?.id ?? null,
        canvasRevision: openCanvas?.htmlRevision ?? null,
      };
    } else {
      this.localTurn.lastDeltaWallMs = now;
      this.localTurn.turnEndWallMs = this.lastUserAudioWallMs > this.localTurn.turnEndWallMs && this.lastUserAudioWallMs <= now
        ? this.lastUserAudioWallMs : now;
    }
    if (this.pending?.deferredForLocalCanvas && !this.isLocalCanvasCandidate(turn)) {
      this.pending.deferredForLocalCanvas = false;
      this.debounce(this.pending);
    }
    this.scheduleLocalCommandTimer();
  }

  scheduleLocalCommandTimer() {
    this.clearTimer(this.localCommandTimer);
    this.localCommandTimer = null;
    if (this.closed || !this.localTurn) return;
    const now = this.now();
    const quietMs = this.config.localCommandQuietMs;
    const pttSettleMs = Math.min(this.config.localCommandPttSettleMs, quietMs);
    const pttMinQuietMs = Math.min(this.config.localCommandPttMinQuietMs, quietMs);
    const maxDue = quietMs > 0 ? this.localTurn.firstDeltaWallMs + this.config.localCommandMaxDeferMs : now;
    let due;
    if (this.floor.inputMuted) {
      due = Math.max(this.floor.mutedAtMs + pttSettleMs, this.localTurn.lastDeltaWallMs + pttMinQuietMs);
    } else {
      const lastActivity = Math.max(this.localTurn.lastDeltaWallMs,
        this.lastUserAudioWallMs > this.localTurn.firstDeltaWallMs ? this.lastUserAudioWallMs : -Infinity);
      due = lastActivity + quietMs;
    }
    due = Math.min(due, maxDue);
    this.localCommandTimer = this.setTimer(() => this.finalizeLocalTurn(), Math.max(0, due - now));
  }

  applyCanvasCommand(command: CanvasCommand, canvas: ActiveManifestCanvas, { latencyMs = 0 } = {}) {
    let page = canvas.page;
    try {
      if (command.kind === 'dismiss') this.canvasStore!.dismiss({ id: canvas.id });
      else {
        const queued = this.canvasStore!.getPendingNavigations().findLast(item => item.id === canvas.id && item.htmlRevision === canvas.htmlRevision);
        const currentPage = queued?.page ?? canvas.page;
        page = command.kind === 'page' ? command.page : command.kind === 'first' ? 1
          : command.kind === 'last' ? canvas.manifest.pages.length : currentPage + (command.kind === 'next' ? 1 : -1);
        page = Math.max(1, Math.min(canvas.manifest.pages.length, page));
        if (page !== currentPage) this.canvasStore!.navigate({ id: canvas.id, page });
      }
    } catch (error) {
      if (!(error instanceof CanvasError)) throw error;
      this.record('canvas_command', null, {
        kind: command.kind, status: error.status, reason: 'canvas_rejected',
        decision: 'rejected', source: 'local_transcript', duplicate: false, latencyMs, duration_ms: latencyMs,
      });
      return { ok: false, page, resultMessage: 'Canvas command could not be applied.' };
    }
    this.canvasStore!.chirp();
    const resultMessage = command.kind === 'dismiss' ? 'Canvas dismissed.' : `Canvas moved to page ${page}.`;
    this.record('canvas_command', null, {
      kind: command.kind, page, canvasId: canvas.id,
      decision: 'applied', source: 'local_transcript', duplicate: false, latencyMs, duration_ms: latencyMs,
    });
    return { ok: true, page, resultMessage };
  }

  finalizeLocalTurn() {
    this.localCommandTimer = null;
    if (this.closed || !this.localTurn) return;
    const now = this.now();
    const maxDue = this.config.localCommandQuietMs > 0
      ? this.localTurn.firstDeltaWallMs + this.config.localCommandMaxDeferMs : now;
    if (!this.floor.inputMuted && this.floor.isUserSpeaking() && now < maxDue) {
      const waitMs = Number.isFinite(this.floor.userHangUntilMs)
        ? Math.max(1, Math.min(this.floor.userHangUntilMs, maxDue) - now)
        : Math.max(1, Math.min(this.config.localCommandQuietMs, maxDue - now));
      this.localCommandTimer = this.setTimer(() => this.finalizeLocalTurn(), waitMs);
      return;
    }
    const localTurn = this.localTurn;
    const turn = this.transcript.unhandledUserTurn({ afterSeq: this.localFinalSeq, afterMs: this.consumedThroughMs });
    this.localTurn = null;
    this.lastFinalizedWallMs = now;
    const releaseDeferredPending = () => {
      if (this.pending?.deferredForLocalCanvas) {
        const pending = this.pending;
        this.pending = null;
        pending.deferredForLocalCanvas = false;
        this.dispatch(pending);
        this.scheduleDrain();
      }
    };
    if (!turn) { releaseDeferredPending(); return; }
    const answering = Boolean(this.localAnswerContext(localTurn.turnEndWallMs)?.spoken);
    const command = this.questions.active ? null : parseCanvasCommand(turn.text, { answering });
    const canvas = command ? this.activeManifestCanvas() : null;
    const freshCanvas = Boolean(canvas && localTurn.canvasId === canvas.id && localTurn.canvasRevision === canvas.htmlRevision);
    this.localFinalSeq = Math.max(this.localFinalSeq, turn.maxSeq);
    if (!command || !freshCanvas) {
      releaseDeferredPending();
      return;
    }
    this.transcript.removeSegments(turn.seqs);
    for (const seq of turn.seqs) this.reportedEchoSeqs.delete(seq);
    let completionDelegationIds: string[] = [];
    if (this.pending?.deferredForLocalCanvas) {
      completionDelegationIds = this.pending.deferredDelegationIds ?? [this.pending.delegationId];
      this.clearTimer(this.pending.timer);
      this.pending = null;
    } else if (this.pending && this.speech(this.pending).empty) {
      completionDelegationIds = [this.pending.delegationId];
      this.clearTimer(this.pending.timer);
      this.pending = null;
    }
    const latencyMs = Math.max(0, now - localTurn.lastDeltaWallMs);
    const outcome = this.applyCanvasCommand(command, canvas!, { latencyMs });
    this.handledCanvasCommands.push({
      startMs: turn.startMs,
      endMs: turn.endMs,
      handledAtMs: now,
      resultMessage: outcome.resultMessage,
      kind: command.kind,
      page: outcome.page,
      canvasId: canvas!.id,
      ok: outcome.ok,
    });
    if (this.handledCanvasCommands.length > 16) this.handledCanvasCommands.shift();
    for (const delegationId of new Set(completionDelegationIds)) {
      this.emit('session.commentary.append', delegationId, outcome.resultMessage, `canvas_${randomUUID()}`);
    }
    this.scheduleFollowUp();
    this.scheduleDrain();
  }

  matchHandledCanvasCommand(pending: PendingDelegation) {
    const now = this.now();
    this.handledCanvasCommands = this.handledCanvasCommands.filter(entry => now - entry.handledAtMs <= this.config.localCommandDedupWindowMs);
    for (let i = this.handledCanvasCommands.length - 1; i >= 0; i--) {
      const entry = this.handledCanvasCommands[i];
      if (pending.offsetMs >= entry.startMs - 500) {
        this.handledCanvasCommands.splice(i, 1);
        return entry;
      }
    }
    return null;
  }

  dispatch(pending: PendingDelegation) {
    const { delegationId, offsetMs, protectedId, settings } = pending;
    const current = this.speech(pending);
    const active = this.inFlight;
    if (current.empty && current.echoOnly) {
      if (Number.isFinite(current.echoEndMs)) {
        this.consumedThroughMs = Math.max(this.consumedThroughMs, current.echoEndMs!);
      }
      this.clearLocalCommandState(true);
      this.emit('session.thinking.append', delegationId, 'Ignored narration echo; no reply needed.');
      this.scheduleFollowUp();
      return;
    }
    if (current.empty) {
      const handled = this.matchHandledCanvasCommand(pending);
      if (handled) {
        this.emptyDelegations = 0;
        this.sawNonZeroInputAudio = false;
        this.emit('session.commentary.append', delegationId, handled.resultMessage, `canvas_${randomUUID()}`);
        this.record('canvas_command', null, {
          kind: handled.kind, page: handled.page, canvasId: handled.canvasId,
          decision: 'deduped', source: 'delegation', duplicate: true,
        });
        this.scheduleFollowUp(); return;
      }
      this.emptyDelegations++;
      const emptyReason = this.sawNonZeroInputAudio ? 'untranscribed_audio' : 'zero_input_audio';
      this.sawNonZeroInputAudio = false;
      this.telemetry?.counter('empty_transcript', 1, { error_class: emptyReason });
      const newest = this.transcript.newestUserTiming();
      this.record('empty_transcript', active?.requestId, { reason: emptyReason, offsetMs,
        afterMs: Number.isFinite(pending.afterMs) ? pending.afterMs : null,
        newestUserStartMs: newest.startMs, newestUserEndMs: newest.endMs,
        consecutiveEmpty: this.emptyDelegations });
      if (this.emptyDelegations >= 3) {
        if (this.emptyDelegations === 3) {
          this.record('transcript_stalled', active?.requestId, { reason: 'no_new_user_delta' });
          this.enqueueNotice({ key: 'transcript_stalled', delegationId,
            content: "Your transcript isn't reaching the bridge. Please disconnect and reconnect.", priority: 'urgent' });
        }
        if (active?.deferredReply) { const reply = active.deferredReply; delete active.deferredReply; this.onHookReply(reply); }
        this.scheduleFollowUp(); return;
      }
      if (this.protected(active)) this.reassure(active, delegationId, true);
      else if (active?.deferredReply) { const reply = active.deferredReply; delete active.deferredReply; this.onHookReply(reply); }
      else if (!protectedId) {
        this.enqueueNotice({ key: 'clarification', delegationId,
          content: "I didn't catch that clearly — could you repeat your request?", priority: 'normal' });
      }
      this.scheduleFollowUp(); return;
    }
    this.emptyDelegations = 0;
    this.sawNonZeroInputAudio = false;
    this.clearLocalCommandState(true);
    const transcript = current;
    let followUpTo = this.protected(active) ? active.requestId : protectedId || pending.followUpTo;
    let supersedesId = pending.supersedesId;
    let promptText = safeTranscript(transcript.promptTurns, settings.transcriptCapChars);
    let answerContext = active?.answerContext || pending.answerContext;
    const withdrawn = this.withdrawalFrom(current);
    if (withdrawn) {
      const targetIds = new Set([active?.requestId, ...this.followUps.map(job => job.requestId), protectedId].filter(Boolean) as string[]);
      const droppedOutboxId = this.dropOutboxRepliesForWithdrawal(targetIds, !active && !this.followUps.length);
      const id = active?.requestId || this.followUps[0]?.requestId || protectedId || droppedOutboxId;
      this.retire('withdrawn');
      for (const job of this.followUps) { this.supersededIds.add(job.requestId); this.retiredReasons.set(job.requestId, 'withdrawn'); }
      this.followUps = []; this.clearTimer(this.followUpTimer); this.followUpTimer = null;
      for (const targetId of targetIds) this.dropNoticesForRequest(targetId);
      this.record('withdrawn', id);
      this.emit('session.thinking.append', delegationId, 'User withdrew the previous request; ignore earlier lookup.');
      const remainder = withdrawn.remainder.trim();
      if (!remainder) {
        this.consumedThroughMs = Math.max(this.consumedThroughMs, current.maxEndMs!);
        return;
      }
      const context = remainder === withdrawn.original ? '' : ` (full utterance: ${JSON.stringify(withdrawn.original)})`;
      promptText = safeTranscript([{ role: 'user', text: `${remainder}${context}` }], settings.transcriptCapChars);
      supersedesId = id; followUpTo = undefined; answerContext = undefined;
    }
    const ignorable = (text: string) => filler(text) && !(answerContext?.spoken && confirmation(text));
    if (!withdrawn && (this.protected(active) || protectedId) && current.newUserTexts.every(ignorable)) {
      if (active) this.reassure(active, delegationId, true);
      this.scheduleFollowUp(); return;
    }
    if (this.userTurnSeq === this.lastDispatchedTurnSeq) this.userTurnSeq++;
    this.lastDispatchedTurnSeq = this.userTurnSeq;
    const originTurnSeq = this.userTurnSeq;
    const job = { settings, requestId: this.nextId(), delegationId, promptText, supersedesId, followUpTo, answerContext,
      offsetMs, afterMs: Math.max(pending.afterMs, this.consumedThroughMs), transcriptEndMs: transcript.maxEndMs,
      originTurnSeq,
      transcriptTiming: { segmentCount: transcript.segmentCount, firstSegmentStartMs: transcript.firstSegmentStartMs,
        lastSegmentEndMs: transcript.lastSegmentEndMs },
      withdrawal: Boolean(withdrawn), waitingOnOwnRequest: Boolean(withdrawn && supersedesId) };
    if (supersedesId) this.dropOutboxReplyById(supersedesId, 'superseded');
    if (!withdrawn && (this.protected(active) || this.followUps.length)) {
      const replaced = this.followUps.pop();
      if (replaced) { this.supersededIds.add(replaced.requestId); this.retiredReasons.set(replaced.requestId, 'superseded'); }
      this.followUps.push(job); this.record('follow_up_queued', job.requestId,
        { followUpTo, ...(replaced ? { supersedesId: replaced.requestId } : {}) });
      if (active) this.reassure(active, delegationId, true);
      if (active?.deferredReply) { const reply = active.deferredReply; delete active.deferredReply; this.onHookReply(reply); }
      this.scheduleFollowUp(); return;
    }
    if (this.inFlight) { job.supersedesId = this.inFlight.requestId; this.retire(); }
    this.start(job);
  }

  scheduleFollowUp() {
    if (this.closed || this.inFlight || this.pending || !this.followUps.length || this.followUpTimer !== null) return;
    this.followUpTimer = this.setTimer(() => {
      this.followUpTimer = null;
      if (!this.closed && !this.inFlight && !this.pending && this.followUps.length) this.start(this.followUps.shift()!);
    }, 0);
  }

  reassure(active: ActiveRequest, delegationId = active.delegationId, force = false, reason = 'own_request') {
    if (this.isOrchestratorBlocked?.()) return;
    const quietMs = PROGRESS_RECENT_MS - (this.now() - this.lastProgressSpokenAtMs);
    if (!force && reason === 'own_request' && quietMs > 0) {
      this.clearTimer(active.stillTimer);
      active.stillTimer = this.setTimer(() => {
        if (this.inFlight === active && !active.stillWorkingSent) this.reassure(active, delegationId, false, reason);
      }, quietMs);
      return;
    }
    if (active.busyReason !== reason) { this.record('busy', active.requestId, { reason }); active.busyReason = reason; }
    if (force || !active.stillWorkingSent) {
      active.stillWorkingSent = true; this.clearTimer(active.stillTimer);
      this.enqueueNotice({
        key: 'status_notice',
        requestId: active.requestId,
        delegationId,
        content: reason === 'delivery_unconfirmed'
          ? 'Still trying to confirm your request.' : reason === 'own_request'
            ? 'Still working on your last request.' : 'Sending your request — one moment.',
        genericWorking: !force && reason === 'own_request',
        priority: 'normal',
      });
    }
  }

  armTimers(active: ActiveRequest) {
    this.clearTimer(active.stillTimer); this.clearTimer(active.timeoutTimer);
    active.stillTimer = this.setTimer(() => {
      if (this.inFlight === active && !active.stillWorkingSent) this.reassure(active);
    }, this.config.stillWorkingMs);
    active.timeoutTimer = this.setTimer(() => {
      if (this.inFlight !== active) return;
      this.record('timeout', active.requestId); this.retire('timeout');
      this.enqueueNotice({
        key: 'status_notice',
        delegationId: active.delegationId,
        content: "I'm still working — I'll leave the full answer in chat.",
        priority: 'urgent',
      });
      this.scheduleFollowUp();
    }, active.sent ? active.answerTimeoutMs : active.queueTimeoutMs);
  }

  start(job: RequestJob) {
    job = { ...job, settings: job.settings ?? this.snapshotSettings() };
    if (!job.withdrawal && (this.canvasTainted || job.afterMs! < this.consumedThroughMs)) {
      const transcript = this.speech(job as SpeechContext);
      if (transcript.empty) {
        if (transcript.echoOnly && Number.isFinite(transcript.echoEndMs)) {
          this.consumedThroughMs = Math.max(this.consumedThroughMs, transcript.echoEndMs!);
          if (job.delegationId) {
            this.emit('session.thinking.append', job.delegationId, 'Ignored narration echo; no reply needed.');
          }
        }
        this.scheduleFollowUp(); return;
      }
      job = { ...job, afterMs: this.consumedThroughMs, promptText: safeTranscript(transcript.promptTurns, job.settings.transcriptCapChars),
        transcriptEndMs: transcript.maxEndMs,
        transcriptTiming: { segmentCount: transcript.segmentCount, firstSegmentStartMs: transcript.firstSegmentStartMs,
          lastSegmentEndMs: transcript.lastSegmentEndMs } };
    }
    const startedAtMs = this.now();
    const span = this.telemetry?.startSpan('voice.request', {
      attributes: { 'voice.request_id': job.requestId, correlation_id: job.requestId },
    });
    const context = span ? { traceparent: span.traceparent, correlation_id: job.requestId } : {};
    const originTurnSeq = job.originTurnSeq ?? this.userTurnSeq;
    const active: ActiveRequest = { ...job, originTurnSeq, answerContext: job.answerContext || { spoken: false },
      sessionId: this.sessionId, startedAtMs, span, context,
      answerTimeoutMs: job.settings.answerTimeoutMs,
      queueTimeoutMs: job.settings.pendingTtlMs,
      sentAtMs: startedAtMs, sent: false, sending: false,
      stillWorkingSent: false, controller: new AbortController() };
    this.requestTurnSeq.set(active.requestId, originTurnSeq);
    if (this.requestTurnSeq.size > 200) this.requestTurnSeq.delete(this.requestTurnSeq.keys().next().value!);
    if (span?.traceparent) {
      this.requestTraceparent.set(active.requestId, span.traceparent);
      if (this.requestTraceparent.size > 200) this.requestTraceparent.delete(this.requestTraceparent.keys().next().value!);
    }
    this.inFlight = active;
    this.lastDispatchAtMs = startedAtMs;
    this.lastDispatchRequestId = active.requestId;
    this.lastDispatchedTranscriptEndMs = Number.isFinite(active.transcriptEndMs) ? active.transcriptEndMs! : this.consumedThroughMs;
    this.sawUserSpeechSinceDispatch = false;
    this.flushTurnBuffer('user', { requestId: active.requestId, traceparent: span?.traceparent });
    this.record('dispatch', active.requestId,
      { ...job.transcriptTiming, ...(job.followUpTo ? { followUpTo: job.followUpTo } : {}),
        ...(job.supersedesId ? { supersedesId: job.supersedesId } : {}) });
    try {
      this.createRequest?.({ id: active.requestId, sessionId: this.sessionId, transcript: job.promptText,
        supersedesId: job.supersedesId, followUpTo: job.followUpTo, settings: active.settings,
        canvasContext: this.canvasMetadata(), ...context });
      this.writePendingRequest({ id: active.requestId, sentAtMs: active.sentAtMs, ...context });
    }
    catch { this.deliveryFailed(active); return; }
    this.armTimers(active);
    const relation = job.followUpTo ? ` (Follow-up to ${job.followUpTo})` : job.supersedesId ? ` (Supersedes ${job.supersedesId})` : job.withdrawal ? ' (Supersedes prior request)' : '';
    const text = `[voice:${active.requestId}]${relation} ${job.promptText}`;
    try {
      this.observeDelivery(active, this.sendToOrchestrator({ requestId: active.requestId, text, supersedesId: job.supersedesId,
        signal: active.controller.signal, deadlineMs: startedAtMs + active.queueTimeoutMs, settings: active.settings,
        onProgress: event => {
          if (this.inFlight !== active || this.closed) return;
          if (event.phase === 'sending') active.sending = true;
          if (event.phase === 'unconfirmed') {
            active.sending = true;
            this.reassure(active, active.delegationId, false, 'delivery_unconfirmed');
          }
          if (event.phase === 'busy') active.sending = false;
          if (event.phase === 'blocked') this.markBlocked(active, event.kind);
          if (event.phase === 'sent') this.markSent(active, event.terminalState);
        } }) as DeliveryResult);
    } catch { this.deliveryFailed(active); }
  }

  markSent(active: ActiveRequest | null, terminalState?: string): void;
  markSent(active: ActiveRequest, terminalState?: string) {
    if (this.closed || this.inFlight !== active) return;
    if (!active.sent) {
      active.sent = true; active.sending = false; active.stillWorkingSent = false;
      this.consumedThroughMs = Math.max(this.consumedThroughMs, active.transcriptEndMs ?? -Infinity);
      const sentAtMs = this.now();
      try { this.writePendingRequest({ id: active.requestId, sentAtMs, ...active.context }); active.sentAtMs = sentAtMs; }
      catch { this.record('pending_write_failed', active.requestId); }
      this.record('sent', active.requestId); this.armTimers(active);
    }
    if (terminalState === 'working' && !active.workingReceiptSent) {
      active.workingReceiptSent = true; active.stillWorkingSent = true; this.clearTimer(active.stillTimer);
      this.enqueueNotice({
        key: 'status_notice',
        requestId: active.requestId,
        delegationId: active.delegationId,
        content: "Got it, I'll answer when I finish what I'm doing.",
        priority: 'normal',
      });
    }
  }

  markBlocked(active: ActiveRequest, kind?: string) {
    if (this.inFlight !== active || this.closed) return;
    kind = kind === 'question' ? 'question' : 'permission';
    active.sending = false; active.stillWorkingSent = true; this.clearTimer(active.stillTimer);
    if (active.blockedKind === kind) return;
    active.blockedKind = kind; this.record('blocked', active.requestId, { kind });
    if (this.notifyBlocked) this.notifyBlocked(kind);
    else {
      this.enqueueNotice({
        key: 'blocked_status',
        delegationId: active.delegationId,
        content: blockedNotice(kind),
        priority: 'urgent',
      });
    }
  }

  observeDelivery(active: ActiveRequest, result: DeliveryResult): void {
    if (result?.then) { result.then(value => this.observeDelivery(active, value), () => this.deliveryFailed(active)); return; }
    if (this.closed || this.inFlight !== active) return;
    if (result?.status === 'blocked') {
      this.markBlocked(active, result.kind);
      if (result.completion) this.observeDelivery(active, result.completion);
    } else if (result?.status === 'busy') {
      active.sending = false;
      if (result.terminalState === 'working' && !active.workingReceiptSent) {
        active.workingReceiptSent = true; active.stillWorkingSent = true; this.clearTimer(active.stillTimer);
        this.enqueueNotice({
          key: 'status_notice',
          requestId: active.requestId,
          delegationId: active.delegationId,
          content: "Got it, I'll answer when I finish what I'm doing.",
          priority: 'normal',
        });
      } else if (result.terminalState !== 'working' && result.reason !== 'target_down') {
        this.reassure(active, active.delegationId, false, active.followUpTo || active.sent || active.waitingOnOwnRequest ? 'own_request' : 'delivery_retry');
      }
      if (result.completion) this.observeDelivery(active, result.completion);
    } else if (result?.status === 'sent') this.markSent(active, result.terminalState);
    else this.deliveryFailed(active, result?.reason);
  }

  deliveryFailed(active: ActiveRequest, reason = 'delivery_failed') {
    if (this.closed || this.inFlight !== active) return;
    this.record('delivery_failed', active.requestId, { reason }); this.retire('delivery_failed');
    if (active.blockedKind && this.notifyBlocked) this.notifyBlocked(active.blockedKind);
    else {
      this.enqueueNotice({
        key: 'status_notice',
        delegationId: active.delegationId,
        content: active.blockedKind ? blockedNotice(active.blockedKind)
          : reason === 'unanswered_stop' ? 'I couldn\'t finish that answer. Please ask again.'
            : reason === 'socket_unacked' ? "I couldn't confirm delivery. Check the terminal."
            : reason === 'send_timeout' ? "I couldn't confirm delivery. Check the terminal."
            : "I couldn't send that right now. Check the terminal.",
        priority: 'urgent',
      });
    }
    this.scheduleFollowUp();
  }

  onHookReply({ id, message, hookEvent, failed, replyKind = 'answer' }: BridgeHookReply = {} as BridgeHookReply) {
    const active = this.inFlight!;
    const reason = this.closed ? 'closed' : this.retiredReasons.get(id) || (this.deliveredIds.has(id) ? 'duplicate'
      : !active ? 'no_in_flight' : active.requestId !== id ? 'id_mismatch' : null);
    if (reason) {
      this.record('hook_rejected', this.retiredReasons.has(id) || this.deliveredIds.has(id) ? id : active?.requestId, { reason });
      return { accepted: false };
    }
    this.markSent(active);
    const withdrawing = this.pending && this.withdrawalFrom(this.speech(this.pending));
    if (withdrawing) {
      if (active.deferredReply) { this.record('hook_rejected', id, { reason: 'duplicate_held' }); return { accepted: false }; }
      active.deferredReply = { id, message, hookEvent, failed, replyKind }; return { accepted: true, deferred: true };
    }
    if (this.pending) this.pending.protectedId = active.requestId;
    const isFailed = failed === true || hookEvent === 'StopFailure';
    this.deliveredIds.add(id); this.record('hook_accepted', id);
    active.answerContext.spoken = true;
    active.answerContext.atMs = this.now();
    this.lastAnswerContext = active.answerContext;
    this.retire(false, isFailed ? 'failed' : 'answered');
    const content = isFailed
      ? 'I hit an error — check chat for details.' : spokenReply(message, this.config.maxCommentaryChars);
    const priority = isFailed ? 'urgent' : 'normal';
    const queuedAtMs = this.now();
    this.answerRequest?.({ id, message, spokenText: content, failed: isFailed, priority, queuedAtMs });
    this.dropNoticesForRequest(id, { keepEscalationWatch: true });
    this.enqueueReply({
      id,
      requestId: id,
      delegationId: active.delegationId,
      spokenText: content,
      priority,
      originTurnSeq: active.originTurnSeq,
      queuedAtMs,
      late: false,
      traceparent: active.context?.traceparent,
      replyKind,
    });
    this.scheduleFollowUp();
    return { accepted: true };
  }

  insertOutboxItem(item: OutboxItem) {
    if (item.kind === 'reply') {
      const cap = this.config.outboxCap;
      while (this.replyOutbox.filter((entry): entry is ReplyEntry => entry.kind === 'reply').length >= cap) {
        const dropIndex = this.replyOutbox.findIndex(entry => entry.kind === 'reply' && entry.priority !== 'urgent');
        const index = dropIndex >= 0 ? dropIndex : this.replyOutbox.findIndex(entry => entry.kind === 'reply');
        if (index < 0) break;
        const [dropped] = this.replyOutbox.splice(index, 1) as ReplyEntry[];
        this.markReplyState?.(dropped.id, 'stale');
        this.endDeliverySpan(dropped, 'stale', { countDrop: true });
        this.recordReplyEvent('reply_dropped', dropped, { reason: 'outbox_cap' });
      }
    }
    this.replyOutbox.push(item);
    this.replyOutbox.sort((a, b) => (a.priority === 'urgent' ? 0 : 1) - (b.priority === 'urgent' ? 0 : 1) || a.seq - b.seq);
  }

  enqueueReply({ id, requestId = undefined, delegationId = null, spokenText, priority = 'normal', originTurnSeq, queuedAtMs, late = false, traceparent, replyKind = 'answer' }: BridgeReplyOptions = {}) {
    if (this.closed || !id || typeof spokenText !== 'string' || !spokenText.trim()) return false;
    if (this.drainingReply?.id === id || this.replyOutbox.some(item => item.kind === 'reply' && item.id === id)) return false;
    const reqId = requestId || id;
    const resolvedKind = ['answer', 'receipt', 'update', 'notice'].includes(replyKind) ? replyKind : 'answer';
    this.dropNoticesForRequest(reqId, { keepEscalationWatch: true });
    const now = this.now();
    const queuedAt = Number.isFinite(queuedAtMs) ? queuedAtMs! : now;
    const resolvedPriority = priority === 'urgent' ? 'urgent' : 'normal';
    const resolvedOrigin = originTurnSeq ?? this.requestTurnSeq.get(reqId) ?? this.requestTurnSeq.get(id) ?? 0;
    const parent = traceparent ?? this.requestTraceparent.get(reqId) ?? this.requestTraceparent.get(id);
    const outputBytes = Buffer.byteLength(spokenText, 'utf8');
    const item: ReplyEntry = {
      kind: 'reply',
      id,
      requestId: reqId,
      replyKind: resolvedKind,
      outputBytes,
      delegationId,
      spokenText,
      priority: resolvedPriority,
      originTurnSeq: resolvedOrigin,
      queuedAtMs: queuedAt,
      staleAtMs: queuedAt + this.config.replyStaleMs,
      late: Boolean(late),
      attempts: 0,
      seq: ++this.replySeq,
      traceparent: parent,
      deliverySpan: null,
      deliverySpanEnded: false,
    };
    this.insertOutboxItem(item);
    const queueDepth = this.replyOutbox.filter((entry): entry is ReplyEntry => entry.kind === 'reply').length;
    const baseAttrs = {
      ...this.requestAttributes(reqId),
      'voice.request_id': reqId,
      correlation_id: reqId,
      'queue.depth': queueDepth,
      'voice.reply_kind': resolvedKind,
      output_bytes: outputBytes,
    };
    item.deliverySpan = this.telemetry?.startSpan('voice.reply.delivery', { parent, attributes: baseAttrs }) ?? null;
    this.telemetry?.counter('reply_outbox_enqueued', 1, { 'voice.reply_kind': resolvedKind });
    this.record('reply_queued', reqId, {
      queueDepth,
      priority: resolvedPriority,
      late: Boolean(late),
    });
    this.scheduleDrain();
    return true;
  }

  enqueueNotice({ key, requestId = null, delegationId = null, content, priority = 'normal', eventId, staleMs, onEmit, progress = false, genericWorking = false }: BridgeNoticeOptions = {}) {
    if (this.closed || typeof content !== 'string' || !content.trim()) return false;
    if (key) {
      let replaced = false;
      for (let i = this.replyOutbox.length - 1; i >= 0; i--) {
        if (this.replyOutbox[i].kind === 'notice' && this.replyOutbox[i].key === key) {
          this.replyOutbox.splice(i, 1);
          replaced = true;
        }
      }
      if (replaced && isAlertNoticeKey(key)) {
        this.telemetry?.log?.('voice.alert.decision', {
          'voice.session_id': this.sessionId,
          'voice.alert_target_kind': key.startsWith('worker:') ? 'worker' : 'primary',
          'voice.alert_decision': 'dropped',
          error_class: 'floor_replaced',
        });
      }
    }
    const now = this.now();
    this.insertOutboxItem({
      kind: 'notice',
      key: key ?? null,
      requestId,
      delegationId,
      content,
      priority: priority === 'urgent' ? 'urgent' : 'normal',
      eventId,
      onEmit, progress, genericWorking,
      staleAtMs: Number.isFinite(staleMs) ? now + staleMs! : Infinity,
      seq: ++this.replySeq,
    });
    this.scheduleDrain();
    return true;
  }

  dropNotice(key: string) {
    this.replyOutbox = this.replyOutbox.filter(item => item.kind !== 'notice' || item.key !== key);
  }

  watchEscalation(requestId: string, wasSent: () => unknown) {
    if (this.closed || this.escalationWatches.has(requestId)) return false;
    const timer = this.setTimer(() => {
      this.escalationWatches.delete(requestId);
      if (this.closed) return;
      let sent = false;
      try { sent = wasSent() === true; } catch {}
      if (sent) return;
      this.telemetry?.counter('voice_escalation_unrecorded', 1, {
        ...this.requestAttributes(requestId), 'voice.request_id': requestId, correlation_id: requestId,
      });
      this.record('escalation_unrecorded', requestId);
      this.enqueueNotice({ key: `escalation_unrecorded:${requestId}`, requestId, priority: 'urgent',
        content: "Heads up — I couldn't confirm that hand-off was recorded. Check the terminal." });
    }, 10_000);
    (timer as NodeJS.Timeout | null)?.unref?.();
    this.escalationWatches.set(requestId, timer);
    return true;
  }

  dropNoticesForRequest(requestId: string | null | undefined, { keepEscalationWatch = false } = {}) {
    if (!requestId) return;
    if (!keepEscalationWatch) {
      this.clearTimer(this.escalationWatches.get(requestId)); this.escalationWatches.delete(requestId);
    }
    this.progressUtterances = this.progressUtterances.filter(item => item.requestId !== requestId);
    for (let i = this.replyOutbox.length - 1; i >= 0; i--) {
      if (this.replyOutbox[i].kind === 'notice' && this.replyOutbox[i].requestId === requestId) {
        this.replyOutbox.splice(i, 1);
      }
    }
  }

  dropOutboxReplyById(id: string, reason: string) {
    if (this.drainingReply?.id === id) {
      const item = this.drainingReply;
      this.clearTimer(item.confirmTimer);
      this.drainingReply = null;
      this.markReplyState?.(item.id, reason);
      this.endDeliverySpan(item, reason, { countDrop: true });
      this.recordReplyEvent('reply_dropped', item, { reason });
      return item.id;
    }
    const idx = this.replyOutbox.findIndex(entry => entry.kind === 'reply' && entry.id === id);
    if (idx < 0) return null;
    const [item] = this.replyOutbox.splice(idx, 1) as ReplyEntry[];
    this.markReplyState?.(item.id, reason);
    this.endDeliverySpan(item, reason, { countDrop: true });
    this.recordReplyEvent('reply_dropped', item, { reason });
    return item.id;
  }

  dropOutboxRepliesForWithdrawal(targetIds: Set<string>, fallbackLatest: boolean) {
    let droppedId: string | null = null;
    for (const id of targetIds) droppedId ||= this.dropOutboxReplyById(id, 'withdrawn');
    if (!droppedId && fallbackLatest) {
      const latest = this.drainingReply ?? this.replyOutbox
        .filter((entry): entry is ReplyEntry => entry.kind === 'reply')
        .sort((a, b) => b.seq - a.seq)[0];
      if (latest) droppedId = this.dropOutboxReplyById(latest.id, 'withdrawn');
    }
    return droppedId;
  }

  pruneStaleOutbox(now: number) {
    for (let i = this.replyOutbox.length - 1; i >= 0; i--) {
      const item = this.replyOutbox[i];
      if (item.staleAtMs <= now) {
        this.replyOutbox.splice(i, 1);
        if (item.kind === 'reply') {
          this.markReplyState?.(item.id, 'stale');
          this.endDeliverySpan(item, 'stale', { countDrop: true });
          this.recordReplyEvent('reply_dropped', item, { reason: 'stale' });
        }
      }
    }
  }

  scheduleDrain() {
    this.clearTimer(this.drainTimer); this.drainTimer = null;
    if (this.closed || this.drainingReply || !this.replyOutbox.length) return;
    const now = this.now();
    this.pruneStaleOutbox(now);
    if (!this.replyOutbox.length) return;
    const nextItem = this.replyOutbox[0];
    const retryWaitMs = nextItem?.retryNotBeforeMs ? Math.max(0, nextItem.retryNotBeforeMs - now) : 0;
    const waitMs = Math.max(this.floor.msUntilIdle(now), retryWaitMs);
    const reason = this.floor.blockReason(now);
    if (reason !== 'idle') nextItem.floorBlockedReason = reason;
    if (waitMs === 0) {
      this.drainNext(now);
      return;
    }
    if (Number.isFinite(waitMs)) {
      this.drainTimer = this.setTimer(() => {
        this.drainTimer = null;
        this.scheduleDrain();
      }, waitMs);
    }
  }

  drainNext(now: number) {
    this.flushTurnBuffer('assistant');
    const item = this.replyOutbox.shift()!;
    if (item.kind === 'notice') {
      this.markNoticeSpeaking();
      this.emit('session.commentary.append', item.delegationId ?? null, item.content, item.eventId);
      item.onEmit?.();
      if (item.progress) {
        this.progressUtterances = this.progressUtterances.filter(entry => now - entry.emittedAtMs < PROGRESS_CONFIRM_MS);
        this.progressUtterances.push({ kind: 'progress', requestId: item.requestId, spokenText: item.content,
          emittedAtMs: now, minOutputEndMs: this.maxOutputEndMs, output: '', lastStartMs: null });
        this.progressUtterances = this.progressUtterances.slice(-6);
      }
      this.floor.noteAssistantActivity(now);
      this.scheduleDrain();
      return;
    }
    this.noticeEmittedAtMs = -Infinity;
    item.attempts++;
    const anchored = item.originTurnSeq < this.userTurnSeq;
    const content = formatOutboxReply(item.spokenText, anchored, this.config.maxCommentaryChars);
    const eventId = item.attempts === 1 ? `ans_${item.id}` : `ans_${item.id}_try${item.attempts}`;
    item.output = '';
    item.lastStartMs = null;
    item.emittedAtMs = now;
    item.minOutputEndMs = this.maxOutputEndMs;
    item.retryNotBeforeMs = null;
    item.anchorMissCounted = false;
    this.drainingReply = item;
    this.markReplyState?.(item.id, 'draining');
    const waitMs = Math.max(0, now - item.queuedAtMs);
    this.recordReplyEvent('reply_draining', item, {
      attempt: item.attempts,
      waitMs,
      anchored,
    });
    this.emit('session.commentary.append', item.delegationId ?? null, content, eventId);
    item.confirmTimer = this.setTimer(() => this.handleReplyStall(item), this.config.speakConfirmTimeoutMs);
  }

  requeueDraining(reason: string) {
    const item = this.drainingReply;
    if (this.closed || !item) return;
    this.flushTurnBuffer('assistant', {
      requestId: item.requestId ?? item.id,
      traceparent: item.deliverySpan?.traceparent ?? item.traceparent,
      checkUnprompted: false,
    });
    this.clearTimer(item.confirmTimer); item.confirmTimer = null;
    this.drainingReply = null;
    if (item.attempts < this.config.maxSpeakRetries) {
      const now = this.now();
      const reqId = item.requestId ?? item.id;
      item.floorBlockedReason = null;
      item.retryNotBeforeMs = reason === 'speak_timeout' ? now : now + this.config.try2GraceMs;
      this.insertOutboxItem(item);
      this.markReplyState?.(item.id, 'queued');
      this.telemetry?.counter('reply_outbox_requeued', 1, {
        ...(item.replyKind ? { 'voice.reply_kind': item.replyKind } : {}),
        'failure.count': item.attempts,
      });
      this.recordReplyEvent('reply_requeued', item, { reason, attempt: item.attempts });
    } else {
      const outcome = reason === 'speak_timeout' ? 'speak_failed' : 'interrupted';
      this.markReplyState?.(item.id, outcome);
      this.endDeliverySpan(item, outcome, { countDrop: true });
      this.recordReplyEvent('reply_dropped', item, { reason: outcome, attempt: item.attempts });
    }
    this.scheduleDrain();
  }

  handleReplyStall(item: ReplyEntry) {
    if (this.closed || this.drainingReply !== item) return;
    this.requeueDraining('speak_timeout');
  }

  observeOutputTranscript(event: TranscriptDelta) {
    if (this.closed) return;
    if (Number.isFinite(event.end_ms)) this.maxOutputEndMs = Math.max(this.maxOutputEndMs, event.end_ms);
    this.progressUtterances = this.progressUtterances.filter(item => this.now() - item.emittedAtMs < PROGRESS_CONFIRM_MS);
    const candidates = [
      ...this.progressUtterances,
      ...(this.drainingReply ? [this.drainingReply] : []),
      ...this.replyOutbox.filter(entry => entry.kind === 'reply' && entry.attempts > 0),
    ] as (ProgressUtterance | (ReplyEntry & SpokenOutput))[];
    if (!candidates.length) return;
    for (const item of candidates) {
      if (Number.isFinite(event.end_ms) && event.end_ms <= item.minOutputEndMs) continue;
      const sameStart = item.lastStartMs === event.start_ms;
      if (!sameStart && item.output && event.delta && !/\s$/.test(item.output) && !/^\s/.test(event.delta)) {
        item.output += ' ';
      }
      item.output = (item.output + event.delta).slice(-4000);
      item.lastStartMs = event.start_ms;
    }
    for (const item of candidates) {
      if (Number.isFinite(event.end_ms) && event.end_ms <= item.minOutputEndMs) continue;
      const matched = matchSpokenAnswer(item.spokenText, item.output, {
        onAnchorMiss: () => {
          if (item.kind === 'progress' || item.anchorMissCounted) return;
          item.anchorMissCounted = true;
          this.telemetry?.counter('reply_match_anchor_miss', 1, { error_class: 'opening_anchor_miss' });
        },
      });
      if (!matched) continue;
      if (item.kind === 'progress') {
        this.lastProgressSpokenAtMs = this.now();
        this.progressUtterances = this.progressUtterances.filter(entry => entry !== item);
        const active = this.inFlight;
        const removed = active && this.replyOutbox.some(entry => entry.genericWorking && entry.requestId === active.requestId);
        this.replyOutbox = this.replyOutbox.filter(entry => !entry.genericWorking);
        if (removed) { active!.stillWorkingSent = false; this.reassure(active!); }
        continue;
      }
      const reqId = item.requestId ?? item.id;
      const tp = item.deliverySpan?.traceparent ?? item.traceparent;
      this.flushTurnBuffer('assistant', { requestId: reqId, traceparent: tp, checkUnprompted: false });
      if (item === this.drainingReply) {
        this.clearTimer(item.confirmTimer); item.confirmTimer = null;
        this.drainingReply = null;
      } else {
        const idx = this.replyOutbox.indexOf(item);
        if (idx >= 0) this.replyOutbox.splice(idx, 1);
      }
      const spokenAtMs = this.now();
      const durationMs = Math.max(0, spokenAtMs - item.queuedAtMs);
      const speechToFirstAudioMs = Number.isFinite(item.emittedAtMs) ? Math.max(0, item.emittedAtMs! - item.queuedAtMs) : undefined;
      this.telemetry?.log?.('reply.spoken', {
        ...this.requestAttributes(reqId),
        'voice.session_id': this.sessionId,
        'voice.request_id': reqId,
        correlation_id: reqId,
        'voice.reply_kind': item.replyKind ?? 'answer',
        'reply.attempt': Math.min(10, Math.max(1, item.attempts)),
        output_bytes: item.outputBytes ?? Buffer.byteLength(item.spokenText ?? '', 'utf8'),
        duration_ms: durationMs,
        ...(speechToFirstAudioMs !== undefined ? { speech_to_first_audio_ms: speechToFirstAudioMs } : {}),
        speech_to_spoken_ms: durationMs,
      }, tp ? { traceparent: tp } : undefined);
      this.markReplyState?.(item.id, 'spoken');
      this.markAnswerSpoken?.(item.id);
      this.endDeliverySpan(item, 'spoken');
      this.record('answer_spoken', reqId, this.deliveryTraceDetails(item));
      this.scheduleDrain();
      return;
    }
  }
}
