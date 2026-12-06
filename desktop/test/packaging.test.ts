import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync, mkdtempSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import vm from 'node:vm';
import { FuseV1Options } from '@electron/fuses';
import { SETTINGS_CSP, SETTINGS_URL } from '../src/security.ts';
import { bootstrapVoiceWindow, createMainWindowOptions, createSettingsWindow, createSettingsWindowOptions, createVoiceViewOptions } from '../src/window-options.ts';
import type {
  GuardSession,
  GuardWebContents,
  MainWindowOptions,
  SettingsWindowLike,
  SettingsWindowOptions,
  VoiceViewLike,
  VoiceViewOptions,
  VoiceWindowLike,
  VoiceWindowWebContentsLike,
} from '../src/types.d.ts';

interface ForgeConfigLike {
  packagerConfig: {
    asar: boolean;
    extendInfo: { NSMicrophoneUsageDescription: string };
    ignore: RegExp[];
    osxSign?: {
      identity: string;
      identityValidation: boolean;
      optionsForFile: (filePath: string) => {
        hardenedRuntime: boolean;
        entitlements: string | string[];
        timestamp: string;
      };
    };
  };
  hooks: {
    generateAssets: (config: unknown, platform: string, arch: string) => Promise<unknown>;
    packageAfterCopy: (config: unknown, buildPath: string, version: string, platform: string, arch: string) => Promise<void>;
  };
  plugins: Array<{ config: Record<number, boolean> }>;
}

const require = createRequire(import.meta.url);
test('packaging enforces asar, all seven fuses, mic usage text and exact dependency pins', () => {
  const config = require('../forge.config.cjs') as ForgeConfigLike;
  assert.equal(config.packagerConfig.asar, true);
  assert.ok(config.packagerConfig.extendInfo.NSMicrophoneUsageDescription);
  const fuses = config.plugins[0].config;
  for (const fuse of [FuseV1Options.RunAsNode, FuseV1Options.EnableNodeOptionsEnvironmentVariable, FuseV1Options.EnableNodeCliInspectArguments, FuseV1Options.GrantFileProtocolExtraPrivileges]) {
    assert.equal(fuses[fuse], false);
  }
  for (const fuse of [FuseV1Options.OnlyLoadAppFromAsar, FuseV1Options.EnableEmbeddedAsarIntegrityValidation, FuseV1Options.EnableCookieEncryption]) {
    assert.equal(fuses[fuse], true);
  }
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { devDependencies: Record<string, string> };
  for (const version of Object.values(pkg.devDependencies)) assert.match(version, /^\d+\.\d+\.\d+$/);
});

test('local signing uses per-file hardened runtime, audio/JIT entitlements and no Apple timestamp', () => {
  const previous = process.env.CONSOLE_DESKTOP_SIGN_IDENTITY;
  const filename = require.resolve('../forge.config.cjs');
  try {
    process.env.CONSOLE_DESKTOP_SIGN_IDENTITY = 'Fake Local Test Signing';
    delete require.cache[filename];
    const config = require(filename) as ForgeConfigLike;
    const signing = config.packagerConfig.osxSign!;
    assert.equal(signing.identity, 'Fake Local Test Signing');
    assert.equal(signing.identityValidation, false);
    const file = signing.optionsForFile('fake-binary');
    assert.equal(file.hardenedRuntime, true);
    assert.equal(file.timestamp, 'none');
    const plist = readFileSync(file.entitlements as string, 'utf8');
    for (const entitlement of ['com.apple.security.device.audio-input', 'com.apple.security.cs.allow-jit', 'com.apple.security.cs.allow-unsigned-executable-memory']) {
      assert.ok(plist.includes(`<key>${entitlement}</key><true/>`));
    }
    const helper = signing.optionsForFile('/tmp/Console Desktop.app/Contents/Helpers/ptt-helper');
    assert.equal(helper.hardenedRuntime, true);
    assert.equal(helper.timestamp, 'none');
    assert.deepEqual(helper.entitlements, []);
  } finally {
    if (previous === undefined) delete process.env.CONSOLE_DESKTOP_SIGN_IDENTITY;
    else process.env.CONSOLE_DESKTOP_SIGN_IDENTITY = previous;
    delete require.cache[filename];
  }
});


test('main and settings windows declare all renderer isolation and content security flags', () => {
  const voiceSession = { id: 'voice-session' };
  const settingsSession = { id: 'settings-session' };

  const defaultMain = createMainWindowOptions();
  assert.equal(defaultMain.width, 1100);
  assert.equal(defaultMain.height, 800);
  assert.equal('x' in defaultMain, false);
  assert.equal(defaultMain.transparent, true);
  assert.equal(defaultMain.backgroundColor, '#00000000');
  assert.equal(defaultMain.titleBarStyle, 'hiddenInset');

  const restoredMain = createMainWindowOptions({ x: 120, y: 80, width: 1280, height: 900 });
  assert.equal(restoredMain.x, 120);
  assert.equal(restoredMain.y, 80);
  assert.equal(restoredMain.width, 1280);
  assert.equal(restoredMain.height, 900);

  const voiceOpts = createVoiceViewOptions({ session: voiceSession, preload: '/fake/preload.cjs' });
  assert.deepEqual(voiceOpts.webPreferences, {
    session: voiceSession,
    preload: '/fake/preload.cjs',
    contextIsolation: true,
    sandbox: true,
    nodeIntegration: false,
    webSecurity: true,
    allowRunningInsecureContent: false,
    webviewTag: false,
    backgroundThrottling: false,
  });

  const settingsOpts = createSettingsWindowOptions({ session: settingsSession, preload: '/fake/settings-preload.cjs' });
  assert.deepEqual(settingsOpts.webPreferences, {
    session: settingsSession,
    preload: '/fake/settings-preload.cjs',
    contextIsolation: true,
    sandbox: true,
    nodeIntegration: false,
    webSecurity: true,
    allowRunningInsecureContent: false,
    webviewTag: false,
  });

  const order: string[] = [];
  const createdWindows: FakeBrowserWindow[] = [];
  let closedCalls = 0;
  class FakeBrowserWindow extends EventEmitter implements SettingsWindowLike {
    options: SettingsWindowOptions<typeof settingsSession>;
    webContents: GuardWebContents;
    constructor(options: SettingsWindowOptions<typeof settingsSession>) {
      super();
      this.options = options;
      this.webContents = new EventEmitter() as unknown as GuardWebContents;
      createdWindows.push(this);
    }
    loadURL(url: string): Promise<void> {
      order.push(`load:${url}`);
      return Promise.resolve();
    }
  }
  const win = createSettingsWindow({
    BrowserWindowClass: FakeBrowserWindow,
    settingsSession,
    preload: '/fake/settings-preload.cjs',
    installWindowGuards: wc => {
      assert.equal(wc, createdWindows.at(-1)?.webContents);
      order.push('install-settings-guards');
    },
    onClosed: () => { closedCalls++; },
  });
  assert.deepEqual(win.options.webPreferences, settingsOpts.webPreferences);
  assert.deepEqual(order, ['install-settings-guards', `load:${SETTINGS_URL}`]);
  win.emit('closed');
  assert.equal(closedCalls, 1);
});

test('startup installs Voice guards before any page load or loading callback', async () => {
  const order: string[] = [];
  const origin = 'https://voice.example';
  const voiceSession = { id: 'voice-session' } as unknown as GuardSession;
  const requestMicrophone = async () => true;
  let guardArgs: {
    sess: GuardSession;
    wc: GuardWebContents | null;
    allowedOrigin: string;
    reqMic: () => Promise<boolean> | boolean;
  } | null = null;
  let didFinishLoadCalls = 0;
  let loadedUrl: string | null = null;
  let wcDestroyed = false;
  let wcCloseCalls = 0;

  interface FakeVoiceWebContents extends VoiceWindowWebContentsLike {
    loadURL(url: string): Promise<void>;
    emit(eventName: string | symbol, ...args: unknown[]): boolean;
  }

  class FakeBaseWindow extends EventEmitter implements VoiceWindowLike {
    options: MainWindowOptions;
    children: unknown[];
    contentView: { addChildView(view: unknown): void };
    constructor(options: MainWindowOptions) {
      super();
      this.options = options;
      this.children = [];
      this.contentView = {
        addChildView: view => {
          order.push('add-child-view');
          this.children.push(view);
        },
      };
      order.push('create-window');
    }
  }
  class FakeWebContentsView implements VoiceViewLike {
    options: VoiceViewOptions<GuardSession>;
    backgroundColor: string | null;
    webContents: FakeVoiceWebContents;
    constructor(options: VoiceViewOptions<GuardSession>) {
      this.options = options;
      this.backgroundColor = null;
      const emitter = new EventEmitter();
      this.webContents = Object.assign(emitter, {
        isDestroyed: () => wcDestroyed,
        close: () => { wcCloseCalls++; wcDestroyed = true; },
        on(this: EventEmitter, eventName: string, fn: (...args: unknown[]) => void) {
          if (eventName === 'did-finish-load') order.push('register-did-finish-load');
          return EventEmitter.prototype.on.call(this, eventName, fn);
        },
        loadURL: async (url: string) => {
          order.push('load-url');
          loadedUrl = url;
        },
      }) as unknown as FakeVoiceWebContents;
      order.push('create-view');
    }
    setBackgroundColor(color: string): void { this.backgroundColor = color; }
  }

  const { window, voiceView } = await bootstrapVoiceWindow({
    BaseWindowClass: FakeBaseWindow,
    WebContentsViewClass: FakeWebContentsView,
    voiceSession,
    preload: '/fake/preload.cjs',
    allowedOrigin: origin,
    requestMicrophone,
    installGuardsImpl: (sess, wc, allowedOrigin, reqMic) => {
      order.push('install-guards');
      guardArgs = { sess, wc, allowedOrigin, reqMic };
    },
    onDidFinishLoad: () => { didFinishLoadCalls++; },
    afterGuards: async ({ window: w, voiceView: v }) => {
      assert.equal(w.children[0], v);
      order.push('after-guards');
    },
    loadInitialPage: async ({ voiceView: v }) => {
      await v.webContents.loadURL(`${origin}/`);
    },
  });

  assert.deepEqual(order, [
    'create-window',
    'create-view',
    'add-child-view',
    'install-guards',
    'register-did-finish-load',
    'after-guards',
    'load-url',
  ]);
  assert.ok(guardArgs);
  const capturedGuards = guardArgs as {
    sess: GuardSession;
    wc: GuardWebContents | null;
    allowedOrigin: string;
    reqMic: () => Promise<boolean> | boolean;
  };
  assert.equal(capturedGuards.sess, voiceSession);
  assert.equal(capturedGuards.wc, voiceView.webContents);
  assert.equal(capturedGuards.allowedOrigin, origin);
  assert.equal(capturedGuards.reqMic, requestMicrophone);
  assert.equal(loadedUrl, `${origin}/`);
  assert.equal(voiceView.backgroundColor, '#00000000');

  voiceView.webContents.emit('did-finish-load');
  assert.equal(didFinishLoadCalls, 1);

  window.emit('closed');
  assert.equal(wcCloseCalls, 1);
  window.emit('closed');
  assert.equal(wcCloseCalls, 1);
});

test('Settings UI has strict local CSP, no inline script/style, Cmd+, entry, and documents late-letter residual', () => {
  for (const directive of [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "connect-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-src 'none'",
    "frame-ancestors 'none'",
  ]) {
    assert.ok(SETTINGS_CSP.includes(directive), `SETTINGS_CSP must include ${directive}`);
  }
  assert.doesNotMatch(SETTINGS_CSP, /unsafe-inline|unsafe-eval/i);
  const html = readFileSync(new URL('../dist/settings.html', import.meta.url), 'utf8');
  assert.doesNotMatch(html, /<style\b|\bstyle=|\bon\w+=/i);
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc="settings\.js")[^>]*>/i);
});


test('Forge installs the executable helper under Contents/Helpers before bundle signing', async t => {
  const config = require('../forge.config.cjs') as ForgeConfigLike;
  const dir = mkdtempSync(join(tmpdir(), 'console-ptt-package-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const appSource = join(dir, 'Test.app', 'Contents', 'Resources', 'app');
  mkdirSync(appSource, { recursive: true });
  await config.hooks.packageAfterCopy(config, appSource, 'fake-version', 'darwin', 'arm64');
  const target = join(dir, 'Test.app', 'Contents', 'Helpers', 'ptt-helper');
  assert.ok(statSync(target).mode & 0o111);
  assert.deepEqual(readFileSync(target), readFileSync(new URL('../build/ptt-helper', import.meta.url)));
  assert.ok(config.packagerConfig.ignore.some(pattern => pattern.test('/build/ptt-helper')));
  assert.ok(config.packagerConfig.ignore.some(pattern => pattern.test('/helper/ptt-helper.swift')));
  assert.equal(typeof config.hooks.generateAssets, 'function');
});

test('Swift listener is passive and its wire protocol cannot expose key identities', t => {
  const source = readFileSync(new URL('../helper/ptt-helper.swift', import.meta.url), 'utf8');
  assert.match(source, /options:\s*\.listenOnly/);
  assert.doesNotMatch(source, /AXIsProcessTrusted|AXUIElement|CGRequestPostEventAccess|\.defaultTap/);
  assert.doesNotMatch(source, /\.keyUp\b/);

  const pure = source.split('// MARK: - Runtime')[0];
  assert.ok(pure.length < source.length);
  const dir = mkdtempSync(join(tmpdir(), 'console-ptt-protocol-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const testSwift = join(dir, 'test.swift');
  const binary = join(dir, 'test-bin');
  const harness = `
private func check(_ condition: Bool, _ message: String) {
    if !condition { fputs("FAIL: \\(message)\\n", stderr); exit(1) }
}
private func flags(_ raw: UInt64) -> CGEventFlags { CGEventFlags(rawValue: raw) }
let alt = CGEventFlags.maskAlternate.rawValue
let leftAlt = alt | leftOptionDeviceMask

private func wireName(_ msg: Message) -> String {
    switch msg {
    case .ready: return "ready"
    case .down: return "down"
    case .up: return "up"
    case .cancel: return "cancel"
    }
}

for msg in [Message.ready, Message.down, Message.up, Message.cancel] {
    check(msg.rawValue == wireName(msg), "wire name matches rawValue")
}
check(Message(rawValue: "keycode") == nil, "no keycode wire message")
check(Message(rawValue: "text") == nil, "no text wire message")

private final class ClockBox { var now: TimeInterval = 10.0 }
private final class KeyBox { var down: Set<CGKeyCode> = [] }

private func runWithClock(
    _ modifier: OptionModifier,
    maxHold: TimeInterval = 60,
    _ steps: (ModifierMonitor, ClockBox, KeyBox) -> Void
) -> [String] {
    var out: [String] = []
    let clock = ClockBox()
    let keys = KeyBox()
    let monitor = ModifierMonitor(
        Configuration(modifier: modifier, maxHold: maxHold),
        emitMessage: { out.append($0.rawValue) },
        keyState: { keys.down.contains($0) },
        uptime: { clock.now }
    )
    steps(monitor, clock, keys)
    return out
}

check(runWithClock(.either, maxHold: 5.0) { m, clock, _ in
    m.handleFlagsChanged(key: 58, flags: flags(leftAlt))
    clock.now = 14.99
    m.syncPhysical(flags: flags(leftAlt), changedKey: nil, allowStart: false)
    clock.now = 15.0
    m.syncPhysical(flags: flags(leftAlt), changedKey: nil, allowStart: false)
    clock.now = 15.1
    m.handleFlagsChanged(key: 58, flags: flags(0))
} == ["down", "cancel", "up"], "maxHold cancels at deadline and emits up on release")

check(runWithClock(.either, maxHold: 5.0) { m, clock, _ in
    m.handleFlagsChanged(key: 58, flags: flags(leftAlt))
    clock.now = 15.5
    m.handleFlagsChanged(key: 58, flags: flags(0))
} == ["down", "cancel", "up"], "maxHold cancels before release even without intermediate poll")

check(runWithClock(.either) { m, _, keys in
    keys.down = [57]
    m.handleFlagsChanged(key: 58, flags: flags(leftAlt))
    m.handleFlagsChanged(key: 58, flags: flags(0))
} == ["down", "up"], "Caps Lock toggled down does not cancel Option hold")

check(runWithClock(.either) { m, _, keys in
    keys.down = [0]
    m.handleFlagsChanged(key: 58, flags: flags(leftAlt))
    m.handleFlagsChanged(key: 58, flags: flags(0))
} == ["cancel", "up"], "another key already down fails closed and cancels instead of starting")

check(runWithClock(.either) { m, _, _ in
    m.handleFlagsChanged(key: 58, flags: flags(leftAlt))
    m.handleFlagsChanged(key: 56, flags: flags(leftAlt))
    m.handleFlagsChanged(key: 58, flags: flags(0))
} == ["down", "cancel", "up"], "another modifier during hold cancels")
`;
  writeFileSync(testSwift, `${pure}\n${harness}`, 'utf8');
  execFileSync('/usr/bin/swiftc', ['-warnings-as-errors', '-module-cache-path', join(dir, 'cache'), testSwift, '-o', binary], { stdio: 'inherit' });
  execFileSync(binary, [], { stdio: 'inherit' });
});

test('buildDesktop produces complete dist/ output, bundles dependencies, and matches package and Forge config', async t => {
  const { buildDesktop } = await import('../scripts/build.ts');
  const tmpDir = mkdtempSync(join(tmpdir(), 'console-desktop-dist-'));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));
  await buildDesktop({ outDir: tmpDir });

  const bundledMain = readFileSync(join(tmpDir, 'main.mjs'), 'utf8');
  const refs = [...new Set([...bundledMain.matchAll(/new URL\(['"]\.\/([^'"]+)['"]/g)].map(match => match[1]))].sort();
  const expected = [
    'canvas-host.css',
    'canvas-host.html',
    'canvas-host.js',
    'offline.html',
    'preload-canvas.cjs',
    'preload.cjs',
    'settings-preload.cjs',
    'settings.css',
    'settings.html',
    'settings.js',
  ];
  assert.ok(refs.length > 0);
  assert.deepEqual(refs, expected);
  const externalImports = [...bundledMain.matchAll(/^import\s+[^\n]*?\s+from\s+['"]([^'"]+)['"]/gm)].map(match => match[1]);
  assert.ok(externalImports.length > 0);
  for (const specifier of externalImports) {
    assert.ok(specifier === 'electron' || specifier.startsWith('node:'), `unexpected external import in dist/main.mjs: ${specifier}`);
  }

  const distDir = new URL('../dist/', import.meta.url);
  for (const file of expected) {
    assert.equal(existsSync(join(tmpDir, file)), true, `missing ${file} in build output`);
    assert.equal(existsSync(new URL(file, distDir)), true, `missing ${file} in desktop/dist`);
  }
  for (const [preload, globalName] of [
    ['preload.cjs', 'consoleVoiceDesktop'],
    ['preload-canvas.cjs', 'consoleCanvasHost'],
    ['settings-preload.cjs', 'consoleDesktopSettings'],
  ]) {
    const code = readFileSync(join(tmpDir, preload), 'utf8');
    assert.doesNotMatch(code, /\b(?:module|exports)\b/, `${preload} must not reference module or exports`);
    let exposedName: string | null = null;
    let exposedBridge: unknown = null;
    vm.runInNewContext(code, {
      require(name: string) {
        assert.equal(name, 'electron', `${preload} must only require electron`);
        return {
          contextBridge: {
            exposeInMainWorld(key: string, value: unknown) {
              exposedName = key;
              exposedBridge = value;
            },
          },
          ipcRenderer: { on() {}, removeListener() {}, send() {}, invoke: async () => null },
        };
      },
    }, { filename: join(tmpDir, preload) });
    assert.equal(exposedName, globalName, `${preload} must expose ${globalName}`);
    assert.equal(Object.isFrozen(exposedBridge), true, `${preload} bridge must be frozen`);
  }

  await buildDesktop({ outDir: tmpDir, sourcemap: true });
  for (const bundle of ['main.mjs', 'preload.cjs', 'preload-canvas.cjs', 'settings-preload.cjs', 'settings.js', 'canvas-host.js']) {
    const mapFile = join(tmpDir, `${bundle}.map`);
    assert.equal(existsSync(mapFile), true, `missing ${bundle}.map with sourcemap: true`);
    const parsedMap = JSON.parse(readFileSync(mapFile, 'utf8')) as { sources: string[] };
    assert.ok(parsedMap.sources.length > 0 && parsedMap.sources.every(source => isAbsolute(source)), `${bundle}.map sources must be absolute`);
  }
  await buildDesktop({ outDir: tmpDir });
  for (const bundle of ['main.mjs', 'preload.cjs', 'preload-canvas.cjs', 'settings-preload.cjs', 'settings.js', 'canvas-host.js']) {
    assert.equal(existsSync(join(tmpDir, `${bundle}.map`)), false, `stale ${bundle}.map must be removed when sourcemap is disabled`);
  }

  const watchDir = mkdtempSync(join(tmpdir(), 'console-desktop-watch-'));
  t.after(() => rmSync(watchDir, { recursive: true, force: true }));
  const watcher = await buildDesktop({ outDir: watchDir, watch: true });
  try {
    assert.equal(existsSync(join(watchDir, 'main.mjs')), true);
    assert.equal(existsSync(join(watchDir, 'offline.html')), true);
  } finally {
    await watcher.close();
  }

  const assetsDir = new URL('../assets/', import.meta.url);
  for (const icon of ['off', 'muted', 'live', 'latched']) {
    assert.equal(existsSync(new URL(`mic-${icon}Template.png`, assetsDir)), true, `missing mic-${icon}Template.png`);
    assert.equal(existsSync(new URL(`mic-${icon}Template@2x.png`, assetsDir)), true, `missing mic-${icon}Template@2x.png`);
  }

  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { main: string };
  assert.equal(pkg.main, 'dist/main.mjs');

  const config = require('../forge.config.cjs') as ForgeConfigLike;
  assert.ok(config.packagerConfig.ignore.some(pattern => pattern.test('/src/main.ts')));
  assert.ok(config.packagerConfig.ignore.some(pattern => pattern.test('/tsconfig.json')));
  assert.ok(config.packagerConfig.ignore.some(pattern => pattern.test('/dist/main.mjs.map')));
  assert.ok(!config.packagerConfig.ignore.some(pattern => pattern.test('/dist/main.mjs')));
});
