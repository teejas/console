import type { ChildProcess } from 'node:child_process';
import type { ServerResponse } from 'node:http';
import type { CanvasHostStateReport, CanvasHostUpdate, CanvasNavigateUpdate, CanvasSetDataUpdate } from '../desktop/src/types.d.ts';
import type { createCanvasClient, createCanvasViewController, loadCanvasHostAssets } from '../desktop/src/canvas-view.ts';

export type CdpValue = any;
export interface CdpTarget { type: string; url: string; targetId: string; webSocketDebuggerUrl: string }
export interface CdpPending {
  resolve: (value: CdpValue) => void;
  reject: (reason: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}
export interface CdpConnection {
  send(method: string, params?: Record<string, unknown>): Promise<CdpValue>;
  evalJs(expression: string): Promise<CdpValue>;
  close(): void;
}
export type PipedProcess = ChildProcess & { stderr: import('node:stream').Readable };
export type { RectBounds as Bounds } from '../desktop/src/types.d.ts';
export interface CanvasClientOptions {
  origin: string;
  onSnapshot?: (list: unknown[]) => void;
  getOpenCanvases?: () => unknown[];
  onRender?: (canvas: unknown, evicted: string | null) => void;
  onSetData?: (payload: CanvasSetDataUpdate) => void;
  onNavigate?: (payload: CanvasNavigateUpdate) => void;
  onDismiss?: (payload: unknown) => void;
  onChirp?: () => void;
  onClose?: (id: string) => void;
  onMissing?: () => void;
}
type HarnessCanvasView = NonNullable<ReturnType<ReturnType<typeof createCanvasViewController>['getView']>> & { visible: boolean };
export type CanvasController = Omit<ReturnType<typeof createCanvasViewController>, 'applyRender' | 'getView'> & {
  applyRender(record: unknown, evicted?: string | null): void;
  getView(): HarnessCanvasView | null;
};
export type CanvasAssetLoader = (baseUrl: string | URL) => ReturnType<typeof loadCanvasHostAssets>;
export type CanvasClientFactory = (options: CanvasClientOptions) => ReturnType<typeof createCanvasClient>;
export interface HarnessOptions {
  onStateChange?: (state: CanvasHostStateReport) => unknown;
  onOpenChange?: (canvases: unknown[]) => unknown;
}
export type UpdateListener = (update: CanvasHostUpdate) => void;
export type ResponseStream = ServerResponse;

export interface ConnectEvidence {
  [key: string]: unknown;
  url: string;
  device: string;
  browser: unknown[];
  requests: { method: string; path: string; at: number; initiator: unknown }[];
  responses: { path: string; status: number }[];
  errors: string[];
  page?: { errors?: unknown[]; rejections?: unknown[] };
  sessionPostCount?: number;
}
export interface CommandLog {
  event: string;
  decision?: string;
  latencyMs?: number;
  usageSeconds?: number;
  estUsd?: number;
}
export interface ProviderEvent {
  type: string;
  event_id?: string;
  session?: { id?: string; instructions?: string };
  reason?: string;
  delta?: string;
  start_ms?: number;
  end_ms?: number;
  offset_ms?: number;
  delegation?: { id: string; target: string };
}
export type WireEvent = ProviderEvent & { at: string; atMs: number; direction: string };
export interface CommandTrial {
  mode: string;
  phrase: string;
  expected: number | null;
  applied: boolean;
  delegated?: boolean;
  parsed?: boolean;
  isNoOp?: boolean;
  delegations?: number;
  doubleApplied?: boolean;
  receipt?: boolean;
  transcriptToApplyMs?: number | null;
  transcriptToAckMs?: number | null;
  audioEndToAckMs?: number | null;
}
export interface NegativeTrial { navigated: boolean; remoteAudioMuted: boolean }
export interface LatencySummary { count: number; min: number | null; p50: number | null; p95: number | null; max: number | null | undefined }
export interface CommandGroup {
  mode: string;
  trials: number;
  parsed: number;
  asrMisses: number;
  applied: number;
  appliedOfParsed: number;
  delegated: number;
  doubleApplied: number;
  receipts: number;
  transcriptToApplyMs: LatencySummary;
  transcriptToAckMs: LatencySummary;
  audioEndToAckMs: LatencySummary;
}
export interface LongSession {
  sessionId: string;
  closeConfirmed: boolean;
  commands: unknown[];
  commandCount: number;
  parsedCommands: number;
  appliedCommands: number;
  doubleApplied: number;
  commandOrchRequests: number;
  trailingQuestion: {
    phrase: string;
    inputText: string;
    outputText: string;
    orchRequests: number;
    answerSpoken: boolean;
    stalePendingPhrase: boolean;
    navigated: boolean;
    remoteAudioMuted: boolean;
  };
}
export interface CommandEvidence {
  [key: string]: unknown;
  live: boolean;
  freshSessionPerTrial: boolean;
  harnessSha256: string;
  origin: string;
  scope: string;
  waitMs: number;
  promptSha256: string;
  trials: CommandTrial[];
  negativeTrials: NegativeTrial[];
  longSession: LongSession | null;
  latency: unknown;
  cost: unknown;
  errors: string[];
  orchRequests: number;
  positiveOrchRequests: number;
  negativeOrchRequests: number;
  longSessionCommandOrchRequests: number;
  longSessionQuestionOrchRequests: number;
  chirps: number;
  passed: boolean;
  groups?: CommandGroup[];
}
