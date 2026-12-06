import { app, BaseWindow, BrowserWindow, dialog, globalShortcut, ipcMain, Menu, nativeImage, nativeTheme, powerMonitor, protocol, screen, session, systemPreferences, Tray, WebContentsView } from 'electron';
import type { MenuItemConstructorOptions, Session, WebContents } from 'electron';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { appearanceMetrics, defaultConfigPath, getCanvasWindowGeometry, loadConfig, mergeSettings, saveConfig, upsertCanvasWindowGeometry } from './config.ts';
import { createDevReloader, isDevReloadEnabled, loadWindowBounds, saveWindowBounds } from './dev-reload.ts';
import { escapeHtml, installSettingsSessionGuards, isAllowedUrl, isTrustedIpc, isTrustedSettingsIpc, OFFLINE_URL, SETTINGS_CSP, SETTINGS_URL } from './security.ts';
import { registerVoiceAndSettingsIpc } from './trusted-ipc.ts';
import { bootstrapVoiceWindow, createSettingsWindow } from './window-options.ts';
import { CANVAS_PARTITION } from './canvas-security.ts';
import { createCanvasClient, createCanvasManager, createCanvasViewController, MIN_PANEL_WIDTH } from './canvas-view.ts';
import { createCanvasWindowManager } from './canvas-windows.ts';
import { initialState, shortcutWarning, transition, trayState } from './state.ts';
import { createShutdown } from './shutdown.ts';
import { createAvailabilityCheck } from './availability.ts';
import { createPttController } from './ptt-controller.ts';
import { helperPath, startHelper } from './ptt-helper.ts';
import { classifyChildProcessGone, classifyPttHelperReason, classifyRenderProcessGone, createTelemetryClient } from './telemetry-client.ts';
import type {
  CanvasClient,
  CanvasManager,
  CanvasViewController,
  CanvasWindowManager,
  DesktopConfig,
  DesktopSettingsSnapshot,
  DevReloader,
  GuardIpcEvent,
  PendingCloseState,
  PttController,
  PttHelperUnavailableReason,
  SettingsAssetEntry,
  TelemetryClient,
  VoiceCapabilities,
  VoiceDesktopAppearance,
  VoiceDesktopCommandName,
  VoiceDesktopMicrophoneDevice,
  VoiceState,
  VoiceStateEvent,
} from './types.d.ts';

protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true } }]);

let window: BaseWindow | undefined;
let voiceView: WebContentsView | undefined;
let settingsWindow: BrowserWindow | null | undefined;
let settingsSession: Session | undefined;
let tray: Tray | undefined;
let config!: DesktopConfig;
let configPath = '';
let boundsPath = '';
let state: VoiceState = initialState;
let readyToQuit = false;
let pendingClose: PendingCloseState | null = null;
let availabilityTimer: ReturnType<typeof setInterval> | undefined;
let offlineLoading: Promise<void> | null = null;
let offlineHtml = '';
let settingsAssets = new Map<string, SettingsAssetEntry>();
let microphoneDevices: VoiceDesktopMicrophoneDevice[] = [];
let ptt: PttController | undefined;
let stopHelper: (() => void) | undefined;
let helperReason: PttHelperUnavailableReason | 'starting' | null = 'starting';
let helperGeneration = 0;
let lastLoggedMic: 'muted' | 'latched' | 'live' | null = null;
let pttHint = '';
let pttHintTimer: ReturnType<typeof setTimeout> | undefined;
let updatePendingNotice = '';
let devReloader: DevReloader | undefined;
let canvasController: CanvasViewController<WebContentsView> | undefined;
let canvasWindows: CanvasWindowManager<BaseWindow, WebContentsView> | undefined;
let canvasManager: CanvasManager<Session> | undefined;
let canvasClient: CanvasClient | undefined;
let telemetryClient: TelemetryClient | undefined;
let saveQueue: Promise<unknown> = Promise.resolve();

function contents(): WebContents | null { return window && !window.isDestroyed() && voiceView ? voiceView.webContents : null; }
function settingsContents(): WebContents | null { return settingsWindow && !settingsWindow.isDestroyed() ? settingsWindow.webContents : null; }
function trusted(event: GuardIpcEvent): boolean { return isTrustedIpc(event, contents(), config.allowedOrigin); }
function trustedSettings(event: GuardIpcEvent): boolean { return isTrustedSettingsIpc(event, settingsContents()); }
function show(): void { window?.show(); window?.focus(); }
function appearance(translucency: unknown = config.appearance.translucency): VoiceDesktopAppearance { return appearanceMetrics(translucency); }
function settingsSnapshot(): DesktopSettingsSnapshot {
  return {
    appearance: { translucency: config.appearance.translucency },
    ptt: {
      modifier: config.ptt.modifier,
      holdDelayMs: config.ptt.holdDelayMs,
      doubleTapMs: config.ptt.doubleTapMs,
      maxHoldMs: config.ptt.maxHoldMs,
    },
    muteShortcut: config.muteShortcut,
    microphone: config.microphone,
    microphones: microphoneDevices,
  };
}
function applyAppearance(translucency: unknown = config.appearance.translucency): void {
  const metrics = appearance(translucency);
  const wc = contents();
  if (wc && !wc.isDestroyed() && isAllowedUrl(wc.getURL(), config.allowedOrigin)) {
    wc.send('voice:appearance', metrics);
  }
}
function send(command: VoiceDesktopCommandName, id?: string, detail: object = {}): boolean {
  const wc = contents();
  if (!wc || wc.isDestroyed() || !isAllowedUrl(wc.getURL(), config.allowedOrigin)) return false;
  wc.send('voice:command', { command, ...detail, ...(id ? { id } : {}) });
  return true;
}
function clearPttHint({ publish = true }: { publish?: boolean } = {}): void {
  clearTimeout(pttHintTimer);
  pttHintTimer = undefined;
  if (!pttHint) return;
  pttHint = '';
  if (publish) {
    renderTray();
    send('capabilities', undefined, capabilities());
  }
}
function showDisconnectedHint(): void {
  if (state.phase === 'connected' || state.quitting) return;
  pttHint = 'Connect first to use push-to-talk';
  clearTimeout(pttHintTimer);
  pttHintTimer = setTimeout(() => clearPttHint(), 4000);
  renderTray();
  send('capabilities', undefined, capabilities());
}
function isBusyForReload(): boolean {
  const snap = ptt?.snapshot();
  return state.quitting || state.phase !== 'idle' || state.latched || state.pttActive
    || snap?.held === true || snap?.active === true || snap?.latched === true;
}
function flushDevReload(): void {
  devReloader?.flush();
}
async function loadLocalAssets(): Promise<void> {
  const [rawOffline, settingsHtml, settingsCss, settingsJs] = await Promise.all([
    readFile(new URL('./offline.html', import.meta.url), 'utf8'),
    readFile(new URL('./settings.html', import.meta.url), 'utf8'),
    readFile(new URL('./settings.css', import.meta.url), 'utf8'),
    readFile(new URL('./settings.js', import.meta.url), 'utf8'),
  ]);
  offlineHtml = rawOffline.replace('{{DASHBOARD_URL}}', escapeHtml(`${config.allowedOrigin}/`));
  settingsAssets = new Map<string, SettingsAssetEntry>([
    [SETTINGS_URL, { body: settingsHtml, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': SETTINGS_CSP, 'X-Content-Type-Options': 'nosniff' } }],
    [`${SETTINGS_URL}settings.css`, { body: settingsCss, headers: { 'Content-Type': 'text/css; charset=utf-8', 'X-Content-Type-Options': 'nosniff' } }],
    [`${SETTINGS_URL}settings.js`, { body: settingsJs, headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'X-Content-Type-Options': 'nosniff' } }],
  ]);
}
function respawnPttHelper(): void {
  ptt?.handle('cancel');
  ptt?.handle('up');
  ptt?.reset();
  globalShortcut.unregisterAll();
  state = { ...state, shortcutRegistered: false };
  startPttHelper({ restarted: true });
}
async function reloadLocalWindows(): Promise<void> {
  await loadLocalAssets();
  const wc = contents();
  if (wc && !wc.isDestroyed()) wc.reloadIgnoringCache();
  const swc = settingsContents();
  if (swc && !swc.isDestroyed()) swc.reloadIgnoringCache();
  await canvasController?.reloadAssets();
  canvasWindows?.reloadAssets();
}
function relaunchForDevUpdate(): void {
  state = transition(state, { type: 'quit' }).state;
  clearPttHint({ publish: false });
  clearInterval(availabilityTimer);
  canvasController?.clearStateForShutdown();
  canvasClient?.stop();
  canvasWindows?.destroy();
  canvasController?.destroy();
  canvasManager?.destroy();
  ptt?.handle('cancel');
  ptt?.handle('up');
  ptt?.reset();
  stopHelper?.();
  globalShortcut.unregisterAll();
  if (window && !window.isDestroyed() && boundsPath) saveWindowBounds(boundsPath, window.getBounds());
  console.info('[dev-reload] relaunching after main-process change');
  app.relaunch();
  app.exit(0);
}
function dispatch(event: VoiceStateEvent): void {
  const previousPhase = state.phase;
  const next = transition(state, event);
  state = next.state;
  if (state.phase === 'connected') clearPttHint({ publish: false });
  if (previousPhase !== state.phase || event.type === 'unavailable') {
    ptt?.reset();
    if (state.phase !== 'connected') lastLoggedMic = null;
  }
  for (const command of next.commands) {
    if (command === 'toggle-mute') ptt?.toggle(state.muted);
    else send(command);
  }
  renderTray();
  if (previousPhase !== state.phase && state.phase === 'connected') send('capabilities', undefined, capabilities());
  if (state.phase === 'idle') flushDevReload();
}
function capabilities(): VoiceCapabilities {
  const fallbackWarning = helperReason === 'starting' ? '' : shortcutWarning(state, config.muteShortcut);
  const reason = state.pttAvailable ? '' : helperReason === 'starting' ? 'Option control is starting.'
    : helperReason === 'input_monitoring_required' ? 'Option control unavailable. Enable Input Monitoring for Console Desktop in System Settings, then reopen the app.'
    : 'Option helper unavailable. Rebuild or reopen Console Desktop. Fallback mute controls remain available.';
  const hint = state.phase === 'connected' ? '' : pttHint;
  return { pushToTalk: state.pttAvailable, modifier: config.ptt.modifier, muteShortcut: config.muteShortcut,
    shortcutRegistered: state.shortcutRegistered, startMuted: true,
    warning: [reason, fallbackWarning, hint, updatePendingNotice].filter(Boolean).join(' ') };
}
function reconcileFallbackShortcut(): void {
  globalShortcut.unregisterAll();
  let registered = false;
  if (!state.pttAvailable && config.muteShortcut) {
    try { registered = globalShortcut.register(config.muteShortcut, () => dispatch({ type: 'toggle-mute' })); } catch {}
  }
  dispatch({ type: 'shortcut', registered });
}
function installPttController(): void {
  ptt?.reset();
  lastLoggedMic = null;
  ptt = createPttController({ settings: config.ptt,
    isConnected: () => state.phase === 'connected' && !state.quitting,
    onDisconnectedHold: showDisconnectedHint,
    applyMicState: target => {
      state = { ...state, latched: target.latched };
      const mode = target.muted ? 'muted' : target.latched ? 'latched' : 'live';
      if ((state.phase === 'connected' || lastLoggedMic !== null) && mode !== lastLoggedMic) {
        lastLoggedMic = mode;
        console.info(`[ptt] state ${mode}`);
      }
      if (state.phase === 'connected') send('set-mic', undefined, target);
      renderTray();
      if (!target.pttActive && !target.latched) flushDevReload();
    },
  });
}
function startPttHelper({ restarted = false }: { restarted?: boolean } = {}): void {
  const generation = ++helperGeneration;
  stopHelper?.();
  helperReason = 'starting';
  state = { ...state, pttAvailable: false };
  console.info(`[ptt] helper ${restarted ? 'restarted' : 'spawned'} modifier=${config.ptt.modifier} maxHoldMs=${config.ptt.maxHoldMs}`);
  stopHelper = startHelper({
    filename: helperPath({ isPackaged: app.isPackaged, resourcesPath: process.resourcesPath, appPath: app.getAppPath() }),
    modifier: config.ptt.modifier, maxHoldMs: config.ptt.maxHoldMs,
    onEvent: event => { if (generation === helperGeneration && state.pttAvailable && !state.quitting) ptt?.handle(event.type); },
    onStderr: token => { if (generation === helperGeneration) console.warn(`[ptt-helper] ${token}`); },
    onStatus: status => {
      if (generation !== helperGeneration) return;
      if (status.available) {
        console.info('[ptt] helper ready');
      } else {
        const exitDetail = Number.isInteger(status.exitCode) ? ` exitCode=${status.exitCode}` : '';
        console.warn(`[ptt] helper unavailable reason=${status.reason}${exitDetail}`);
        const errorClass = classifyPttHelperReason(status.reason);
        if (errorClass) void telemetryClient?.report(errorClass);
      }
      helperReason = status.reason;
      state = { ...state, pttAvailable: status.available };
      if (!status.available) ptt?.reset();
      reconcileFallbackShortcut();
      send('capabilities', undefined, capabilities());
    },
  });
}
function applyLiveConfig(previous: DesktopConfig, next: DesktopConfig): void {
  config = next;
  applyAppearance(config.appearance.translucency);
  if (previous.microphone.deviceId !== next.microphone.deviceId) send('microphone', undefined, next.microphone);
  const pttChanged = previous.ptt.modifier !== next.ptt.modifier
    || previous.ptt.holdDelayMs !== next.ptt.holdDelayMs
    || previous.ptt.doubleTapMs !== next.ptt.doubleTapMs
    || previous.ptt.maxHoldMs !== next.ptt.maxHoldMs;
  const helperChanged = previous.ptt.modifier !== next.ptt.modifier
    || previous.ptt.maxHoldMs !== next.ptt.maxHoldMs;
  const shortcutChanged = previous.muteShortcut !== next.muteShortcut;
  if (pttChanged) installPttController();
  if (helperChanged) {
    globalShortcut.unregisterAll();
    state = { ...state, shortcutRegistered: false };
    startPttHelper({ restarted: true });
  } else if (shortcutChanged) {
    reconcileFallbackShortcut();
  }
  if (pttChanged || shortcutChanged) {
    send('capabilities', undefined, capabilities());
    renderTray();
  }
}
function openSettings(): void {
  if (state.quitting || !settingsSession) return;
  send('refresh-microphones', undefined);
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    settingsWindow.show();
    settingsWindow.focus();
    return;
  }
  settingsWindow = createSettingsWindow({
    BrowserWindowClass: BrowserWindow,
    settingsSession,
    preload: fileURLToPath(new URL('./settings-preload.cjs', import.meta.url)),
    settingsUrl: SETTINGS_URL,
    onClosed: () => {
      settingsWindow = null;
      if (!state.quitting) applyAppearance(config.appearance.translucency);
    },
  });
}
function renderTray(): void {
  if (!tray) return;
  const label = trayState(state);
  const icon = label === 'Latched' ? 'latched' : label === 'Live Mic' ? 'live' : label === 'Muted' ? 'muted' : 'off';
  const image = nativeImage.createFromPath(fileURLToPath(new URL(`../assets/mic-${icon}Template.png`, import.meta.url)));
  image.setTemplateImage(true);
  tray.setImage(image);
  const warning = capabilities().warning;
  tray.setTitle(label === 'Disconnected' ? 'Off' : label);
  tray.setToolTip(`Console Voice · ${label}${warning ? ` · ${warning}` : ''}`);
  const menuItems: MenuItemConstructorOptions[] = [
    { label: `Console Voice · ${label}${state.quitting ? ' · Quitting…' : ''}`, enabled: false },
    ...(warning ? [{ label: warning, enabled: false }] : []),
    { type: 'separator' },
    { label: window?.isVisible() ? 'Hide' : 'Show', click: () => { window?.isVisible() ? window.hide() : show(); } },
    { label: 'Open dashboard / Connect…', enabled: state.phase === 'idle' && !state.quitting, click: () => { show(); void loadDashboard(); } },
    { label: 'Disconnect', enabled: state.phase !== 'idle' && !state.quitting, click: () => dispatch({ type: 'disconnect' }) },
    { label: state.muted ? 'Unmute Mic' : 'Mute Mic', enabled: state.phase === 'connected' && !state.quitting,
      click: () => dispatch({ type: 'toggle-mute' }) },
    { type: 'separator' },
    { label: 'Settings…', enabled: !state.quitting, click: openSettings },
    { type: 'separator' },
    { label: 'Quit Console Desktop', click: () => app.quit() },
  ];
  tray.setContextMenu(Menu.buildFromTemplate(menuItems));
}
async function offline(): Promise<void> {
  const wc = contents();
  if (state.quitting || !wc) return;
  dispatch({ type: 'unavailable' });
  if (!offlineLoading) offlineLoading = wc.loadURL(OFFLINE_URL).catch(() => {}).finally(() => { offlineLoading = null; });
  await offlineLoading;
}
async function loadDashboard(): Promise<void> {
  if (state.quitting || state.phase !== 'idle') return;
  const url = `${config.allowedOrigin}/`;
  if (!isAllowedUrl(url, config.allowedOrigin)) throw new Error('Invalid dashboard destination');
  try {
    const wc = contents();
    if (!wc) throw new Error('Missing voice contents');
    await wc.loadURL(url);
  } catch {
    await offline();
  }
}
async function requestMicrophone(): Promise<boolean> {
  const status = systemPreferences.getMediaAccessStatus('microphone');
  const granted = status === 'granted' || (status === 'not-determined' && await systemPreferences.askForMediaAccess('microphone'));
  if (!granted) void telemetryClient?.report('mic_os_permission_denied');
  return granted;
}

function requestClose(): Promise<boolean> {
  if (pendingClose) return pendingClose.promise;
  if (state.phase === 'idle') return Promise.resolve(true);
  const id = randomUUID();
  let resolve!: (confirmed: boolean) => void;
  const acknowledgement = new Promise<boolean>(done => { resolve = done; });
  const promise = createShutdown({ disconnect: () => acknowledgement })().finally(() => {
    if (pendingClose?.id === id) pendingClose = null;
  });
  pendingClose = { id, resolve, promise };
  if (!send('disconnect', id)) resolve(false);
  return promise;
}
const shutdown = createShutdown({ disconnect: () => {
  state = transition(state, { type: 'quit' }).state;
  devReloader?.stop();
  canvasController?.clearStateForShutdown();
  canvasClient?.stop();
  canvasWindows?.destroy();
  canvasController?.destroy();
  canvasManager?.destroy();
  clearPttHint({ publish: false });
  ptt?.reset();
  stopHelper?.();
  if (window && !window.isDestroyed() && boundsPath) saveWindowBounds(boundsPath, window.getBounds());
  if (settingsWindow && !settingsWindow.isDestroyed()) settingsWindow.close();
  clearInterval(availabilityTimer);
  renderTray();
  return requestClose();
} });

app.on('before-quit', event => {
  if (readyToQuit || !window) return;
  event.preventDefault();
  void shutdown().then(confirmed => {
    if (!confirmed) console.warn('Voice closure unconfirmed after bounded shutdown.');
    pendingClose = null;
    readyToQuit = true;
    app.quit();
  });
});
app.on('will-quit', () => { devReloader?.stop(); canvasClient?.stop(); canvasWindows?.destroy(); canvasController?.destroy(); canvasManager?.destroy(); clearTimeout(pttHintTimer); clearInterval(availabilityTimer); stopHelper?.(); globalShortcut.unregisterAll(); });
app.on('activate', () => { if (window) show(); });

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => { if (window) show(); });
  app.whenReady().then(async () => {
    if (process.platform !== 'darwin') throw new Error('Console Desktop M1 requires macOS.');
    nativeTheme.themeSource = 'dark';
    configPath = defaultConfigPath();
    config = loadConfig(configPath);
    boundsPath = join(app.getPath('userData'), 'window-bounds.json');
    const savedBounds = loadWindowBounds(boundsPath);
    await loadLocalAssets();
    const voiceSession = session.fromPartition('persist:voice');
    telemetryClient = createTelemetryClient({
      origin: config.allowedOrigin,
      fetchImpl: (url, init) => voiceSession.fetch(url, init),
      onWarn: message => console.warn(message),
    });
    app.on('child-process-gone', (_event, details) => {
      const errorClass = classifyChildProcessGone(details);
      if (errorClass) void telemetryClient?.report(errorClass);
    });
    voiceSession.protocol.handle('app', request => request.url === OFFLINE_URL
      ? new Response(offlineHtml, { headers: { 'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'" } })
      : new Response('Not found', { status: 404 }));
    settingsSession = session.fromPartition('settings');
    installSettingsSessionGuards(settingsSession);
    settingsSession.protocol.handle('app', request => {
      const asset = settingsAssets.get(request.url);
      return asset ? new Response(asset.body, { headers: asset.headers }) : new Response('Not found', { status: 404 });
    });
    await bootstrapVoiceWindow({
      BaseWindowClass: BaseWindow,
      WebContentsViewClass: WebContentsView,
      savedBounds,
      voiceSession,
      preload: fileURLToPath(new URL('./preload.cjs', import.meta.url)),
      allowedOrigin: config.allowedOrigin,
      requestMicrophone,
      onDidFinishLoad: () => { applyAppearance(config.appearance.translucency); },
      afterGuards: async ({ window: createdWindow, voiceView: createdVoiceView }) => {
        window = createdWindow;
        voiceView = createdVoiceView;
        const wc = createdVoiceView.webContents;
        applyAppearance(config.appearance.translucency);
        createdWindow.on('close', event => { if (!readyToQuit) { event.preventDefault(); createdWindow.hide(); renderTray(); } });
        wc.on('did-navigate', () => {
          pendingClose?.resolve(false);
          dispatch({ type: 'unavailable' });
        });
        wc.on('render-process-gone', (_event, details) => {
          const errorClass = classifyRenderProcessGone(details);
          if (errorClass) void telemetryClient?.report(errorClass);
          pendingClose?.resolve(false);
          void offline();
        });
        wc.on('did-fail-load', (_event, code, _description, url, isMainFrame) => {
          if (isMainFrame && code !== -3 && isAllowedUrl(url, config.allowedOrigin)) void offline();
        });
        registerVoiceAndSettingsIpc({
          ipcMain,
          isTrustedVoice: trusted,
          isTrustedSettings: trustedSettings,
          getCapabilities: capabilities,
          getAppearance: appearance,
          getMicrophone: () => config.microphone,
          onMicrophones: devices => {
            microphoneDevices = devices;
            const swc = settingsContents();
            if (swc && !swc.isDestroyed()) swc.send('settings:microphones', devices);
          },
          onState: value => dispatch({ type: 'report', value }),
          onClientEvent: value => { void telemetryClient?.reportFromRenderer(value); },
          onCommandResult: value => {
            if (!pendingClose || !value || value.id !== pendingClose.id) return;
            pendingClose.resolve(value.confirmed === true);
          },
          loadSettings: settingsSnapshot,
          previewAppearance: translucency => applyAppearance(translucency),
          saveSettings: patch => {
            const job = saveQueue.then(() => {
              const previous = config;
              const next = mergeSettings(previous, patch);
              saveConfig(configPath, next);
              applyLiveConfig(previous, next);
              return settingsSnapshot();
            });
            saveQueue = job.catch(() => {});
            return job;
          },
        });
        const refreshApplicationMenu = (): void => {
          if (state.quitting) return;
          const activeAttachedId = canvasController?.getSnapshot().activeId || null;
          const focusedDetachedId = canvasWindows?.getFocusedCanvasId() || null;
          const detachedItems: MenuItemConstructorOptions[] = (canvasWindows?.getDetachedWindows() || []).map(item => ({
            label: item.title,
            click: () => { canvasWindows?.focus(item.id); },
          }));
          const appMenu: MenuItemConstructorOptions[] = [
            { label: 'Console Desktop', submenu: [
              { role: 'about' }, { type: 'separator' },
              { label: 'Settings…', accelerator: 'CommandOrControl+,', click: openSettings },
              { type: 'separator' }, { role: 'hide' }, { role: 'quit' },
            ] },
            { role: 'editMenu' },
            ...(!app.isPackaged ? [{ label: 'View', submenu: [{ label: 'Toggle Developer Tools', click: () => contents()?.toggleDevTools() }] }] : []),
            { label: 'Canvas', submenu: [
              { label: 'Detach Canvas', enabled: Boolean(activeAttachedId), click: () => {
                const id = canvasController?.getSnapshot().activeId;
                if (id) void canvasWindows?.detach(id);
              } },
              { label: 'Reattach Canvas', enabled: Boolean(focusedDetachedId), click: () => {
                const id = canvasWindows?.getFocusedCanvasId();
                if (id) void canvasWindows?.reattach(id, { revealMain: true });
              } },
            ] },
            { label: 'Window', submenu: [
              { label: 'Show Console Voice', click: show },
              { role: 'minimize' },
              { role: 'close' },
              ...(detachedItems.length ? [{ type: 'separator' as const }, ...detachedItems] : []),
            ] },
          ];
          Menu.setApplicationMenu(Menu.buildFromTemplate(appMenu));
        };
        refreshApplicationMenu();
        createdWindow.on('focus', refreshApplicationMenu);
        createdWindow.on('blur', refreshApplicationMenu);
        tray = new Tray(nativeImage.createFromPath(fileURLToPath(new URL('../assets/mic-offTemplate.png', import.meta.url))));
        installPttController();
        startPttHelper();
        if (isDevReloadEnabled({ config, argv: process.argv, isPackaged: app.isPackaged })) {
          console.info('[dev-reload] enabled');
          devReloader = createDevReloader({
            appDir: app.getAppPath(),
            isBusy: isBusyForReload,
            onRelaunch: relaunchForDevUpdate,
            onReload: reloadLocalWindows,
            onRespawnHelper: respawnPttHelper,
            onDeferred: deferred => {
              updatePendingNotice = deferred ? 'Update ready, applies after the call.' : '';
              renderTray();
              send('capabilities', undefined, capabilities());
            },
            onLog: entry => console.info(`[dev-reload] ${entry}`),
          });
        }
        const checkAvailability = createAvailabilityCheck({
          shouldCheck: () => {
            const current = contents();
            return !state.quitting && !!current && isAllowedUrl(current.getURL(), config.allowedOrigin);
          },
          check: async () => {
            const response = await voiceSession.fetch(`${config.allowedOrigin}/api/health`, { redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(3000) });
            const health = response.ok ? await response.json() as { ok?: unknown } : null;
            return health?.ok === true;
          },
          disconnect: requestClose, offline,
        });
        availabilityTimer = setInterval(() => { void checkAvailability().catch(() => {}); }, 5000);
        const canvasSession = session.fromPartition(CANVAS_PARTITION);
        const manager = createCanvasManager({ canvasSession, ipcMain });
        canvasManager = manager;
        const controller = createCanvasViewController({
          manager,
          parentWindow: createdWindow,
          canvasSession,
          WebContentsViewClass: WebContentsView,
          voiceView: createdVoiceView,
          screen,
          panelWidth: config.canvas.restoreWidth ?? config.canvas.panelWidth,
          fullScreen: config.canvas.fullScreen,
          onPanelWidthChange: (panelWidth, fullScreen) => {
            const job = saveQueue.then(() => {
              config = saveConfig(configPath, {
                ...config,
                canvas: {
                  ...(config.canvas.windowGeometry ? { windowGeometry: config.canvas.windowGeometry } : {}),
                  panelWidth: Math.max(MIN_PANEL_WIDTH, panelWidth),
                  fullScreen,
                },
              });
            });
            saveQueue = job.catch(() => console.warn('[canvas] Could not save panel width.'));
          },
          onStateChange: nextState => (canvasClient ? canvasClient.reportState(nextState) : true),
          onOpenChange: () => {
            if (canvasClient) void canvasClient.reportOpenCanvases(manager.getOpenCanvases());
            refreshApplicationMenu();
          },
          preloadPath: fileURLToPath(new URL('./preload-canvas.cjs', import.meta.url)),
          ipcMain,
          getAppMetrics: () => app.getAppMetrics(),
          onLog: entry => console.warn(`[canvas] ${entry}`),
          onClientEvent: errorClass => { void telemetryClient?.report(errorClass); },
        });
        canvasController = controller;
        await controller.init();
        canvasWindows = createCanvasWindowManager({
          manager,
          parentWindow: createdWindow,
          BaseWindowClass: BaseWindow,
          WebContentsViewClass: WebContentsView,
          screen,
          powerMonitor,
          preloadPath: fileURLToPath(new URL('./preload-canvas.cjs', import.meta.url)),
          getSavedGeometry: id => getCanvasWindowGeometry(config.canvas.windowGeometry, { origin: config.allowedOrigin, canvasId: id }),
          onSaveGeometry: entry => {
            const persist = (): void => {
              const windowGeometry = upsertCanvasWindowGeometry(config.canvas.windowGeometry, {
                origin: config.allowedOrigin,
                canvasId: entry.id,
                bounds: entry.bounds,
                displayId: entry.displayId,
                maximized: entry.maximized,
              });
              config = saveConfig(configPath, { ...config, canvas: { ...config.canvas, windowGeometry } });
            };
            if (state.quitting) {
              try { persist(); } catch { console.warn('[canvas] Could not save window geometry.'); }
              return;
            }
            const job = saveQueue.then(persist);
            saveQueue = job.catch(() => console.warn('[canvas] Could not save window geometry.'));
          },
          onWindowsChange: refreshApplicationMenu,
          onRevealAttached: id => controller.revealCanvas(id),
          onLog: entry => console.warn(`[canvas] ${entry}`),
          onClientEvent: errorClass => { void telemetryClient?.report(errorClass); },
        });
        manager.setActionSubmitter(({ canvasId, body }) => (canvasClient
          ? canvasClient.submitAction(canvasId, body)
          : Promise.resolve({ ok: false, status: 'unavailable', canvasId, reason: 'spool_unavailable' })));
        const client = createCanvasClient({
          origin: config.allowedOrigin,
          fetchImpl: (...args) => voiceSession.fetch(...args),
          onSnapshot: (list, statuses) => manager.applySnapshot(list, statuses),
          getOpenCanvases: () => manager.getOpenCanvases(),
          onRender: (canvas, evicted) => manager.applyRender(canvas, evicted),
          onSetData: payload => manager.applySetData(payload),
          onActionStatus: payload => manager.applyActionStatus(payload),
          onNavigate: payload => {
            const result = controller.applyNavigate(payload);
            if (!result.ok && result.error === 'canvas_not_open') {
              void client.reportOpenCanvases(manager.getOpenCanvases(), { force: true });
            }
          },
          onDismiss: payload => manager.applyDismiss(payload),
          onChirp: () => send('chirp'),
          onClose: id => manager.applyClose(id),
          onMissing: () => manager.applyMissing(),
          onError: () => { void telemetryClient?.report('canvas_sse_error'); },
        });
        canvasClient = client;
        client.start();
      },
      loadInitialPage: () => loadDashboard(),
    });
  }).catch((error: unknown) => {
    void telemetryClient?.report('app_start_failed');
    dialog.showErrorBox('Console Desktop could not start', error instanceof Error ? error.message : String(error));
    readyToQuit = true;
    app.quit();
  });
}
