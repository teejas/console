// Isolated bootstrap: production manager/host/guards, no dashboard credentials or voice hooks.
import { app, BaseWindow, WebContentsView, ipcMain, powerMonitor, protocol, session, screen } from 'electron';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getCanvasWindowGeometry, loadConfig, saveConfig, upsertCanvasWindowGeometry } from '../src/config.mjs';
import { createCanvasClient, createCanvasManager, createCanvasViewController } from '../src/canvas-view.mjs';
import { createCanvasWindowManager, resolveTargetDisplay } from '../src/canvas-windows.mjs';
import { CANVAS_PARTITION } from '../src/canvas-security.mjs';

if (process.env.PORT !== '4799' || !process.env.VOICE_STATE_DIR || !process.env.CANVAS_FIXTURE_USER_DATA) {
  throw new Error('Dedicated canvas fixture configuration required');
}
app.setPath('userData', process.env.CANVAS_FIXTURE_USER_DATA);
protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true } }]);

const origin = 'http://127.0.0.1:4799';
const configPath = join(process.env.CANVAS_FIXTURE_USER_DATA, 'fixture-config.json');
let config = existsSync(configPath) ? loadConfig(configPath) : saveConfig(configPath, { allowedOrigin: origin });

// Do not await readiness at module scope: Electron emits ready after loading the entry module.
app.whenReady().then(async () => {
  let overrideDisplays = null;
  const fixtureScreen = Object.assign(new EventEmitter(), {
    getAllDisplays: () => overrideDisplays || screen.getAllDisplays(),
    getPrimaryDisplay: () => (overrideDisplays ? overrideDisplays[0] : screen.getPrimaryDisplay()),
    getDisplayMatching: bounds => (overrideDisplays
      ? resolveTargetDisplay({ screen: fixtureScreen, bounds })
      : screen.getDisplayMatching(bounds)),
  });
  for (const name of ['display-removed', 'display-metrics-changed', 'display-added']) {
    screen.on(name, (...args) => fixtureScreen.emit(name, ...args));
  }

  const window = new BaseWindow({ width: 1100, height: 800, show: false });
  const voiceView = new WebContentsView({ webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
  window.contentView.addChildView(voiceView);
  await voiceView.webContents.loadURL('data:text/html,<title>Canvas fixture</title><p>Isolated dashboard fixture</p>');
  const manager = createCanvasManager({ canvasSession: session.fromPartition(CANVAS_PARTITION), ipcMain });
  const preloadPath = fileURLToPath(new URL('../src/preload-canvas.cjs', import.meta.url));
  let client;
  const controller = createCanvasViewController({ manager, parentWindow: window, voiceView, screen: fixtureScreen,
    WebContentsViewClass: WebContentsView, preloadPath,
    onStateChange: state => client?.reportState(state), onOpenChange: list => { void client?.reportOpenCanvases(list); },
  });
  await controller.init();
  const fixture = {
    manager,
    controller,
    windows: null,
    mainWindow: window,
    snapshots: 0,
    dataEvents: 0,
    failNextDetachedLoad: false,
    logs: [],
    getConfig: () => config,
    setDisplays(list) { overrideDisplays = list; },
    removeDisplay(id) {
      if (!overrideDisplays) return;
      overrideDisplays = overrideDisplays.filter(d => d.id !== id);
      fixtureScreen.emit('display-removed');
    },
  };
  class FixtureDetachedView extends WebContentsView {
    constructor(options) {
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
    onRevealAttached: id => controller.revealCanvas(id),
    onLog: entry => fixture.logs.push(entry),
  });
  fixture.windows = windows;
  controller.getView().webContents.on('did-fail-load', (_event, code, description) => console.error('Fixture host load failed', code, description));
  controller.getView().webContents.on('console-message', (_event, details) => console.log('Fixture host console', details.message));
  globalThis.canvasFixture = fixture;
  manager.setActionSubmitter(({ canvasId, body }) => client.submitAction(canvasId, body));
  client = createCanvasClient({ origin, retryBaseMs: 30,
    fetchImpl: (...args) => session.defaultSession.fetch(...args),
    onSnapshot: (list, statuses) => { manager.applySnapshot(list, statuses); fixture.snapshots++; },
    getOpenCanvases: () => manager.getOpenCanvases(),
    onRender: (record, evicted) => manager.applyRender(record, evicted),
    onSetData: payload => { manager.applySetData(payload); fixture.dataEvents++; },
    onActionStatus: payload => manager.applyActionStatus(payload),
    onNavigate: payload => {
      const result = controller.applyNavigate(payload);
      if (result?.error === 'canvas_not_open') {
        void client.reportOpenCanvases(manager.getOpenCanvases(), { force: true });
      }
    },
    onClose: id => manager.applyClose(id), onMissing: () => manager.applyMissing(),
  });
  client.start();
  // A native window exists; this harness never requests media or TCC permissions.
  app.on('before-quit', () => {
    controller.clearStateForShutdown();
    client.stop(); windows.destroy(); controller.destroy(); manager.destroy();
    if (!voiceView.webContents.isDestroyed()) voiceView.webContents.close();
  });

}).catch(error => { console.error(error); app.exit(1); });
