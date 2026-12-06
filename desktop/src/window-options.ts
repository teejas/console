import { installGuards, installSettingsWindowGuards, SETTINGS_URL } from './security.ts';
import type {
  BootstrapVoiceWindowOptions,
  CreateSettingsWindowOptions,
  GuardSession,
  MainWindowOptions,
  RectBounds,
  SettingsWindowLike,
  SettingsWindowOptions,
  VoiceViewLike,
  VoiceViewOptions,
  VoiceWindowLike,
} from './types.d.ts';

const WINDOW_STYLE = Object.freeze({
  transparent: true as const,
  backgroundColor: '#00000000' as const,
  titleBarStyle: 'hiddenInset' as const,
});

export function createMainWindowOptions(savedBounds: RectBounds | null = null): MainWindowOptions {
  return {
    width: savedBounds?.width ?? 1100,
    height: savedBounds?.height ?? 800,
    ...(savedBounds ? { x: savedBounds.x, y: savedBounds.y } : {}),
    title: 'Console Voice',
    ...WINDOW_STYLE,
  };
}

export function createVoiceViewOptions<TSession>({ session, preload }: { session: TSession; preload: string }): VoiceViewOptions<TSession> {
  return {
    webPreferences: {
      session,
      preload,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      backgroundThrottling: false,
    },
  };
}

export function createSettingsWindowOptions<TSession>({ session, preload }: { session: TSession; preload: string }): SettingsWindowOptions<TSession> {
  return {
    width: 540,
    height: 660,
    minWidth: 440,
    minHeight: 520,
    title: 'Console Desktop Settings',
    ...WINDOW_STYLE,
    webPreferences: {
      session,
      preload,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
    },
  };
}

export function createSettingsWindow<TSession, TWindow extends SettingsWindowLike = SettingsWindowLike>({
  BrowserWindowClass,
  settingsSession,
  preload,
  settingsUrl = SETTINGS_URL,
  installWindowGuards = installSettingsWindowGuards,
  onClosed = () => {},
}: CreateSettingsWindowOptions<TSession, TWindow>): TWindow {
  const settingsWindow = new BrowserWindowClass(createSettingsWindowOptions({ session: settingsSession, preload }));
  installWindowGuards(settingsWindow.webContents);
  settingsWindow.on('closed', onClosed);
  void settingsWindow.loadURL(settingsUrl).catch(() => {});
  return settingsWindow;
}

export async function bootstrapVoiceWindow<
  TSession extends GuardSession = GuardSession,
  TWindow extends VoiceWindowLike = VoiceWindowLike,
  TView extends VoiceViewLike = VoiceViewLike,
>({
  BaseWindowClass,
  WebContentsViewClass,
  savedBounds = null,
  voiceSession,
  preload,
  allowedOrigin,
  requestMicrophone,
  installGuardsImpl = installGuards,
  onDidFinishLoad = () => {},
  afterGuards = async _ctx => {},
  loadInitialPage,
}: BootstrapVoiceWindowOptions<TSession, TWindow, TView>): Promise<{ window: TWindow; voiceView: TView }> {
  const window = new BaseWindowClass(createMainWindowOptions(savedBounds));
  const voiceView = new WebContentsViewClass(createVoiceViewOptions({ session: voiceSession, preload }));
  voiceView.setBackgroundColor('#00000000');
  window.contentView.addChildView(voiceView);
  window.on('closed', () => {
    if (!voiceView.webContents.isDestroyed()) voiceView.webContents.close();
  });
  installGuardsImpl(voiceSession, voiceView.webContents, allowedOrigin, requestMicrophone);
  voiceView.webContents.on('did-finish-load', onDidFinishLoad);
  await afterGuards({ window, voiceView });
  await loadInitialPage({ window, voiceView });
  return { window, voiceView };
}
