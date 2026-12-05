import { installGuards, installSettingsWindowGuards, SETTINGS_URL } from './security.ts';

const WINDOW_STYLE = Object.freeze({
  transparent: true,
  backgroundColor: '#00000000',
  titleBarStyle: 'hiddenInset',
});

export function createMainWindowOptions(savedBounds = null) {
  return {
    width: savedBounds?.width ?? 1100,
    height: savedBounds?.height ?? 800,
    ...(savedBounds ? { x: savedBounds.x, y: savedBounds.y } : {}),
    title: 'Console Voice',
    ...WINDOW_STYLE,
  };
}

export function createVoiceViewOptions({ session, preload }) {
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

export function createSettingsWindowOptions({ session, preload }) {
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

export function createSettingsWindow({
  BrowserWindowClass,
  settingsSession,
  preload,
  settingsUrl = SETTINGS_URL,
  installWindowGuards = installSettingsWindowGuards,
  onClosed = () => {},
}) {
  const settingsWindow = new BrowserWindowClass(createSettingsWindowOptions({ session: settingsSession, preload }));
  installWindowGuards(settingsWindow.webContents);
  settingsWindow.on('closed', onClosed);
  void settingsWindow.loadURL(settingsUrl).catch(() => {});
  return settingsWindow;
}

export async function bootstrapVoiceWindow({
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
}) {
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
