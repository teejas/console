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
  readonly instanceId?: string | null;
}

export interface CanvasActionStatus {
  readonly canvasId: string;
  readonly status: CanvasActionStatusValue;
  readonly actionId?: string;
  readonly instanceId?: string | null;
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

export interface VoiceDesktopAppearance {
  readonly translucency: number;
  readonly bgAlpha: number;
  readonly panelAlpha: number;
  readonly bubbleAlpha: number;
  readonly controlAlpha: number;
}

export type VoiceDesktopCommandName =
  | 'toggle-mute'
  | 'disconnect'
  | 'set-mic'
  | 'capabilities'
  | 'microphone'
  | 'refresh-microphones'
  | 'chirp';

export type VoiceDesktopCommandDetail =
  | PttMicState
  | { deviceId: string }
  | { pushToTalk: boolean; warning: string };

export type VoiceDesktopCommandResult = { closed?: boolean } | void;

export interface VoiceDesktopMicrophoneDevice {
  deviceId: string;
  label: string;
}

export interface VoiceDesktopBridge {
  onCommand(
    callback: (command: VoiceDesktopCommandName, detail?: VoiceDesktopCommandDetail) => VoiceDesktopCommandResult | Promise<VoiceDesktopCommandResult>,
  ): () => void;
  reportState(value: unknown): void;
  getMicrophone(): Promise<unknown>;
  reportMicrophones(value: unknown): void;
  reportClientEvent(errorClass: unknown, sessionId?: unknown): void;
  getCapabilities(): Promise<unknown>;
  getAppearance(): Promise<VoiceDesktopAppearance | null>;
  onAppearance(callback: (appearance: VoiceDesktopAppearance) => void): () => void;
}

export interface DesktopSettingsPatch {
  appearance?: { translucency?: unknown };
  ptt?: { modifier?: unknown; holdDelayMs?: unknown; doubleTapMs?: unknown };
  microphone?: { deviceId?: unknown };
  muteShortcut?: unknown;
}

export interface DesktopSettingsSnapshot {
  appearance?: { translucency?: number };
  microphone?: { deviceId?: string };
  microphones?: readonly VoiceDesktopMicrophoneDevice[];
  ptt?: {
    modifier?: PttModifier;
    holdDelayMs?: number;
    doubleTapMs?: number;
    maxHoldMs?: number;
  };
  muteShortcut?: string | null;
}

export interface ConsoleDesktopSettingsBridge {
  load(): Promise<DesktopSettingsSnapshot>;
  save(patch: unknown): Promise<DesktopSettingsSnapshot>;
  onMicrophones?(callback: (devices: VoiceDesktopMicrophoneDevice[]) => void): () => void;
  previewAppearance(translucency: unknown): void;
}

export type CanvasHostRole = 'attached' | 'detached';

export interface CanvasMeta {
  readonly id: string;
  readonly instanceId: string | null;
  readonly revision: number;
  readonly title: string;
  readonly pinned: boolean;
  readonly htmlRevision: number;
  readonly dataRevision: number;
  readonly data: unknown;
  readonly hasManifest: boolean;
  readonly pageCount: number;
  readonly interactions: CanvasInteractionsMeta | null;
  readonly pendingActionStatus: CanvasActionStatus | null;
  readonly updatedAtMs: number;
  readonly moving: boolean;
  readonly preparing: boolean;
  readonly transferGeneration: number | null;
}

export interface CanvasDetachedMeta {
  readonly id: string;
  readonly instanceId: string | null;
  readonly title: string;
  readonly pinned: boolean;
  readonly moving: boolean;
}

export interface CanvasLayoutFields {
  readonly panelWidth: number;
  readonly windowWidth: number;
  readonly fullScreen: boolean;
  readonly dragging: boolean;
}

export interface CanvasNavigateUpdate {
  readonly type: 'navigate';
  readonly id: string;
  readonly htmlRevision: number;
  readonly page: number;
  readonly navSeq: number;
}

export interface CanvasSnapshotUpdate {
  readonly type: 'snapshot';
  readonly hostRole: CanvasHostRole;
  readonly canvases: readonly CanvasMeta[];
  readonly detached: readonly CanvasDetachedMeta[];
  readonly activeId: string | null;
  readonly selectActive?: true;
  readonly crashed?: true;
  readonly collapsed: boolean;
  readonly navigation?: CanvasNavigateUpdate;
  readonly panelWidth?: number;
  readonly windowWidth?: number;
  readonly fullScreen?: boolean;
  readonly dragging?: boolean;
}

export interface CanvasLayoutUpdate extends CanvasLayoutFields {
  readonly type: 'layout';
}

export interface CanvasDragEndedUpdate {
  readonly type: 'drag-ended';
  readonly dragId: number;
}

export interface CanvasSetDataUpdate {
  readonly type: 'set-data';
  readonly id: string;
  readonly instanceId: string | null;
  readonly revision: number;
  readonly data: unknown;
  readonly dataRevision: number;
}

export interface CanvasRecoverFrameUpdate {
  readonly type: 'recover-frame';
  readonly id: string;
}

export interface CanvasPrepareAttachUpdate {
  readonly type: 'prepare-attach';
  readonly canvas: CanvasMeta;
  readonly transferGeneration: number;
}

export interface CanvasCancelPrepareUpdate {
  readonly type: 'cancel-prepare';
  readonly id: string;
  readonly transferGeneration: number;
}

export interface CanvasActionStatusUpdate extends CanvasActionStatus {
  readonly type: 'action-status';
}

export type CanvasHostUpdate =
  | CanvasSnapshotUpdate
  | CanvasLayoutUpdate
  | CanvasDragEndedUpdate
  | CanvasNavigateUpdate
  | CanvasSetDataUpdate
  | CanvasRecoverFrameUpdate
  | CanvasPrepareAttachUpdate
  | CanvasCancelPrepareUpdate
  | CanvasActionStatusUpdate;

export interface CanvasInteractionReceipt {
  readonly ok: boolean;
  readonly status: CanvasActionStatusValue;
  readonly canvasId?: string;
  readonly actionId?: string;
  readonly instanceId?: string;
  readonly eventId?: string;
  readonly reason?: string;
}

export interface CanvasPanelWidthOptions {
  dragId?: number;
  dragging?: boolean;
  toggleFullScreen?: boolean;
}

export interface CanvasTransferReadyPayload {
  id: string;
  instanceId: string | null;
  htmlRevision: number;
  transferGeneration: number;
}

export interface CanvasHostStateReport {
  id: string | null;
  htmlRevision: number | null;
  page: number | null;
  navSeq: number | null;
  autoNarrate: boolean;
}

export interface ConsoleCanvasHostBridge {
  getSnapshot(): Promise<CanvasSnapshotUpdate | null>;
  onCanvasUpdate(callback: (update: CanvasHostUpdate) => void): () => void;
  setCollapsed(collapsed: boolean): void;
  setPanelWidth(width: number, options?: CanvasPanelWidthOptions): void;
  togglePin(id: string): void;
  closeCanvas(id: string): void;
  detachCanvas?(id: string): void;
  reattachCanvas?(id: string): void;
  focusCanvas?(id: string): void;
  retryCanvas?(id: string): void;
  submitInteraction?(event: CanvasInteractionEvent, meta?: CanvasInteractionMeta | null): Promise<CanvasInteractionReceipt>;
  reportTransferReady?(payload: CanvasTransferReadyPayload): void;
  reportState?(state: CanvasHostStateReport): void;
}

export interface CanvasHostDragState {
  id: number;
  pointerId: number;
  x: number;
  width: number;
  requestedWidth: number;
}

export interface CanvasHostInteractionBucket {
  tokens: number;
  lastRefillMs: number;
}

export interface CanvasHostFrameEntry {
  id: string;
  instanceId: string | null;
  htmlRevision: number;
  dataRevision: number;
  transferGeneration?: number;
  loaded: boolean;
  moving: boolean;
  preparing: boolean;
  reportedTransferGeneration?: number | null;
  lastActionStatusKey?: string | null;
  interactionBucket?: CanvasHostInteractionBucket;
  inFlightInteractions?: number;
  iframe: HTMLIFrameElement;
}

export interface CanvasHostPendingNavigation {
  readonly type: 'navigate';
  readonly id: string;
  readonly htmlRevision: number;
  readonly page: number;
  readonly navSeq: number;
  sent: boolean;
}

export interface CanvasWindowGeometryEntry {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly displayId: number | null;
  readonly maximized: boolean;
  readonly updatedAtMs: number;
}

export type CanvasWindowGeometryMap = Readonly<Record<string, CanvasWindowGeometryEntry>>;

export interface DesktopPttConfig {
  readonly modifier: PttModifier;
  readonly holdDelayMs: number;
  readonly doubleTapMs: number;
  readonly maxHoldMs: number;
}

export interface DesktopAppearanceConfig {
  readonly translucency: number;
}

export interface DesktopMicrophoneConfig {
  readonly deviceId: string;
}

export interface DesktopCanvasConfig {
  readonly panelWidth: number;
  readonly fullScreen?: boolean;
  readonly restoreWidth?: number;
  readonly windowGeometry?: CanvasWindowGeometryMap;
}

export interface DesktopConfig {
  readonly allowedOrigin: string;
  readonly muteShortcut: string | null;
  readonly ptt: DesktopPttConfig;
  readonly appearance: DesktopAppearanceConfig;
  readonly devReload: boolean;
  readonly canvas: DesktopCanvasConfig;
  readonly microphone: DesktopMicrophoneConfig;
}

export interface SaveConfigOptions {
  uid?: number;
}

export interface GetCanvasWindowGeometryOptions {
  origin?: string;
  canvasId?: string;
  now?: number;
}

export interface UpsertCanvasWindowGeometryOptions {
  origin?: string;
  canvasId?: string;
  bounds?: RectBounds | null;
  displayId?: number | null;
  maximized?: boolean;
  now?: number;
}

export interface PttControllerOptions {
  settings: PttTimingSettings;
  isConnected: () => boolean;
  applyMicState: (state: PttMicState) => void;
  onDisconnectedHold?: () => void;
  now?: () => number;
  setTimer?: SetTimerFn;
  clearTimer?: ClearTimerFn;
}

export interface PttController {
  readonly handle: (type: PttHelperEventType) => void;
  readonly toggle: (muted?: boolean) => void;
  readonly reset: () => void;
  readonly snapshot: () => PttState;
}

export interface IpcMainLike {
  handle(channel: string, listener: (event: GuardIpcEvent, ...args: unknown[]) => unknown): unknown;
  on(channel: string, listener: (event: GuardIpcEvent, ...args: unknown[]) => void): unknown;
  removeHandler?: (channel: string) => unknown;
  removeListener?: (channel: string, listener: (event: GuardIpcEvent, ...args: unknown[]) => void) => unknown;
}

export interface TrustedIpcRegistrar {
  readonly handle: (channel: string, handler: (event: GuardIpcEvent, ...args: unknown[]) => unknown) => void;
  readonly on: (channel: string, handler: (event: GuardIpcEvent, ...args: unknown[]) => void) => void;
}

export interface VoiceCommandResultPayload {
  id?: unknown;
  confirmed?: unknown;
}

export interface RegisterVoiceAndSettingsIpcOptions {
  ipcMain: IpcMainLike;
  isTrustedVoice: (event: GuardIpcEvent) => boolean;
  isTrustedSettings: (event: GuardIpcEvent) => boolean;
  getCapabilities: () => unknown;
  getAppearance: () => unknown;
  getMicrophone: () => unknown;
  onMicrophones: (devices: VoiceDesktopMicrophoneDevice[]) => void;
  onState: (value: unknown) => void;
  onClientEvent: (value: unknown) => void;
  onCommandResult: (value: VoiceCommandResultPayload | null | undefined) => void;
  loadSettings: () => unknown;
  previewAppearance: (translucency: number) => void;
  saveSettings: (patch: unknown) => unknown;
}

export interface MainWindowOptions {
  width: number;
  height: number;
  x?: number;
  y?: number;
  title: string;
  readonly transparent: true;
  readonly backgroundColor: '#00000000';
  readonly titleBarStyle: 'hiddenInset';
}

export interface VoiceViewWebPreferences<TSession = unknown> {
  session: TSession;
  preload: string;
  contextIsolation: true;
  sandbox: true;
  nodeIntegration: false;
  webSecurity: true;
  allowRunningInsecureContent: false;
  webviewTag: false;
  backgroundThrottling: false;
}

export interface VoiceViewOptions<TSession = unknown> {
  webPreferences: VoiceViewWebPreferences<TSession>;
}

export interface SettingsWindowWebPreferences<TSession = unknown> {
  session: TSession;
  preload: string;
  contextIsolation: true;
  sandbox: true;
  nodeIntegration: false;
  webSecurity: true;
  allowRunningInsecureContent: false;
  webviewTag: false;
}

export interface SettingsWindowOptions<TSession = unknown> {
  width: number;
  height: number;
  minWidth: number;
  minHeight: number;
  title: string;
  readonly transparent: true;
  readonly backgroundColor: '#00000000';
  readonly titleBarStyle: 'hiddenInset';
  webPreferences: SettingsWindowWebPreferences<TSession>;
}

export interface SettingsWindowLike {
  webContents: GuardWebContents;
  on(event: 'closed', listener: () => void): unknown;
  loadURL(url: string): Promise<unknown>;
}

export interface CreateSettingsWindowOptions<TSession = unknown, TWindow extends SettingsWindowLike = SettingsWindowLike> {
  BrowserWindowClass: new (options: SettingsWindowOptions<TSession>) => TWindow;
  settingsSession: TSession;
  preload: string;
  settingsUrl?: string;
  installWindowGuards?: (webContents: GuardWebContents) => void;
  onClosed?: () => void;
}

export interface VoiceWindowWebContentsLike extends GuardWebContents {
  close(): void;
  on(event: 'did-finish-load', listener: () => void): unknown;
  on(event: 'will-navigate' | 'will-redirect' | 'will-frame-navigate', listener: (event: NavigationGuardEvent) => void): unknown;
  on(event: 'will-attach-webview', listener: (event: PreventableEvent) => void): unknown;
}

export interface VoiceWindowLike {
  contentView: { addChildView(view: unknown): void };
  on(event: 'closed', listener: () => void): unknown;
}

export interface VoiceViewLike {
  webContents: VoiceWindowWebContentsLike;
  setBackgroundColor(color: string): void;
}

export interface BootstrapVoiceWindowOptions<
  TSession extends GuardSession = GuardSession,
  TWindow extends VoiceWindowLike = VoiceWindowLike,
  TView extends VoiceViewLike = VoiceViewLike,
> {
  BaseWindowClass: new (options: MainWindowOptions) => TWindow;
  WebContentsViewClass: new (options: VoiceViewOptions<TSession>) => TView;
  savedBounds?: RectBounds | null;
  voiceSession: TSession;
  preload: string;
  allowedOrigin: string;
  requestMicrophone: () => Promise<boolean> | boolean;
  installGuardsImpl?: (
    voiceSession: TSession,
    webContents: GuardWebContents | null,
    allowedOrigin: string,
    requestMicrophone: () => Promise<boolean> | boolean,
  ) => void;
  onDidFinishLoad?: () => void;
  afterGuards?: (ctx: { window: TWindow; voiceView: TView }) => Promise<unknown> | unknown;
  loadInitialPage: (ctx: { window: TWindow; voiceView: TView }) => Promise<unknown> | unknown;
}

export interface CanvasSseEvent {
  event: string;
  data: string;
}

export interface CanvasSseParser {
  push(chunk: string): void;
  end(): void;
}

export interface CanvasHostAssetEntry {
  body: string;
  headers: Record<string, string>;
}

export interface CanvasRecord {
  id: string;
  instanceId: string | null;
  revision: number;
  title: string;
  html: string;
  data: unknown;
  pinned: boolean;
  htmlRevision: number;
  dataRevision: number;
  hasManifest: boolean;
  pageCount: number;
  interactions: CanvasInteractionsMeta | null;
  createdAtMs: number;
  updatedAtMs: number;
  expiresAtMs: number;
}

export interface CanvasVisibleRecord extends CanvasRecord {
  moving: boolean;
  pendingActionStatus: CanvasActionStatus | null;
}

export interface CanvasSnapshotItem extends Omit<CanvasRecord, 'html'> {
  moving: boolean;
  pendingActionStatus: CanvasActionStatus | null;
  preparing?: boolean;
  transferGeneration?: number | null;
}

export type CanvasTransferDirection = 'detach' | 'reattach';

export interface CanvasTransferState {
  generation: number;
  direction: CanvasTransferDirection;
  targetHostId: number | null;
  targetGeneration: number | null;
  instanceId: string | null;
  htmlRevision: number;
  revealMain: boolean;
  phase: 'preparing';
}

export interface CanvasPresentation {
  canvasId: string;
  instanceId: string | null;
  placement: CanvasHostRole;
  ownerHostId: number | null;
  ownerGeneration: number | null;
  placementGeneration: number;
  transfer: CanvasTransferState | null;
}

export type CanvasNarrationTarget =
  | { kind: 'attached' }
  | { kind: 'detached'; id: string };

export interface CanvasValidatedState extends CanvasHostStateReport {
  record: CanvasRecord | null;
}

export interface CanvasOpenEntry {
  id: string;
  htmlRevision: number;
}

export interface CanvasSubframeLike extends GuardFrame {
  osProcessId?: number;
  isDestroyed?: () => boolean;
}

export interface CanvasMainFrameLike extends GuardFrame {
  frames?: readonly CanvasSubframeLike[];
}

export interface CanvasHostWebContents extends CanvasGuardWebContents {
  mainFrame: CanvasMainFrameLike | null;
  send(channel: string, payload: unknown): void;
  loadURL(url: string): Promise<unknown> | unknown;
  close?: () => void;
  reloadIgnoringCache?: () => void;
  on(event: 'will-attach-webview' | 'will-redirect', listener: (event: PreventableEvent) => void): unknown;
  on(event: 'will-navigate', listener: (event: NavigationGuardEvent) => void): unknown;
  on(event: 'will-frame-navigate', listener: (event: FrameNavigationGuardEvent) => void): unknown;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface CanvasSessionLike extends CanvasGuardSession {
  protocol: {
    handle(scheme: string, handler: (request: { url: string }) => Response | Promise<Response>): void;
    unhandle?: (scheme: string) => void;
  };
}

export interface CanvasHostHandlers {
  snapshot: (event: GuardIpcEvent) => unknown;
  collapse?: (event: GuardIpcEvent, payload: unknown) => void;
  resize?: (event: GuardIpcEvent, payload: unknown) => void;
  pin?: (event: GuardIpcEvent, payload: unknown) => void;
  close?: (event: GuardIpcEvent, payload: unknown) => void;
  state?: (event: GuardIpcEvent, payload: unknown) => void;
  getActiveCanvasId?: () => string | null;
}

export interface CanvasRegisteredHost {
  contents: CanvasHostWebContents;
  handlers: CanvasHostHandlers;
  role: CanvasHostRole | 'host';
  canvasId: string | null;
  generation: number;
  frameBlocked?: boolean;
}

export interface CanvasPlacementHandlers {
  detach?: (host: CanvasRegisteredHost, payload: unknown) => void;
  reattach?: (host: CanvasRegisteredHost, payload: unknown) => void;
  focus?: (host: CanvasRegisteredHost, payload: unknown) => void;
  retry?: (host: CanvasRegisteredHost, payload: unknown) => void;
  'transfer-ready'?: (host: CanvasRegisteredHost, payload: unknown) => void;
  prepareFailed?: (host: CanvasRegisteredHost, id: string, reason: string) => void;
}

export interface CanvasActionSubmitBody {
  action: 'send_to_orch';
  htmlRevision: number;
  nonce: string;
  payload: CanvasInteractionEvent & { instanceId: string };
}

export interface CanvasActionSubmitResult {
  ok?: boolean;
  status?: CanvasActionStatusValue | string;
  canvasId?: string;
  actionId?: string;
  instanceId?: string;
  eventId?: string;
  reason?: string;
}

export interface CanvasNavigatePayload {
  id: string;
  htmlRevision: number;
  page: number;
  navSeq: number;
}

export type CanvasManagerChange =
  | { type: 'snapshot' }
  | { type: 'render'; record: CanvasRecord; prev: CanvasRecord | undefined; evictedId: string | null; abortedTransfer: CanvasTransferState | null }
  | { type: 'set-data'; record: CanvasRecord }
  | { type: 'action-status'; status: CanvasActionStatus }
  | { type: 'close'; id: string }
  | { type: 'missing' }
  | { type: 'pin'; id: string }
  | { type: 'host'; role: 'attached'; hostId: number; generation: number }
  | { type: 'host-removed'; role: CanvasHostRole | 'host'; hostId: number; generation: number; canvasId: string | null }
  | { type: 'transfer-start'; id: string; transfer: CanvasTransferState }
  | { type: 'transfer-commit'; id: string; direction: CanvasTransferDirection; revealMain: boolean; record: CanvasRecord }
  | { type: 'transfer-rollback'; id: string; direction: CanvasTransferDirection; reason: string };

export interface CanvasCommitTransferResult {
  ok: boolean;
  reason?: string;
  direction?: CanvasTransferDirection;
  revealMain?: boolean;
  record?: CanvasRecord;
}

export interface CanvasManager<TSession extends CanvasSessionLike = CanvasSessionLike> {
  getSession(): TSession;
  getRecord(id: string): CanvasRecord | undefined;
  isOwner(contents: CanvasHostWebContents | null | undefined, id: string): boolean;
  isTransferTarget(contents: CanvasHostWebContents | null | undefined, id: string, rev?: number | null): boolean;
  canLoadFrame(contents: CanvasHostWebContents | null | undefined, id: string, rev?: number | null): boolean;
  getHostGeneration(contents: CanvasHostWebContents | null | undefined): number | null;
  getAttachedHost(): { contents: CanvasHostWebContents; generation: number } | null;
  getPresentation(id: string): CanvasPresentation | null;
  getActionStatus(id: string): CanvasActionStatus | null;
  visibleCanvases(contents?: CanvasHostWebContents | null): CanvasVisibleRecord[];
  detachedCanvases(): CanvasDetachedMeta[];
  getOpenCanvases(): CanvasOpenEntry[];
  subscribe(listener: (change: CanvasManagerChange) => void): () => boolean;
  setPlacementHandlers(handlers: CanvasPlacementHandlers | null): void;
  setDetachedNavigateHandler(handler: ((payload: CanvasNavigatePayload) => boolean) | null): void;
  setActionSubmitter(submitter: ((req: { canvasId: string; body: CanvasActionSubmitBody }) => Promise<CanvasActionSubmitResult> | CanvasActionSubmitResult) | null): void;
  routeDetachedNavigate(payload: CanvasNavigatePayload): boolean;
  setStateObserver(observer: ((state: CanvasHostStateReport, options?: { force?: boolean }) => void) | null): void;
  getCachedPage(record: CanvasRecord | null | undefined): number | null;
  getNarrationTarget(): CanvasNarrationTarget | null;
  getNarrationState(): CanvasHostStateReport;
  reportAttachedWindow(options?: { visible?: boolean; focused?: boolean }): void;
  reportAttachedState(options?: {
    eligible?: boolean;
    activeId?: string | null;
    page?: number | null;
    navSeq?: number | null;
    autoNarrate?: boolean;
    fromStateIpc?: boolean;
    force?: boolean;
  }): void;
  reportDetachedState(id: string, options?: {
    eligible?: boolean;
    focused?: boolean;
    page?: number | null;
    navSeq?: number | null;
    autoNarrate?: boolean;
    fromStateIpc?: boolean;
    force?: boolean;
  }): void;
  notifyPrepareFailed(contents: CanvasHostWebContents | null | undefined, id: string, reason: string): void;
  attachDirect(id: string, options?: { revealMain?: boolean }): boolean;
  rebindDetachedHost(id: string, contents: CanvasHostWebContents | null | undefined, options?: { frameBlocked?: boolean }): boolean;
  setHostFrameBlocked(contents: CanvasHostWebContents | null | undefined, blocked: boolean): boolean;
  beginTransfer(id: string, options?: {
    direction?: CanvasTransferDirection | '';
    targetHostId?: number | null;
    targetGeneration?: number | null;
    revealMain?: boolean;
  }): CanvasTransferState | null;
  setTransferTarget(id: string, generation: number, target: { targetHostId: number | null; targetGeneration: number | null }): boolean;
  commitTransfer(id: string, generation: number): CanvasCommitTransferResult;
  rollbackTransfer(id: string, generation: number, reason?: string): boolean;
  registerHost(contents: CanvasHostWebContents, handlers: CanvasHostHandlers, options?: { role?: CanvasHostRole | 'host'; canvasId?: string | null }): () => void;
  init(): Promise<void>;
  applySnapshot(list: unknown, snapshotActionStatuses?: unknown): void;
  applyRender(raw: unknown, evictedId?: string | null): void;
  applySetData(payload: unknown): void;
  applyActionStatus(raw: unknown): void;
  applyClose(id: string): void;
  applyMissing(): void;
  applyDismiss(payload: unknown): boolean;
  dismiss(id: string): void;
  togglePin(id: string): void;
  reloadAssets(): Promise<void>;
  destroy(): void;
}

export interface CanvasFetchInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  redirect?: 'error';
  cache?: 'no-store';
  signal?: AbortSignal;
}

export interface CanvasFetchResponseLike {
  ok: boolean;
  status: number;
  body?: ReadableStream<Uint8Array> | (AsyncIterable<Uint8Array | string> & { cancel?: () => Promise<unknown> }) | null;
  json?: () => Promise<unknown>;
}

export type CanvasFetchLike = (input: string, init?: CanvasFetchInit) => Promise<CanvasFetchResponseLike>;

export interface CanvasClientOptions<TTimer = TimerHandle> {
  origin: string;
  fetchImpl?: CanvasFetchLike;
  onSnapshot?: (list: unknown[], actionStatuses: unknown[] | null) => void;
  getOpenCanvases?: (() => CanvasOpenEntry[]) | null;
  onRender?: (canvas: unknown, evicted: string | null) => void;
  onSetData?: (payload: Record<string, unknown>) => void;
  onNavigate?: (navigation: unknown) => void;
  onDismiss?: (payload: Record<string, unknown>) => void;
  onChirp?: () => void;
  onActionStatus?: (status: unknown) => void;
  onClose?: (id: string) => void;
  onMissing?: () => void;
  onError?: (error: unknown) => void;
  retryBaseMs?: number;
  retryMaxMs?: number;
  missingRetryMs?: number;
  setTimer?: (fn: () => void, ms: number) => TTimer;
  clearTimer?: (timer: TTimer | undefined) => void;
}

export interface CanvasClient {
  readonly start: () => void;
  readonly stop: () => void;
  readonly reportOpenCanvases: (canvases: CanvasOpenEntry[], options?: { force?: boolean }) => Promise<boolean>;
  readonly reportState: (state: CanvasHostStateReport) => Promise<boolean>;
  readonly submitAction: (canvasId: string, body: unknown) => Promise<CanvasInteractionReceipt>;
}

export interface CanvasContentViewLike {
  addChildView?(view: unknown): void;
  removeChildView?(view: unknown): void;
}

export interface CanvasParentWindowLike extends CanvasLayoutParentWindow {
  contentView: CanvasContentViewLike;
  getBounds?: () => RectBounds;
  isVisible?: () => boolean;
  restore?: () => void;
  show?: () => void;
  focus?: () => void;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  removeListener(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface CanvasVoiceViewLike {
  webContents: {
    isDestroyed(): boolean;
    insertCSS(css: string): Promise<string>;
    removeInsertedCSS(key: string): Promise<void>;
    on(event: string, listener: (...args: unknown[]) => void): unknown;
    removeListener(event: string, listener: (...args: unknown[]) => void): unknown;
  };
  setBounds(bounds: RectBounds): void;
}

export interface CanvasWebContentsViewLike {
  webContents: CanvasHostWebContents;
  setBackgroundColor?: (color: string) => void;
  setBounds(bounds: RectBounds): void;
  setVisible(visible: boolean): void;
}

export interface DisplayLike {
  id?: number;
  workArea?: RectBounds;
}

export interface ScreenLike {
  getAllDisplays?: () => DisplayLike[];
  getDisplayMatching?: (bounds: RectBounds) => DisplayLike | null | undefined;
  getPrimaryDisplay?: () => DisplayLike | null | undefined;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  removeListener(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface PowerMonitorLike {
  on?(event: 'resume', listener: () => void): unknown;
  removeListener?(event: 'resume', listener: () => void): unknown;
}

export interface DetachedPreferredGeometry {
  x: number;
  y: number;
  width: number;
  height: number;
  displayId: number | null;
  maximized: boolean;
}

export interface DetachedInitialBounds {
  x?: number;
  y?: number;
  width: number;
  height: number;
  displayId?: number | null;
  maximized?: boolean;
  preferred?: DetachedPreferredGeometry;
}

export interface DetachedWindowOptions {
  width: number;
  height: number;
  x?: number;
  y?: number;
  minWidth: number;
  minHeight: number;
  title: string;
  show: boolean;
  backgroundColor: string;
  titleBarStyle: 'hiddenInset';
}

export interface DetachedWindowLike {
  contentView?: CanvasContentViewLike;
  isDestroyed?: () => boolean;
  isMinimized?: () => boolean;
  isVisible?: () => boolean;
  isFocused?: () => boolean;
  isMaximized?: () => boolean;
  isFullScreen?: () => boolean;
  isSimpleFullScreen?: () => boolean;
  getContentBounds?: () => { width: number; height: number };
  getBounds?: () => RectBounds;
  getNormalBounds?: () => RectBounds;
  setBounds?: (bounds: RectBounds) => void;
  setTitle?: (title: string) => void;
  maximize?: () => void;
  unmaximize?: () => void;
  restore?: () => void;
  show?: () => void;
  focus?: () => void;
  close?: () => void;
  on?(event: string, listener: (...args: unknown[]) => void): unknown;
  removeListener?(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface CanvasTransferResult {
  ok: boolean;
  status: string;
  reason?: string;
}

export interface CanvasSavedGeometryPayload {
  id: string;
  bounds: RectBounds;
  displayId: number | null;
  maximized: boolean;
}

export interface CanvasDetachedWindowSummary {
  id: string;
  title: string;
  focused: boolean;
}

export interface CanvasManagerOptions<TSession extends CanvasSessionLike = CanvasSessionLike> {
  canvasSession: TSession;
  ipcMain: IpcMainLike;
  loadHostAssets?: () => Promise<Map<string, CanvasHostAssetEntry>>;
}

export interface CanvasWebContentsViewOptions<TSession extends CanvasSessionLike = CanvasSessionLike> {
  webPreferences: {
    session: TSession;
    preload: string;
    contextIsolation: true;
    sandbox: true;
    nodeIntegration: false;
    webSecurity: true;
    allowRunningInsecureContent: false;
    webviewTag: false;
  };
}

export type CanvasWebContentsViewConstructor<
  TView extends CanvasWebContentsViewLike = CanvasWebContentsViewLike,
  TSession extends CanvasSessionLike = CanvasSessionLike,
> = new (options: CanvasWebContentsViewOptions<TSession>) => TView;

export interface CanvasControllerSnapshot {
  readonly type: 'snapshot';
  readonly hostRole: CanvasHostRole;
  readonly canvases: readonly CanvasSnapshotItem[];
  readonly detached: readonly CanvasDetachedMeta[];
  readonly activeId: string | null;
  readonly selectActive?: true;
  readonly crashed?: boolean;
  readonly collapsed: boolean;
  readonly panelWidth: number;
  readonly preferredWidth: number;
  readonly fullScreen: boolean;
  readonly windowWidth: number;
  readonly dragging: boolean;
  readonly navigation?: CanvasNavigateUpdate;
}

export type CanvasNavigateResult =
  | { ok: true; placement: CanvasHostRole }
  | { ok: false; error: 'invalid_navigation' | 'canvas_not_open' };

export type IntervalHandle = ReturnType<typeof setInterval> | number | undefined;
export type SetIntervalFn = (fn: () => void, ms: number) => IntervalHandle;
export type ClearIntervalFn = (timer: IntervalHandle) => void;

export interface CanvasViewControllerOptions<
  TTimer = TimerHandle,
  TView extends CanvasWebContentsViewLike = CanvasWebContentsViewLike,
  TSession extends CanvasSessionLike = CanvasSessionLike,
> {
  parentWindow: CanvasParentWindowLike;
  manager?: CanvasManager<TSession> | null;
  canvasSession?: TSession;
  WebContentsViewClass: CanvasWebContentsViewConstructor<TView, TSession>;
  voiceView: CanvasVoiceViewLike;
  screen: ScreenLike;
  panelWidth?: number;
  fullScreen?: boolean;
  onPanelWidthChange?: (width: number, fullScreen: boolean) => void;
  onStateChange?: (state: CanvasHostStateReport) => unknown;
  onOpenChange?: (canvases: CanvasOpenEntry[]) => unknown;
  stateRetryBaseMs?: number;
  stateRetryMaxMs?: number;
  maxStateRetries?: number;
  preloadPath: string;
  ipcMain?: IpcMainLike;
  loadHostAssets?: () => Promise<Map<string, CanvasHostAssetEntry>>;
  getAppMetrics?: (() => ReadonlyArray<{ pid?: number } | null | undefined>) | null;
  subframePollMs?: number;
  onLog?: (entry: string) => void;
  onClientEvent?: (errorClass: string) => void;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => TTimer;
  clearTimer?: (timer: TTimer | undefined) => void;
  setIntervalImpl?: SetIntervalFn;
  clearIntervalImpl?: ClearIntervalFn;
}

export interface CanvasViewController<TView extends CanvasWebContentsViewLike = CanvasWebContentsViewLike> {
  init(): Promise<void>;
  applySnapshot: CanvasManager['applySnapshot'];
  applyRender: CanvasManager['applyRender'];
  applyNavigate(payload: unknown): CanvasNavigateResult;
  applySetData: CanvasManager['applySetData'];
  applyDismiss: CanvasManager['applyDismiss'];
  applyClose: CanvasManager['applyClose'];
  applyMissing: CanvasManager['applyMissing'];
  reloadAssets(): Promise<void>;
  checkSubframeHealth(): boolean;
  clearStateForShutdown(): void;
  revealCanvas(id: string): boolean;
  getView(): TView | null;
  getVoiceView(): CanvasVoiceViewLike;
  getSnapshot(): CanvasControllerSnapshot;
  getOpenCanvases(): CanvasOpenEntry[];
  destroy(): void;
}

export interface CanvasWindowManagerOptions<
  TTimer = TimerHandle,
  TWindow extends DetachedWindowLike = DetachedWindowLike,
  TView extends CanvasWebContentsViewLike = CanvasWebContentsViewLike,
  TSession extends CanvasSessionLike = CanvasSessionLike,
> {
  manager: CanvasManager<TSession>;
  parentWindow?: DetachedWindowLike | null;
  BaseWindowClass?: new (options: DetachedWindowOptions) => TWindow;
  WebContentsViewClass: CanvasWebContentsViewConstructor<TView, TSession>;
  screen?: ScreenLike | null;
  powerMonitor?: PowerMonitorLike | null;
  preloadPath: string;
  transferTimeoutMs?: number;
  crashWindowMs?: number;
  maxCrashRecoveries?: number;
  geometrySaveDebounceMs?: number;
  getSavedGeometry?: ((id: string) => CanvasWindowGeometryEntry | DetachedPreferredGeometry | null) | null;
  onSaveGeometry?: ((entry: CanvasSavedGeometryPayload) => void) | null;
  onWindowsChange?: (() => void) | null;
  createWindow?: ((options: DetachedWindowOptions) => TWindow) | null;
  onRevealAttached?: ((id: string) => void) | null;
  onLog?: (entry: string) => void;
  onClientEvent?: (errorClass: string) => void;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => TTimer;
  clearTimer?: (timer: TTimer | undefined) => void;
}

export interface CanvasDetachedShellInfo<
  TWindow extends DetachedWindowLike = DetachedWindowLike,
  TView extends CanvasWebContentsViewLike = CanvasWebContentsViewLike,
> {
  canvasId: string;
  window: TWindow;
  view: TView | null;
  committed: boolean;
  crashedFallback: boolean;
  preferredGeometry: DetachedPreferredGeometry | null;
}

export interface CanvasWindowManager<
  TWindow extends DetachedWindowLike = DetachedWindowLike,
  TView extends CanvasWebContentsViewLike = CanvasWebContentsViewLike,
> {
  readonly detach: (id: string) => Promise<CanvasTransferResult>;
  readonly reattach: (id: string, options?: { revealMain?: boolean }) => Promise<CanvasTransferResult>;
  readonly focus: (id: string) => boolean;
  readonly reconcileDisplayBounds: () => number;
  readonly getDetachedIds: () => string[];
  readonly getDetachedWindows: () => CanvasDetachedWindowSummary[];
  readonly getShell: (id: string) => CanvasDetachedShellInfo<TWindow, TView> | null;
  readonly getFocusedCanvasId: () => string | null;
  readonly reloadAssets: () => void;
  readonly destroy: () => void;
}

export interface ChildProcessGoneDetails {
  serviceName?: string;
  name?: string;
  reason?: string;
}

export interface RenderProcessGoneDetails {
  reason?: string;
}

export interface TelemetryClientOptions {
  origin: string;
  fetchImpl: CanvasFetchLike;
  timeoutMs?: number;
  onWarn?: (message: string) => void;
}

export interface TelemetryClient {
  readonly report: (errorClass: string, sessionId?: string | null) => Promise<boolean>;
  readonly reportFromRenderer: (payload: unknown) => Promise<boolean>;
}

export interface PendingCloseState {
  id: string;
  resolve: (confirmed: boolean) => void;
  promise: Promise<boolean>;
}

export interface SettingsAssetEntry {
  body: string;
  headers: Record<string, string>;
}

export interface VoiceCapabilities {
  pushToTalk: boolean;
  modifier: PttModifier;
  muteShortcut: string | null;
  shortcutRegistered: boolean;
  startMuted: boolean;
  warning: string;
}

declare global {
  interface Window {
    consoleVoiceDesktop?: VoiceDesktopBridge;
    consoleDesktopSettings?: ConsoleDesktopSettingsBridge;
    consoleCanvasHost?: ConsoleCanvasHostBridge;
  }
}
