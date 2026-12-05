// Isolated bootstrap: production manager/host/guards, no dashboard credentials or voice hooks.
import { app, BaseWindow, WebContentsView, ipcMain, protocol, session, screen } from 'electron';
import { fileURLToPath } from 'node:url';
import { createCanvasClient, createCanvasManager, createCanvasViewController } from '../src/canvas-view.mjs';
import { createCanvasWindowManager } from '../src/canvas-windows.mjs';
import { CANVAS_PARTITION } from '../src/canvas-security.mjs';

if (process.env.PORT !== '4799' || !process.env.VOICE_STATE_DIR || !process.env.CANVAS_FIXTURE_USER_DATA) {
  throw new Error('Dedicated canvas fixture configuration required');
}
app.setPath('userData', process.env.CANVAS_FIXTURE_USER_DATA);
protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true } }]);
// Do not await readiness at module scope: Electron emits ready after loading the entry module.
app.whenReady().then(async () => {
  const window = new BaseWindow({ width: 1100, height: 800, show: false });
  const voiceView = new WebContentsView({ webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
  window.contentView.addChildView(voiceView);
  await voiceView.webContents.loadURL('data:text/html,<title>Canvas fixture</title><p>Isolated dashboard fixture</p>');
  const manager = createCanvasManager({ canvasSession: session.fromPartition(CANVAS_PARTITION), ipcMain });
  const preloadPath = fileURLToPath(new URL('../src/preload-canvas.cjs', import.meta.url));
  let client;
  const controller = createCanvasViewController({ manager, parentWindow: window, voiceView, screen,
    WebContentsViewClass: WebContentsView, preloadPath,
    onStateChange: state => client?.reportState(state), onOpenChange: list => { void client?.reportOpenCanvases(list); },
  });
  await controller.init();
  const fixture = { manager, controller, windows: null, snapshots: 0, dataEvents: 0, failNextDetachedLoad: false };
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
    screen,
    preloadPath,
    onRevealAttached: id => controller.revealCanvas(id),
  });
  fixture.windows = windows;
  controller.getView().webContents.on('did-fail-load', (_event, code, description) => console.error('Fixture host load failed', code, description));
  controller.getView().webContents.on('console-message', (_event, details) => console.log('Fixture host console', details.message));
  globalThis.canvasFixture = fixture;
  client = createCanvasClient({ origin: 'http://127.0.0.1:4799', retryBaseMs: 30,
    fetchImpl: (...args) => session.defaultSession.fetch(...args),
    onSnapshot: list => { manager.applySnapshot(list); fixture.snapshots++; },
    getOpenCanvases: () => manager.getOpenCanvases(),
    onRender: (record, evicted) => manager.applyRender(record, evicted),
    onSetData: payload => { manager.applySetData(payload); fixture.dataEvents++; },
    onNavigate: payload => controller.applyNavigate(payload),
    onClose: id => manager.applyClose(id), onMissing: () => manager.applyMissing(),
  });
  client.start();
  // A native window exists; this harness never requests media or TCC permissions.
  app.on('before-quit', () => {
    client.stop(); windows.destroy(); controller.destroy(); manager.destroy();
    if (!voiceView.webContents.isDestroyed()) voiceView.webContents.close();
  });

}).catch(error => { console.error(error); app.exit(1); });
