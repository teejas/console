import { app, BaseWindow, WebContentsView, ipcMain, powerMonitor, protocol, session, screen } from 'electron';
import type { Session, WebContentsViewConstructorOptions } from 'electron';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getCanvasWindowGeometry, loadConfig, saveConfig, upsertCanvasWindowGeometry } from '../src/config.ts';
import { createCanvasClient, createCanvasManager, createCanvasViewController, loadCanvasHostAssets } from '../src/canvas-view.ts';
import { createCanvasWindowManager, resolveTargetDisplay } from '../src/canvas-windows.ts';
import { CANVAS_PARTITION } from '../src/canvas-security.ts';
import type {
  CanvasClient,
  CanvasManager,
  CanvasViewController,
  CanvasWindowManager,
  DesktopConfig,
  DisplayLike,
  RectBounds,
  ScreenLike,
} from '../src/types.d.ts';

export interface CanvasE2eFixture {
  manager: CanvasManager<Session>;
  controller: CanvasViewController<WebContentsView>;
  windows: CanvasWindowManager<BaseWindow, WebContentsView> | null;
  mainWindow: BaseWindow;
  snapshots: number;
  dataEvents: number;
  failNextDetachedLoad: boolean;
  logs: string[];
  getConfig: () => DesktopConfig;
  setDisplays: (list: DisplayLike[]) => void;
  removeDisplay: (id: number) => void;
}

declare global {
  var canvasFixture: CanvasE2eFixture | undefined;
}

if (process.env.PORT !== '4799' || !process.env.VOICE_STATE_DIR || !process.env.CANVAS_FIXTURE_USER_DATA) {
  throw new Error('Dedicated canvas fixture configuration required');
}
app.setPath('userData', process.env.CANVAS_FIXTURE_USER_DATA);
protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true } }]);

const origin = 'http://127.0.0.1:4799';
const configPath = join(process.env.CANVAS_FIXTURE_USER_DATA, 'fixture-config.json');
let config: DesktopConfig = existsSync(configPath) ? loadConfig(configPath) : saveConfig(configPath, { allowedOrigin: origin });

app.whenReady().then(async () => {
  let overrideDisplays: DisplayLike[] | null = null;
  const fixtureScreen: ScreenLike & EventEmitter = Object.assign(new EventEmitter(), {
    getAllDisplays: (): DisplayLike[] => overrideDisplays || screen.getAllDisplays(),
    getPrimaryDisplay: (): DisplayLike | null | undefined => (overrideDisplays ? overrideDisplays[0] : screen.getPrimaryDisplay()),
    getDisplayMatching: (bounds: RectBounds): DisplayLike | null | undefined => (overrideDisplays
      ? resolveTargetDisplay({ screen: fixtureScreen, bounds })
      : screen.getDisplayMatching(bounds)),
  });
  screen.on('display-removed', (...args: unknown[]) => { fixtureScreen.emit('display-removed', ...args); });
  screen.on('display-metrics-changed', (...args: unknown[]) => { fixtureScreen.emit('display-metrics-changed', ...args); });
  screen.on('display-added', (...args: unknown[]) => { fixtureScreen.emit('display-added', ...args); });

  const window = new BaseWindow({ width: 1100, height: 800, show: false });
  const voiceView = new WebContentsView({ webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
  window.contentView.addChildView(voiceView);
  await voiceView.webContents.loadURL('data:text/html,<title>Canvas fixture</title><p>Isolated dashboard fixture</p>');
  const manager = createCanvasManager({
    canvasSession: session.fromPartition(CANVAS_PARTITION),
    ipcMain,
    loadHostAssets: () => loadCanvasHostAssets(new URL('../dist/', import.meta.url)),
  });
  const preloadPath = fileURLToPath(new URL('../dist/preload-canvas.cjs', import.meta.url));
  let client: CanvasClient | undefined;
  const controller = createCanvasViewController({ manager, parentWindow: window, voiceView, screen: fixtureScreen,
    WebContentsViewClass: WebContentsView, preloadPath,
    onStateChange: state => client?.reportState(state), onOpenChange: list => { void client?.reportOpenCanvases(list); },
  });
  await controller.init();
  const fixture: CanvasE2eFixture = {
    manager,
    controller,
    windows: null,
    mainWindow: window,
    snapshots: 0,
    dataEvents: 0,
    failNextDetachedLoad: false,
    logs: [],
    getConfig: () => config,
    setDisplays(list: DisplayLike[]) { overrideDisplays = list; },
    removeDisplay(id: number) {
      if (!overrideDisplays) return;
      overrideDisplays = overrideDisplays.filter(d => d.id !== id);
      fixtureScreen.emit('display-removed');
    },
  };
  class FixtureDetachedView extends WebContentsView {
    constructor(options: WebContentsViewConstructorOptions) {
      super(options);
      if (fixture.failNextDetachedLoad) {
        fixture.failNextDetachedLoad = false;
        const originalLoadUrl = this.webContents.loadURL.bind(this.webContents);
        this.webContents.loadURL = () => originalLoadUrl('app://canvas-host/injected-load-failure');
      }
    }
  }
  const windows = createCanvasWindowManager({
    manager,
    parentWindow: window,
    BaseWindowClass: BaseWindow,
    WebContentsViewClass: FixtureDetachedView,
    screen: fixtureScreen,
    powerMonitor,
    preloadPath,
    geometrySaveDebounceMs: 50,
    getSavedGeometry: id => getCanvasWindowGeometry(config.canvas.windowGeometry, { origin, canvasId: id }),
    onSaveGeometry: entry => {
      const windowGeometry = upsertCanvasWindowGeometry(config.canvas.windowGeometry, {
        origin,
        canvasId: entry.id,
        bounds: entry.bounds,
        displayId: entry.displayId,
        maximized: entry.maximized,
      });
      config = saveConfig(configPath, { ...config, canvas: { ...config.canvas, windowGeometry } });
    },
    onRevealAttached: id => { controller.revealCanvas(id); },
    onLog: entry => { fixture.logs.push(entry); },
  });
  fixture.windows = windows;
  const hostView = controller.getView();
  hostView?.webContents.on('did-fail-load', (_event, code, description) => console.error('Fixture host load failed', code, description));
  hostView?.webContents.on('console-message', (_event, details) => console.log('Fixture host console', (details as unknown as { message?: unknown }).message));
  globalThis.canvasFixture = fixture;
  const startedClient = createCanvasClient({ origin, retryBaseMs: 30,
    fetchImpl: (...args) => session.defaultSession.fetch(...args),
    onSnapshot: (list, statuses) => { manager.applySnapshot(list, statuses); fixture.snapshots++; },
    getOpenCanvases: () => manager.getOpenCanvases(),
    onRender: (record, evicted) => manager.applyRender(record, evicted),
    onSetData: payload => { manager.applySetData(payload); fixture.dataEvents++; },
    onActionStatus: payload => manager.applyActionStatus(payload),
    onNavigate: payload => {
      const result = controller.applyNavigate(payload);
      if (!result.ok && result.error === 'canvas_not_open') {
        void startedClient.reportOpenCanvases(manager.getOpenCanvases(), { force: true });
      }
    },
    onClose: id => manager.applyClose(id), onMissing: () => manager.applyMissing(),
  });
  client = startedClient;
  manager.setActionSubmitter(({ canvasId, body }) => startedClient.submitAction(canvasId, body));
  startedClient.start();
  app.on('before-quit', () => {
    controller.clearStateForShutdown();
    startedClient.stop(); windows.destroy(); controller.destroy(); manager.destroy();
    if (!voiceView.webContents.isDestroyed()) voiceView.webContents.close();
  });

}).catch((error: unknown) => { console.error(error); app.exit(1); });
