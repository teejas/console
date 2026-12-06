import type { TelemetryLogContext } from '../../observability/telemetry-core.ts';

export interface TerminalRow {
  address: string;
  name?: string;
  state?: string;
  turn?: number;
  labels?: Record<string, string | undefined>;
  status?: { state?: string; app?: string; kind?: string; blocked_kind?: string } | null;
  foreground?: { argv?: string[]; name?: string };
  argv?: string[];
}

export interface BlockEpisode {
  since: number;
  kind: string;
  immediate: boolean;
  hash: string | null;
}

export interface Worker {
  row: TerminalRow;
  firstSeenAtMs: number;
  seenKnownState: boolean;
  lastChangeMs: number;
  lastPollMs: number;
  hash: string | null;
  stamp?: string | null;
  turn?: number;
  previousState?: string;
  block: BlockEpisode | null;
}

export interface TaskTelemetry {
  workMs: number;
  blockedMs: number;
  handoffMs: number;
  lastWorkToken: number | null | undefined;
  work: { startMs: number; blockedMs: number; turn: number } | null;
  block: { startMs: number; kind: string; lastHeartbeatMs: number } | null;
  handoff: { startMs: number; reason: string; lastHeartbeatMs: number; failures: number } | null;
  finished: boolean;
  orchSession?: string;
}

export interface Task {
  id: string;
  terminal: string;
  role: string;
  harness: string;
  branch: string;
  branchHash: string;
  reportPath: string;
  worktree?: string;
  briefPath?: string;
  parentTaskId?: string;
  parentAcked?: boolean;
  traceId: string;
  rootSpanId: string;
  dispatchStartedAtMs: number;
  lastWorkStartMs: number;
  lastWorkObservedAtMs?: number;
  closed: boolean;
  closedAtMs?: number;
  pendingSinceMs?: number | null;
  ackedAtMs?: number;
  ackedReportMtimeMs?: number;
  ackSource?: string;
  reportMtimeMs?: number;
  reviewRound?: number;
  orchWasBlockedAtReport?: boolean;
  orchTurnAtReport?: number;
  outcome?: string;
  telemetry?: TaskTelemetry;
}

export interface TaskInput {
  terminal?: string;
  role?: string;
  harness?: string;
  branch?: string;
  reportPath?: string;
  worktree?: string;
  briefPath?: string;
  parentTaskId?: string;
}

export interface WorkerReceipt {
  kind?: string;
  taskId: string;
  source: string;
  target?: string | null;
  message?: string;
  delivered?: boolean;
}

export interface WorkerSpoolItem {
  kind?: 'worker_report';
  taskId: string;
  source: string;
  target: string;
  message: string;
  createdAtMs: number;
  attempts: number;
  nextAttemptMs: number;
  leaseUntilMs?: number;
  actionId?: never;
  canvasId?: never;
  dedupeKey?: never;
  expiresAtMs?: never;
  ttlMs?: never;
  statusCallbackUrl?: never;
}

export interface CanvasInput {
  kind: 'canvas_action';
  actionId: string;
  canvasId: string;
  source: string;
  target: string;
  dedupeKey: string;
  message: string;
  ttlMs: number;
  statusCallbackUrl?: string;
}

export interface CanvasSpoolItem extends CanvasInput {
  createdAtMs: number;
  expiresAtMs: number;
  leaseUntilMs?: number;
  taskId?: never;
  attempts?: never;
  nextAttemptMs?: never;
}

export type SpoolItem = WorkerSpoolItem | CanvasSpoolItem;
export interface CanvasSeen {
  actionId: string;
  expiresAtMs: number;
  canvasId?: string;
  status?: string;
  digest?: string;
  updatedAtMs?: number;
}
export interface CanvasExpired {
  actionId: string;
  canvasId: string;
  digest: string;
  expiredAtMs: number;
  retainUntilMs: number;
}
export interface WatcherState {
  spool: SpoolItem[];
  canvasSeenIds: CanvasSeen[];
  canvasExpiredIds?: CanvasExpired[];
  canvasReplayStateInvalid?: boolean;
  activeOrchBlockedIncident: { key: string } | null;
  blockedPendingSince: number | null;
  episodes: Record<string, BlockEpisode | null>;
}
export interface CanvasStatusEvent { item: CanvasSpoolItem; status: string }
export interface Alert {
  key: string;
  kind: string;
  title: string;
  voice?: string | null;
  terminal?: string;
  branch?: string;
}
export interface TodoitRow { id: string; owned: boolean }
export interface TodoitSink {
  open: (alert: Alert) => Promise<TodoitRow>;
  find: (alert: Alert) => Promise<TodoitRow | null>;
  update: (id: string, title: string) => Promise<unknown>;
  complete: (id: string) => Promise<unknown>;
}
export interface VoiceNotice { key: string; text: string; priority: string }
export interface WatcherTelemetry {
  log: (name: string, attrs?: Record<string, unknown>, context?: TelemetryLogContext) => unknown;
  count: (name: string, value: number, attrs?: Record<string, unknown>) => unknown;
  span?: (name: string, startMs: number, endMs: number, attrs: Record<string, unknown>, parent?: string) => unknown;
}
export interface HookInput {
  hook_event_name?: unknown;
  agent_id?: unknown;
  session_id?: unknown;
  reason?: unknown;
  tool_name?: unknown;
  tool_use_id?: unknown;
  trigger?: unknown;
  exit_code?: unknown;
  tool_input?: unknown;
  [key: string]: unknown;
}
export interface HookRecordInput {
  kind?: unknown;
  event?: unknown;
  attributes?: unknown;
  processId?: unknown;
  sendTarget?: unknown;
  traceparent?: unknown;
}
export interface HookRecord {
  kind: 'telemetry_hook';
  event: string;
  attributes: Record<string, string | number | boolean>;
  processId?: string;
  sendTarget?: string;
  traceparent?: string;
}
export interface OrchStatus { state?: string; dialog?: unknown; draft?: unknown }

export interface LifecycleDialog {
  startMs: number;
  kind: string;
  lastHeartbeatMs: number;
  parent?: string;
}
export interface LifecycleActor {
  address: string;
  state: string;
  role: string;
  harness: string;
  lastAtMs: number;
  dialog: LifecycleDialog | null;
}
export interface LifecycleEntry {
  id?: string;
  session?: string;
  agent?: string;
  startMs: number;
  lastAtMs?: number;
  parent?: string;
  terminal?: string;
  observedClaude?: boolean;
}
export interface LifecycleState {
  actors: LifecycleActor[];
  processes: LifecycleEntry[];
  sessions: LifecycleEntry[];
  compacts: LifecycleEntry[];
  agents: LifecycleEntry[];
  endedAgents: { session?: string; agent?: string }[];
  currentSession?: string;
}
export interface TelemetryEffect {
  type: string;
  name: string;
  attrs: Record<string, unknown>;
  context?: TelemetryLogContext;
  value?: number;
  startMs?: number;
  endMs?: number;
  parent?: string;
}
