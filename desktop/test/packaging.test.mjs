import assert from 'node:assert/strict';
import { existsSync, readFileSync, mkdtempSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { FuseV1Options } from '@electron/fuses';

const require = createRequire(import.meta.url);
test('packaging enforces asar, all seven fuses, mic usage text and exact dependency pins', () => {
  const config = require('../forge.config.cjs');
  assert.equal(config.packagerConfig.asar, true);
  assert.ok(config.packagerConfig.extendInfo.NSMicrophoneUsageDescription);
  const fuses = config.plugins[0].config;
  for (const fuse of [FuseV1Options.RunAsNode, FuseV1Options.EnableNodeOptionsEnvironmentVariable, FuseV1Options.EnableNodeCliInspectArguments, FuseV1Options.GrantFileProtocolExtraPrivileges]) {
    assert.equal(fuses[fuse], false);
  }
  for (const fuse of [FuseV1Options.OnlyLoadAppFromAsar, FuseV1Options.EnableEmbeddedAsarIntegrityValidation, FuseV1Options.EnableCookieEncryption]) {
    assert.equal(fuses[fuse], true);
  }
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)));
  for (const version of Object.values(pkg.devDependencies)) assert.match(version, /^\d+\.\d+\.\d+$/);
});

test('local signing uses per-file hardened runtime, audio/JIT entitlements and no Apple timestamp', () => {
  const previous = process.env.CONSOLE_DESKTOP_SIGN_IDENTITY;
  const filename = require.resolve('../forge.config.cjs');
  try {
    process.env.CONSOLE_DESKTOP_SIGN_IDENTITY = 'Fake Local Test Signing';
    delete require.cache[filename];
    const config = require(filename);
    const signing = config.packagerConfig.osxSign;
    assert.equal(signing.identity, 'Fake Local Test Signing');
    assert.equal(signing.identityValidation, false);
    const file = signing.optionsForFile('fake-binary');
    assert.equal(file.hardenedRuntime, true);
    assert.equal(file.timestamp, 'none');
    const plist = readFileSync(file.entitlements, 'utf8');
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
  const main = readFileSync(new URL('../src/main.mjs', import.meta.url), 'utf8');
  const voiceBlock = main.match(/voiceView = new WebContentsView\(\{([\s\S]*?)^\s{4}\}\);/m)?.[1];
  const voicePrefs = voiceBlock?.match(/webPreferences:\s*\{([\s\S]*?)^\s{6}\},/m)?.[1];
  assert.ok(voicePrefs, 'Voice WebContentsView must declare explicit webPreferences');
  assert.match(main, /window = new BaseWindow\(/, 'main window must own explicit dashboard and canvas views');
  assert.match(main, /window\.contentView\.addChildView\(voiceView\)/);
  assert.match(main, /if \(!voiceView\.webContents\.isDestroyed\(\)\) voiceView\.webContents\.close\(\)/, 'BaseWindow must close its owned dashboard contents');
  for (const [flag, value] of Object.entries({
    contextIsolation: true, sandbox: true, nodeIntegration: false, webSecurity: true,
    allowRunningInsecureContent: false, webviewTag: false, backgroundThrottling: false,
  })) {
    assert.match(voicePrefs, new RegExp(`\\b${flag}:\\s*${value}\\b`), `${flag} must be ${value}`);
  }
  assert.match(voicePrefs, /session:\s*voiceSession\b/);
  assert.match(voicePrefs, /preload:\s*fileURLToPath\(new URL\('\.\/preload\.cjs'/);

  const settingsBlock = main.match(/settingsWindow = new BrowserWindow\(\{([\s\S]*?)^\s{2}\}\);/m)?.[1];
  const settingsPrefs = settingsBlock?.match(/webPreferences:\s*\{([\s\S]*?)^\s{4}\},/m)?.[1];
  assert.ok(settingsPrefs, 'Settings BrowserWindow must declare explicit webPreferences');
  for (const [flag, value] of Object.entries({
    contextIsolation: true, sandbox: true, nodeIntegration: false, webSecurity: true,
    allowRunningInsecureContent: false, webviewTag: false,
  })) {
    assert.match(settingsPrefs, new RegExp(`\\b${flag}:\\s*${value}\\b`), `settings ${flag} must be ${value}`);
  }
  assert.match(settingsPrefs, /session:\s*settingsSession\b/);
  assert.match(settingsPrefs, /preload:\s*fileURLToPath\(new URL\('\.\/settings-preload\.cjs'/);
  assert.match(main, /settingsSession = session\.fromPartition\('settings'\);\s*installSettingsSessionGuards\(settingsSession\);/, 'Settings must install session guards once on a separate nonpersistent session');
  const openSettingsFn = main.slice(main.indexOf('function openSettings()'), main.indexOf('function renderTray()'));
  assert.doesNotMatch(openSettingsFn, /installSettingsSessionGuards/, 'openSettings must not re-register session handlers');
  assert.ok(openSettingsFn.indexOf('installSettingsWindowGuards(settingsWindow.webContents)')
    < openSettingsFn.indexOf('settingsWindow.loadURL(SETTINGS_URL)'), 'install Settings window guards before loading');
});

test('startup installs Voice guards before any page load or loading callback', () => {
  const main = readFileSync(new URL('../src/main.mjs', import.meta.url), 'utf8');
  const startupOffset = main.indexOf('app.whenReady().then(');
  assert.ok(startupOffset >= 0, 'expected app-ready initialization');
  const startup = main.slice(startupOffset);
  const windowOffset = startup.indexOf('new WebContentsView(');
  const guardsOffset = startup.indexOf('installGuards(voiceSession, contents(), config.allowedOrigin, requestMicrophone)');
  const firstLoadOffset = startup.indexOf('await loadDashboard()');
  assert.ok(windowOffset >= 0 && guardsOffset > windowOffset, 'install guards on the created Voice window');
  assert.ok(firstLoadOffset > guardsOffset, 'install guards before loading the dashboard');
  assert.doesNotMatch(startup.slice(0, guardsOffset), /\b(?:loadURL|loadDashboard|offline)\s*\(/,
    'no direct load, helper load or loading callback may precede guard installation');
  assert.match(main, /async function loadDashboard\(\)[\s\S]*?await contents\(\)\.loadURL\(url\)/);
});


test('macOS window uses one full-size transparent hiddenInset surface with no binary vibrancy cutoff', () => {
  const main = readFileSync(new URL('../src/main.mjs', import.meta.url), 'utf8');
  const options = main.match(/window = new BaseWindow\(\{([\s\S]*?)^\s{4}\}\);/m)?.[1];
  assert.ok(options, 'expected explicit BaseWindow options');
  for (const option of [
    /\btransparent:\s*true\b/, /\bbackgroundColor:\s*'#00000000'/, /\btitleBarStyle:\s*'hiddenInset'/,
  ]) assert.match(options, option);
  assert.doesNotMatch(options, /\btitleBarStyle:\s*'default'/, 'default titleBarStyle leaves an unblurred top strip');
  assert.doesNotMatch(main, /\bvibrancy:|setVibrancy\s*\(/, 'avoid binary vibrancy step change across slider');
  assert.doesNotMatch(main, /\bsetOpacity\s*\(|\bopacity:/, 'translucency must not fade text and controls');
  assert.match(main, /nativeTheme\.themeSource\s*=\s*'dark'/);
  const offline = readFileSync(new URL('../dist/offline.html', import.meta.url), 'utf8');
  assert.match(offline, /-webkit-app-region:\s*drag/);
  assert.match(offline, /-webkit-app-region:\s*no-drag/);
  assert.doesNotMatch(offline, /rgba\(13,\s*18,\s*25,\s*\.92\)/);
});

test('Settings UI has strict local CSP, no inline script/style, Cmd+, entry, and documents late-letter residual', () => {
  const main = readFileSync(new URL('../src/main.mjs', import.meta.url), 'utf8');
  assert.match(main, /label:\s*'Settings…',\s*accelerator:\s*'CommandOrControl\+,'/);
  assert.match(main, /label:\s*'Settings…',\s*enabled:\s*!state\.quitting,\s*click:\s*openSettings/);
  assert.match(main, /'Content-Security-Policy':\s*SETTINGS_CSP/);
  const html = readFileSync(new URL('../dist/settings.html', import.meta.url), 'utf8');
  assert.doesNotMatch(html, /<style\b|\bstyle=|\bon\w+=/i);
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc="settings\.js")[^>]*>/i);
  assert.match(html, /Residual limitation/i);
  assert.match(html, /180 ms/);
  assert.match(html, /min="0"\s+max="1"/);
});


test('Forge installs the executable helper under Contents/Helpers before bundle signing', async t => {
  const config = require('../forge.config.cjs');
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

test('Swift listener is passive and its wire protocol cannot expose key identities', () => {
  const source = readFileSync(new URL('../helper/ptt-helper.swift', import.meta.url), 'utf8');
  assert.match(source, /options: \.listenOnly/);
  assert.match(source, /CGPreflightListenEventAccess\(\)/);
  assert.doesNotMatch(source, /AXIsProcessTrusted|AXUIElement|CGRequestPostEventAccess|\.defaultTap/);
  assert.doesNotMatch(source, /\.keyUp\b|\blocation\b|mouseEvent/);
  assert.match(source, /if type == \.flagsChanged \{\s*guard let key = CGKeyCode\(exactly: event\.getIntegerValueField\(\.keyboardEventKeycode\)\)/);
  assert.equal((source.match(/keyboardEventKeycode/g) || []).length, 1);
  for (const eventType of ['.flagsChanged', '.keyDown', '.leftMouseDown', '.rightMouseDown', '.otherMouseDown']) {
    assert.ok(source.includes(eventType), `expected ${eventType} in event tap`);
  }
  assert.match(source, /enum Message: String \{ case ready, down, up, cancel \}/);
  assert.match(source, /enum Diagnostic: String/);
  assert.match(source, /Timer\(timeInterval: 0\.1/);
  assert.match(source, /tapDisabledByTimeout/);
  assert.match(source, /tapDisabledByUserInput/);
  assert.match(source, /CGEvent\.tapEnable\(tap: tap, enable: true\)/);
});

test('main logs PTT helper lifecycle, prefixed stderr tokens, mic state transitions, and disconnected hint', () => {
  const main = readFileSync(new URL('../src/main.mjs', import.meta.url), 'utf8');
  assert.match(main, /\[ptt\] helper \$\{restarted \? 'restarted' : 'spawned'\}/);
  assert.match(main, /\[ptt\] helper ready/);
  assert.match(main, /\[ptt\] helper unavailable reason=/);
  assert.match(main, /\[ptt-helper\] \$\{token\}/);
  assert.match(main, /\[ptt\] state \$\{mode\}/);
  assert.match(main, /Connect first to use push-to-talk/);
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
  for (const preload of ['preload.cjs', 'preload-canvas.cjs', 'settings-preload.cjs']) {
    const code = readFileSync(join(tmpDir, preload), 'utf8');
    assert.doesNotMatch(code, /\b(?:module|exports)\b/, `${preload} must not reference module or exports`);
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

  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.main, 'dist/main.mjs');

  const config = require('../forge.config.cjs');
  assert.ok(config.packagerConfig.ignore.some(pattern => pattern.test('/src/main.ts')));
  assert.ok(config.packagerConfig.ignore.some(pattern => pattern.test('/tsconfig.json')));
  assert.ok(!config.packagerConfig.ignore.some(pattern => pattern.test('/dist/main.mjs')));
});
