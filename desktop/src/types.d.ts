import type { ChildProcess, SpawnOptions } from 'node:child_process';
import type { WatchOptions } from 'node:fs';

export type VoicePhase = 'idle' | 'connecting' | 'connected' | 'closing';
export type UserAction = 'toggle-mute';
export type VoiceCommand = 'toggle-mute' | 'disconnect';
export type TrayState = 'Disconnected' | 'Muted' | 'Latched' | 'Live Mic';

export interface VoiceState {
  readonly phase: VoicePhase;
  readonly muted: boolean;
  readonly pttActive: boolean;
  readonly shortcutRegistered: boolean;
  readonly quitting: boolean;
  readonly latched: boolean;
  readonly pttAvailable: boolean;
}

export interface VoiceReport {
  phase: VoicePhase;
  muted: boolean;
  pttActive: boolean;
  userAction?: UserAction;
}

export type VoiceStateEvent =
  | { type: 'report'; value: unknown }
  | { type: 'toggle-mute' }
  | { type: 'disconnect' }
  | { type: 'shortcut'; registered?: boolean }
  | { type: 'unavailable' }
  | { type: 'quit' }
  | { type: string };

export interface VoiceTransitionResult {
  state: VoiceState;
  commands: VoiceCommand[];
}

export type PttModifier = 'left' | 'right' | 'either';
export type PttHelperEventType = 'down' | 'up' | 'cancel';
export type PttHelperStderrToken =
  | 'invalid_args'
  | 'input_monitoring_denied'
  | 'tap_create_failed'
  | 'tap_disabled_timeout'
  | 'tap_disabled_user_input'
  | 'permission_revoked';

export type PttHelperUnavailableReason =
  | 'helper_stopped'
  | 'helper_timeout'
  | 'helper_unavailable'
  | 'input_monitoring_required';

export interface PttState {
  held: boolean;
  blocked: boolean;
  active: boolean;
  latched: boolean;
  downAt: number | null;
  lastTapAt: number | null;
}

export interface PttMicState {
  muted: boolean;
  pttActive: boolean;
  latched: boolean;
}

export interface PttTimingSettings {
  holdDelayMs: number;
  doubleTapMs: number;
  maxHoldMs: number;
}

export type PttEvent =
  | { type: 'reset'; now: number }
  | { type: 'cancel'; now: number }
  | { type: 'toggle-latch'; now: number; muted?: boolean }
  | { type: 'down'; now: number }
  | { type: 'tick'; now: number }
  | { type: 'up'; now: number };

export interface PttHelperPathOptions {
  isPackaged: boolean;
  resourcesPath?: string;
  appPath?: string;
}

export interface PttHelperStatus {
  available: boolean;
  reason: PttHelperUnavailableReason | null;
  exitCode: number | null;
}

export interface PttHelperEvent {
  type: PttHelperEventType;
}

export interface PttHelperStream {
  setEncoding(encoding: BufferEncoding): unknown;
  on(event: 'data', listener: (chunk: string) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  once(event: 'error' | 'end' | 'close', listener: () => void): unknown;
}

export interface PttHelperWritable {
  on(event: 'error', listener: (error: Error) => void): unknown;
  end(): unknown;
}

export interface PttHelperProcess {
  stdout: PttHelperStream;
  stderr?: PttHelperStream | null;
  stdin: PttHelperWritable;
  once(event: 'error', listener: (error: Error) => void): unknown;
  once(event: 'exit', listener: (code: number | null) => void): unknown;
  kill(signal?: NodeJS.Signals | number): unknown;
}

export type TimerHandle = ReturnType<typeof setTimeout> | number | undefined;
export type SetTimerFn = (fn: () => void, ms: number) => TimerHandle;
export type ClearTimerFn = (timer: TimerHandle) => void;

export interface StartHelperOptions {
  filename: string;
  modifier: PttModifier;
  maxHoldMs: number;
  onEvent: (event: PttHelperEvent) => void;
  onStatus: (status: PttHelperStatus) => void;
  onStderr?: (token: PttHelperStderrToken) => void;
  spawnImpl?: (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess | PttHelperProcess;
  setTimer?: SetTimerFn;
  clearTimer?: ClearTimerFn;
}

export interface AvailabilityCheckOptions {
  shouldCheck: () => boolean;
  check: () => Promise<boolean> | boolean;
  disconnect: () => Promise<unknown> | unknown;
  offline: () => Promise<unknown> | unknown;
}

export interface ShutdownOptions {
  disconnect: () => Promise<unknown> | unknown;
  timeoutMs?: number;
  setTimer?: SetTimerFn;
  clearTimer?: ClearTimerFn;
}

export interface RectBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface NormalizePanelWidthOptions {
  snap?: boolean;
}

export interface PanelLayoutInput {
  width: number;
  height: number;
  openCount: number;
  detachedCount?: number;
  collapsed: boolean;
  panelWidth?: number;
}

export interface PanelLayout {
  canvasVisible: boolean;
  voiceBounds: RectBounds;
  canvasBounds: RectBounds;
  dimmed: boolean;
}

export interface CanvasLayoutParentWindow {
  isDestroyed?: () => boolean;
  isMinimized?: () => boolean;
  getContentBounds(): { width: number; height: number };
}

export interface CanvasWindowLayoutUpdate {
  openCount: number;
  detachedCount?: number;
  collapsed: boolean;
  panelWidth?: number;
}

export interface CanvasWindowLayoutOptions {
  parentWindow: CanvasLayoutParentWindow;
  applyLayout: (layout: PanelLayout) => void;
}

export interface CanvasWindowLayout {
  update(options: CanvasWindowLayoutUpdate): void;
}

export type CanvasInteractionType = 'chess.move';
export type CanvasInteractionMode = 'single_pending';
export type ChessPromotion = null | 'q' | 'r' | 'b' | 'n';
export type CanvasActionStatusValue =
  | 'pending'
  | 'queued'
  | 'delivered'
  | 'uncertain'
  | 'applied'
  | 'superseded'
  | 'expired'
  | 'canceled'
  | 'rejected'
  | 'unavailable';

export interface CanvasInteractionsMeta {
  readonly enabled: true;
  readonly allowedTypes: readonly CanvasInteractionType[];
  readonly mode: CanvasInteractionMode;
}

export interface CanvasInteractionEvent {
  readonly v: 1;
  readonly type: CanvasInteractionType;
  readonly eventId: string;
  readonly gameId: string;
  readonly ply: number;
  readonly baseDataRevision: number;
  readonly from: string;
  readonly to: string;
  readonly promotion: ChessPromotion;
}

export interface CanvasInteractionMeta {
  readonly htmlRevision?: number;
  readonly instanceId?: string;
}

export interface CanvasActionStatus {
  readonly canvasId: string;
  readonly status: CanvasActionStatusValue;
  readonly actionId?: string;
  readonly instanceId?: string;
  readonly eventId?: string;
  readonly reason?: string;
}

export interface ParsedCanvasFrameUrl {
  id: string;
  rev: number | null;
}

export interface GuardFrame {
  origin?: string;
  url?: string;
  frameTreeNodeId?: number;
}

export interface GuardWebContentsLike {
  id: number;
  mainFrame: GuardFrame | null;
  getURL(): string;
  isDestroyed(): boolean;
}

export interface GuardIpcEvent {
  sender?: GuardWebContentsLike | null;
  senderFrame?: GuardFrame | null;
}

export interface PermissionCheckDetails {
  mediaType?: string;
  isMainFrame?: boolean;
}

export interface PermissionRequestDetails {
  requestingUrl?: string;
  mediaTypes?: string[];
  isMainFrame?: boolean;
}

export interface AudioPermissionInput {
  permission: string;
  origin: string | null;
  mediaTypes?: string[];
  isMainFrame?: boolean;
  trustedContents: boolean;
}

export interface PreventableEvent {
  preventDefault(): void;
}

export interface NavigationGuardEvent extends PreventableEvent {
  url?: string;
}

export interface FrameNavigationGuardEvent extends NavigationGuardEvent {
  isMainFrame?: boolean;
  initiator?: unknown;
  frame?: GuardFrame | null;
}

export interface HeadersReceivedDetails {
  url: string;
  responseHeaders?: Record<string, string[]>;
}

export interface BeforeRequestDetails {
  url?: string;
  webContentsId?: number;
}

export interface GuardWebContents extends GuardWebContentsLike {
  on(event: 'will-navigate' | 'will-redirect' | 'will-frame-navigate', listener: (event: NavigationGuardEvent) => void): unknown;
  on(event: 'will-attach-webview', listener: (event: PreventableEvent) => void): unknown;
  setWindowOpenHandler(handler: (details: { url: string }) => { action: 'deny' }): unknown;
}

export interface CanvasGuardWebContents extends GuardWebContentsLike {
  setWebRTCIPHandlingPolicy?: (policy: 'disable_non_proxied_udp') => void;
  setWindowOpenHandler(handler: (details: { url: string }) => { action: 'deny' }): unknown;
  on(event: 'will-attach-webview' | 'will-redirect', listener: (event: PreventableEvent) => void): unknown;
  on(event: 'will-navigate', listener: (event: NavigationGuardEvent) => void): unknown;
  on(event: 'will-frame-navigate', listener: (event: FrameNavigationGuardEvent) => void): unknown;
}

export interface GuardSession {
  setPermissionCheckHandler(
    handler: (
      webContents: GuardWebContentsLike | null,
      permission: string,
      origin: string,
      details: PermissionCheckDetails,
    ) => boolean,
  ): void;
  setPermissionRequestHandler(
    handler: (
      webContents: GuardWebContentsLike,
      permission: string,
      callback: (granted: boolean) => void,
      details: PermissionRequestDetails,
    ) => void,
  ): void;
  setDisplayMediaRequestHandler(handler: (request: unknown, callback: (streams: Record<string, never>) => void) => void): void;
  webRequest: {
    onHeadersReceived(
      listener: (details: HeadersReceivedDetails, callback: (response: { responseHeaders?: Record<string, string[]> }) => void) => void,
    ): void;
  };
  on(event: 'will-download', listener: (event: PreventableEvent) => void): unknown;
}

export interface SettingsGuardSession {
  setPermissionCheckHandler(handler: () => boolean): void;
  setPermissionRequestHandler(handler: (webContents: unknown, permission: string, callback: (granted: boolean) => void) => void): void;
  setDisplayMediaRequestHandler(handler: (request: unknown, callback: (streams: Record<string, never>) => void) => void): void;
  on(event: 'will-download', listener: (event: PreventableEvent) => void): unknown;
}

export interface CanvasProxyConfig {
  readonly mode: 'fixed_servers';
  readonly proxyRules: string;
  readonly proxyBypassRules: string;
}

export interface CanvasGuardSession extends SettingsGuardSession {
  webRequest: {
    onBeforeRequest(
      listener: (details: BeforeRequestDetails, callback: (response: { cancel: boolean }) => void) => void,
    ): void;
  };
  setWebRTCIPHandlingPolicy?: (policy: 'disable_non_proxied_udp') => void;
  setProxy(config: CanvasProxyConfig): Promise<void> | void;
}

export interface CanvasSessionGuardOptions {
  allowRequest?: (details: BeforeRequestDetails) => boolean;
}

export interface CanvasViewGuardOptions {
  hasCanvasId?: (id: string) => boolean;
}

export interface CanvasBindNode {
  getAttribute?: (name: string) => string | null;
  dataset?: { bind?: string };
  textContent: string | null;
}

export interface CanvasBindRoot {
  querySelectorAll: (selector: string) => Iterable<CanvasBindNode>;
}

export interface CanvasBindWindow {
  dispatchEvent?: (event: unknown) => boolean;
  CustomEvent?: new (type: string, init?: { detail?: unknown }) => unknown;
}

export type DevReloadAction = 'relaunch' | 'reload' | 'respawn-helper';
export type DevReloadLogEntry = DevReloadAction | 'deferred';

export interface DevReloadConfig {
  devReload?: boolean;
}

export interface DevReloadEnabledOptions {
  config?: DevReloadConfig | null;
  argv?: readonly string[];
  isPackaged?: boolean;
}

export interface DevReloadWatcher {
  close?: () => void;
  on?: (event: string, listener: (...args: unknown[]) => void) => unknown;
}

export type WatchImpl = (
  filename: string,
  options: WatchOptions,
  listener: (eventType: string, filename: string | Buffer | null) => void,
) => DevReloadWatcher;

export interface CreateDevReloaderOptions {
  appDir: string;
  watchImpl?: WatchImpl;
  existsImpl?: (path: string) => boolean;
  debounceMs?: number;
  isBusy: () => boolean;
  onRelaunch: () => Promise<unknown> | unknown;
  onReload: () => Promise<unknown> | unknown;
  onRespawnHelper: () => Promise<unknown> | unknown;
  onDeferred?: (deferred: boolean) => void;
  onLog?: (entry: DevReloadLogEntry) => void;
  setTimer?: SetTimerFn;
  clearTimer?: ClearTimerFn;
}

export interface DevReloader {
  readonly recordChange: (relativePath: string) => DevReloadAction | null;
  readonly flush: () => boolean;
  stop(): void;
}
