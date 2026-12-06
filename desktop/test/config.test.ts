import assert from 'node:assert/strict';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { MAX_PANEL_WIDTH, MIN_PANEL_WIDTH } from '../src/canvas-layout.ts';
import {
  appearanceMetrics,
  CANVAS_GEOMETRY_TTL_MS,
  canvasGeometryKey,
  DEFAULT_APPEARANCE,
  DEFAULT_MICROPHONE,
  DEFAULT_PTT,
  DEFAULT_SHORTCUT,
  getCanvasWindowGeometry,
  loadConfig,
  MAX_CANVAS_GEOMETRY_ENTRIES,
  mergeSettings,
  parseConfig,
  saveConfig,
  upsertCanvasWindowGeometry,
} from '../src/config.ts';
import type { CanvasWindowGeometryMap } from '../src/types.d.ts';

test('config is explicit, frozen and defaults muteShortcut, ptt, appearance and devReload', () => {
  const config = parseConfig({ allowedOrigin: 'https://voice.example' });
  assert.deepEqual(config, {
    allowedOrigin: 'https://voice.example',
    muteShortcut: DEFAULT_SHORTCUT,
    ptt: DEFAULT_PTT,
    appearance: DEFAULT_APPEARANCE,
    microphone: DEFAULT_MICROPHONE,
    devReload: false,
    canvas: { panelWidth: 531 },
  });
  assert.equal(Object.isFrozen(config), true);
  assert.equal(Object.isFrozen(config.appearance), true);
  assert.equal(Object.isFrozen(config.canvas), true);
  assert.equal(parseConfig({ allowedOrigin: 'https://voice.example', devReload: true }).devReload, true);
  assert.throws(() => parseConfig({ allowedOrigin: 'https://voice.example', devReload: 'yes' }));
  assert.equal(parseConfig({ allowedOrigin: 'http://127.0.0.1:4791', muteShortcut: 'Control+Alt+F12' }).muteShortcut, 'Control+Alt+F12');
  assert.doesNotThrow(() => parseConfig(JSON.parse(readFileSync(new URL('../config.example', import.meta.url), 'utf8'))));
});

test('reject absent, noncanonical, insecure remote or credential-bearing origin and malformed shortcuts', () => {
  for (const value of [undefined, null, [], {}, { allowedOrigin: 'https://voice.example', extra: true }]) assert.throws(() => parseConfig(value));
  for (const allowedOrigin of ['http://voice.example', 'http://localhost:4791', 'file:///tmp/a', 'app://offline/',
    'https://voice.example/', 'https://voice.example/path', 'https://voice.example?query',
    'https://user:pass@voice.example', 'HTTPS://VOICE.EXAMPLE', 'https://voice.example:443', 'not a url']) { // trufflehog:ignore
    assert.throws(() => parseConfig({ allowedOrigin }), allowedOrigin);
  }
  for (const muteShortcut of ['', 'M', 'Control+', 'Control+Return\n', 3, 'Control+M; command',
    'Command+C', 'Command+Q', 'Command+V', 'CommandOrControl+C', 'Cmd+Q', 'Control+C', 'Shift+M', 'Alt+A',
    'Command+Cmd+C', 'CommandOrControl+Command+M', 'Alt+Option+M',
    'Command+Shift+3', 'Command+Shift+4', 'Command+Shift+Q', 'Command+Control+Q', 'Command+Control+F',
    'Command+Shift+Z', 'Command+Alt+H', 'Command+0', 'Control+Shift+C', 'Alt+F4']) {
    assert.throws(() => parseConfig({ allowedOrigin: 'https://voice.example', muteShortcut }), String(muteShortcut));
  }
  for (const muteShortcut of ['CommandOrControl+Alt+Shift+M', 'Control+Alt+M', 'Control+Alt+F12', 'Control+F12', 'Option+F8']) {
    assert.equal(parseConfig({ allowedOrigin: 'https://voice.example', muteShortcut }).muteShortcut, muteShortcut);
  }
});

test('loads local JSON and errors never echo local data', t => {
  const dir = mkdtempSync(join(tmpdir(), 'console-desktop-config-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'config.json');
  assert.throws(() => loadConfig(file), /Copy desktop\/config.example/);
  writeFileSync(file, '{fake-private-value');
  assert.throws(() => loadConfig(file), error => error instanceof Error && error.message === 'Desktop config must be valid JSON.');
  writeFileSync(file, JSON.stringify({ allowedOrigin: 'https://voice.example' }));
  assert.equal(loadConfig(file).allowedOrigin, 'https://voice.example');
});


test('PTT defaults to either Option with bounded delays and an optional fallback shortcut', () => {
  const config = parseConfig({ allowedOrigin: 'https://voice.example', muteShortcut: null, ptt: { modifier: 'left', holdDelayMs: 250 } });
  assert.equal(config.muteShortcut, null); assert.equal(config.ptt.modifier, 'left');
  assert.equal(config.ptt.holdDelayMs, 250); assert.equal(config.ptt.doubleTapMs, 300);
  assert.equal(Object.isFrozen(config.ptt), true);
  for (const ptt of [null, [], { modifier: 'all' }, { holdDelayMs: 0 }, { holdDelayMs: 1001 },
    { doubleTapMs: 10 }, { doubleTapMs: 1001 }, { maxHoldMs: 999 }, { maxHoldMs: 600001 },
    { maxHoldMs: 1000, holdDelayMs: 1000 }, { holdDelayMs: '180' }, { extra: true }]) {
    assert.throws(() => parseConfig({ allowedOrigin: 'https://voice.example', ptt }));
  }
});

test('appearance validates translucency 0..1 and fades every layer smoothly to 0 only at t=1', () => {
  assert.equal(parseConfig({ allowedOrigin: 'https://voice.example', appearance: { translucency: 0 } }).appearance.translucency, 0);
  assert.equal(parseConfig({ allowedOrigin: 'https://voice.example', appearance: { translucency: 1 } }).appearance.translucency, 1);
  assert.equal(parseConfig({ allowedOrigin: 'https://voice.example', appearance: { translucency: 0.724 } }).appearance.translucency, 0.72);
  for (const appearance of [null, [], { translucency: -0.01 }, { translucency: 1.01 }, { translucency: Number.NaN },
    { translucency: '0.5' }, { translucency: 0.5, extra: true }]) {
    assert.throws(() => parseConfig({ allowedOrigin: 'https://voice.example', appearance }));
  }
  const samples = [0, 0.5, 0.8, 0.9, 0.95, 0.99, 1].map(appearanceMetrics);
  assert.deepEqual(samples[0], { translucency: 0, bgAlpha: 1, panelAlpha: 1, bubbleAlpha: 1, controlAlpha: 1 });
  assert.deepEqual(samples.at(-1), { translucency: 1, bgAlpha: 0, panelAlpha: 0, bubbleAlpha: 0, controlAlpha: 0 });
  for (const key of ['bgAlpha', 'panelAlpha', 'bubbleAlpha', 'controlAlpha'] as const) {
    for (let i = 0; i < samples.length - 1; i++) {
      assert.ok(samples[i][key] > 0, `${key} must be nonzero at t=${samples[i].translucency}`);
      assert.ok(samples[i][key] > samples[i + 1][key],
        `${key} must strictly decrease from t=${samples[i].translucency} to t=${samples[i + 1].translucency}`);
    }
  }
});

test('mergeSettings updates editable subset while preserving origin, maxHoldMs and devReload', () => {
  const current = parseConfig({
    allowedOrigin: 'https://voice.example',
    muteShortcut: 'CommandOrControl+Alt+Shift+M',
    ptt: { modifier: 'either', holdDelayMs: 180, doubleTapMs: 300, maxHoldMs: 45000 },
    appearance: { translucency: 0.7 },
    devReload: true,
    canvas: { panelWidth: 640 },
  });
  const next = mergeSettings(current, {
    appearance: { translucency: 0.45 },
    ptt: { modifier: 'right', holdDelayMs: 220 },
    muteShortcut: null,
  });
  assert.equal(next.allowedOrigin, 'https://voice.example');
  assert.equal(next.ptt.maxHoldMs, 45000);
  assert.equal(next.devReload, true);
  assert.equal(next.canvas.panelWidth, 640);
  assert.equal(next.ptt.modifier, 'right');
  assert.equal(next.ptt.holdDelayMs, 220);
  assert.equal(next.ptt.doubleTapMs, 300);
  assert.equal(next.muteShortcut, null);
  assert.equal(next.appearance.translucency, 0.45);
  for (const bad of [
    null, [], { allowedOrigin: 'https://other.example' }, { ptt: { maxHoldMs: 120000 } },
    { appearance: { translucency: 0.5, extra: 1 } }, { extra: true },
  ]) assert.throws(() => mergeSettings(current, bad));
});

test('saveConfig writes atomically with 0600 permissions, respects 0755 parent, and rejects unsafe parents/targets', t => {
  const root = mkdtempSync(join(tmpdir(), 'console-desktop-save-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sample = parseConfig({ allowedOrigin: 'https://voice.example', appearance: { translucency: 0.8 }, canvas: { panelWidth: 640 } });

  const newDir = join(root, 'created');
  const createdFile = join(newDir, 'config.json');
  saveConfig(createdFile, sample);
  assert.equal(lstatSync(newDir).mode & 0o777, 0o700);
  assert.equal(lstatSync(createdFile).mode & 0o777, 0o600);
  assert.deepEqual(loadConfig(createdFile), sample);
  assert.equal(loadConfig(createdFile).canvas.panelWidth, 640, 'a restart loads the chosen panel width from existing settings storage');
  assert.deepEqual(readdirSync(newDir), ['config.json']);

  const existing755 = join(root, 'existing755');
  mkdirSync(existing755, { mode: 0o755 });
  chmodSync(existing755, 0o755);
  const existingFile = join(existing755, 'config.json');
  writeFileSync(existingFile, JSON.stringify({ allowedOrigin: 'https://voice.example' }), { mode: 0o644 });
  chmodSync(existingFile, 0o644);
  saveConfig(existingFile, sample);
  assert.equal(lstatSync(existing755).mode & 0o777, 0o755, 'must not silently chmod owned 0755 parent');
  assert.equal(lstatSync(existingFile).mode & 0o777, 0o600, 'existing regular 0644 file migrates to 0600');

  const writableParent = join(root, 'writable');
  mkdirSync(writableParent);
  chmodSync(writableParent, 0o775);
  assert.throws(() => saveConfig(join(writableParent, 'config.json'), sample), /group- or world-writable/);
  chmodSync(writableParent, 0o777);
  assert.throws(() => saveConfig(join(writableParent, 'config.json'), sample), /group- or world-writable/);

  const symlinkParent = join(root, 'link-dir');
  symlinkSync(existing755, symlinkParent);
  assert.throws(() => saveConfig(join(symlinkParent, 'config.json'), sample), /Config directory is invalid/);

  const symlinkTarget = join(existing755, 'link.json');
  symlinkSync(existingFile, symlinkTarget);
  assert.throws(() => saveConfig(symlinkTarget, sample), /regular file/);

  const dirTarget = join(existing755, 'dir-as-file');
  mkdirSync(dirTarget);
  assert.throws(() => saveConfig(dirTarget, sample), /regular file/);

  const wrongUid = (typeof process.getuid === 'function' ? process.getuid() : 1000) + 1;
  assert.throws(() => saveConfig(existingFile, sample, { uid: wrongUid }), /owner is invalid/);
});

test('canvas settings reject malformed and out-of-range panel widths', () => {
  for (const canvas of [null, [], { extra: true }, { panelWidth: 279 }, { panelWidth: Number.MAX_SAFE_INTEGER + 1 },
    { panelWidth: '600' }, { panelWidth: NaN }, { panelWidth: 480.5 }]) {
    assert.throws(() => parseConfig({ allowedOrigin: 'https://voice.example', canvas }));
  }
});

test('legacy canvas widths migrate to the new minimum, and restore widths are validated', () => {
  assert.equal(parseConfig({ allowedOrigin: 'https://voice.example', canvas: { panelWidth: 280 } }).canvas.panelWidth, 360);
  for (const restoreWidth of [null, '600', 359, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => parseConfig({ allowedOrigin: 'https://voice.example', canvas: { restoreWidth } }));
  }
});

test('canvas full-screen mode is explicit, boolean and independent of width', () => {
  for (const fullScreen of [true, false]) {
    const config = parseConfig({ allowedOrigin: 'https://voice.example', canvas: { panelWidth: 531, fullScreen } });
    assert.equal(config.canvas.fullScreen, fullScreen);
    assert.equal(config.canvas.panelWidth, 531);
  }
  for (const fullScreen of [null, 1, 'true']) {
    assert.throws(() => parseConfig({ allowedOrigin: 'https://voice.example', canvas: { fullScreen } }));
  }
});


test('microphone defaults and selection persist through unrelated settings updates and a disk round trip', t => {
  const dir = mkdtempSync(join(tmpdir(), 'microphone-config-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const base = parseConfig({ allowedOrigin: 'https://voice.example' });
  assert.deepEqual(base.microphone, { deviceId: 'default' }); assert.equal(Object.isFrozen(base.microphone), true);
  const selected = mergeSettings(base, { microphone: { deviceId: 'fixture-usb-mic' } });
  const updated = mergeSettings(selected, { appearance: { translucency: 0.5 } });
  assert.equal(updated.microphone.deviceId, 'fixture-usb-mic');
  const file = join(dir, 'config.json'); saveConfig(file, updated); assert.equal(loadConfig(file).microphone.deviceId, 'fixture-usb-mic');
  assert.equal(lstatSync(file).mode & 0o777, 0o600);
  for (const microphone of [null, [], {}, { deviceId: '' }, { deviceId: 42 }, { deviceId: 'a'.repeat(1025) },
    { deviceId: 'bad\nvalue' }, { deviceId: ' spaced' }, { deviceId: 'valid', extra: true }]) {
    assert.throws(() => parseConfig({ ...base, microphone }));
    assert.throws(() => mergeSettings(base, { microphone }));
  }
});

test('canvas window geometry is bounded to 64 entries and 90-day expiry, rejects content/wasOpen fields, and survives mergeSettings', t => {
  const dir = mkdtempSync(join(tmpdir(), 'canvas-geom-config-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const origin = 'https://voice.example';
  const now = 1_800_000_000_000;
  let geom: CanvasWindowGeometryMap = {};
  for (let i = 0; i < MAX_CANVAS_GEOMETRY_ENTRIES + 5; i++) {
    geom = upsertCanvasWindowGeometry(geom, {
      origin,
      canvasId: `board-${i}`,
      bounds: { x: 100 + i, y: 120, width: 640, height: 700 },
      displayId: 2,
      maximized: i % 2 === 0,
      now: now + i * 1000,
    });
  }
  assert.equal(Object.keys(geom).length, MAX_CANVAS_GEOMETRY_ENTRIES, 'cache capped at 64 entries');
  assert.equal(getCanvasWindowGeometry(geom, { origin, canvasId: 'board-0', now: now + 70_000 }), null, 'oldest evicted');
  const latest = getCanvasWindowGeometry(geom, { origin, canvasId: 'board-68', now: now + 70_000 });
  assert.deepEqual(latest, { x: 168, y: 120, width: 640, height: 700, displayId: 2, maximized: true, updatedAtMs: now + 68_000 });
  assert.equal(getCanvasWindowGeometry(geom, { origin, canvasId: 'board-68', now: now + 68_000 + CANVAS_GEOMETRY_TTL_MS + 1 }), null, 'expires after 90 days');

  const file = join(dir, 'config.json');
  const saved = saveConfig(file, { allowedOrigin: origin, canvas: { panelWidth: 620, windowGeometry: geom } });
  assert.ok(saved.canvas.windowGeometry);
  assert.equal(Object.keys(saved.canvas.windowGeometry).length, MAX_CANVAS_GEOMETRY_ENTRIES);
  const merged = mergeSettings(loadConfig(file), { appearance: { translucency: 0.4 } });
  assert.deepEqual(merged.canvas.windowGeometry, saved.canvas.windowGeometry);

  const validKey = canvasGeometryKey(origin, 'chess');
  assert.ok(validKey);
  const validEntry = { x: 50, y: 60, width: 640, height: 700, displayId: 1, maximized: false, updatedAtMs: now };
  for (const badGeometry of [
    null, [],
    { 'bad-key': validEntry },
    { 'http://evil.example::chess': validEntry },
    { [`${origin}::UPPER`]: validEntry },
    { [validKey]: { ...validEntry, html: '<p>no</p>' } },
    { [validKey]: { ...validEntry, data: { move: 'e4' } } },
    { [validKey]: { ...validEntry, wasOpen: true } },
    { [validKey]: { ...validEntry, width: 359 } },
    { [validKey]: { ...validEntry, height: 9000 } },
    { [validKey]: { ...validEntry, maximized: 'yes' } },
  ]) {
    assert.throws(() => parseConfig({ allowedOrigin: origin, canvas: { windowGeometry: badGeometry } }));
  }
});

test('parseConfig and mergeSettings preserve exact user-facing validation messages without echoing local keys', () => {
  const origin = 'https://voice.example';
  const base = parseConfig({ allowedOrigin: origin });
  const validKey = canvasGeometryKey(origin, 'chess')!;
  const validEntry = { x: 50, y: 60, width: 640, height: 700, displayId: 1, maximized: false, updatedAtMs: 1_800_000_000_000 };

  const parseCases: ReadonlyArray<[string, unknown, string]> = [
    ['null root', null, 'Config must contain only allowedOrigin, muteShortcut, ptt, appearance, devReload, canvas and microphone.'],
    ['array root', [], 'Config must contain only allowedOrigin, muteShortcut, ptt, appearance, devReload, canvas and microphone.'],
    ['unknown root key', { allowedOrigin: origin, secretToken: 'leak' }, 'Config must contain only allowedOrigin, muteShortcut, ptt, appearance, devReload, canvas and microphone.'],
    ['unknown root key without origin', { secretToken: 'leak' }, 'Config must contain only allowedOrigin, muteShortcut, ptt, appearance, devReload, canvas and microphone.'],
    ['missing origin', {}, 'allowedOrigin must be an exact HTTP(S) origin.'],
    ['malformed origin', { allowedOrigin: 'not a url' }, 'allowedOrigin must be an exact HTTP(S) origin.'],
    ['insecure remote origin', { allowedOrigin: 'http://voice.example' }, 'allowedOrigin must be an exact HTTPS origin, or HTTP on 127.0.0.1, without a path or trailing slash.'],
    ['trailing slash origin', { allowedOrigin: 'https://voice.example/' }, 'allowedOrigin must be an exact HTTPS origin, or HTTP on 127.0.0.1, without a path or trailing slash.'],
    ['numeric muteShortcut', { allowedOrigin: origin, muteShortcut: 3 }, 'muteShortcut must be a modified letter, digit, or function-key Electron accelerator.'],
    ['repeated muteShortcut modifier', { allowedOrigin: origin, muteShortcut: 'Alt+Option+M' }, 'muteShortcut must not repeat modifiers.'],
    ['single-modifier letter muteShortcut', { allowedOrigin: origin, muteShortcut: 'Command+Q' }, 'muteShortcut with a letter key must use at least two distinct modifiers.'],
    ['reserved system muteShortcut', { allowedOrigin: origin, muteShortcut: 'Command+Shift+Q' }, 'muteShortcut conflicts with a reserved system shortcut.'],
    ['ptt null', { allowedOrigin: origin, ptt: null }, 'Invalid ptt settings.'],
    ['ptt unknown key', { allowedOrigin: origin, ptt: { secretKey: 1 } }, 'Invalid ptt settings.'],
    ['ptt invalid modifier', { allowedOrigin: origin, ptt: { modifier: 'all' } }, 'ptt.modifier must be left, right or either.'],
    ['ptt explicit undefined modifier', { allowedOrigin: origin, ptt: { modifier: undefined } }, 'ptt.modifier must be left, right or either.'],
    ['ptt holdDelayMs below min', { allowedOrigin: origin, ptt: { holdDelayMs: 0 } }, 'ptt.holdDelayMs must be an integer from 50 to 1000.'],
    ['ptt holdDelayMs above max', { allowedOrigin: origin, ptt: { holdDelayMs: 5000 } }, 'ptt.holdDelayMs must be an integer from 50 to 1000.'],
    ['ptt doubleTapMs below min', { allowedOrigin: origin, ptt: { doubleTapMs: 10 } }, 'ptt.doubleTapMs must be an integer from 100 to 1000.'],
    ['ptt maxHoldMs below min', { allowedOrigin: origin, ptt: { maxHoldMs: 999 } }, 'ptt.maxHoldMs must be an integer from 1000 to 600000.'],
    ['ptt holdDelayMs >= maxHoldMs', { allowedOrigin: origin, ptt: { holdDelayMs: 1000, maxHoldMs: 1000 } }, 'PTT activation must be shorter than maximum hold.'],
    ['appearance null', { allowedOrigin: origin, appearance: null }, 'Invalid appearance settings.'],
    ['appearance unknown key', { allowedOrigin: origin, appearance: { secretKey: 1 } }, 'Invalid appearance settings.'],
    ['appearance translucency out of range', { allowedOrigin: origin, appearance: { translucency: 1.01 } }, 'appearance.translucency must be a number from 0 to 1.'],
    ['microphone empty object', { allowedOrigin: origin, microphone: {} }, 'Invalid microphone settings.'],
    ['microphone unknown key', { allowedOrigin: origin, microphone: { deviceId: 'usb', secretKey: 1 } }, 'Invalid microphone settings.'],
    ['devReload non-boolean', { allowedOrigin: origin, devReload: 'yes' }, 'devReload must be a boolean.'],
    ['canvas unknown key', { allowedOrigin: origin, canvas: { secretKey: 1 } }, 'Invalid canvas settings.'],
    ['canvas panelWidth below legacy min', { allowedOrigin: origin, canvas: { panelWidth: 279 } }, `canvas.panelWidth must be an integer from ${MIN_PANEL_WIDTH} to ${MAX_PANEL_WIDTH}.`],
    ['canvas restoreWidth invalid', { allowedOrigin: origin, canvas: { restoreWidth: 359 } }, 'Invalid canvas restore width.'],
    ['canvas fullScreen non-boolean', { allowedOrigin: origin, canvas: { fullScreen: 'true' } }, 'Invalid canvas full-screen mode.'],
    ['canvas windowGeometry width invalid', { allowedOrigin: origin, canvas: { windowGeometry: { [validKey]: { ...validEntry, width: 100 } } } }, 'Invalid canvas window geometry.'],
    ['canvas windowGeometry extra key', { allowedOrigin: origin, canvas: { windowGeometry: { [validKey]: { ...validEntry, secretKey: 1 } } } }, 'Invalid canvas window geometry.'],
  ];

  for (const [label, input, expected] of parseCases) {
    assert.throws(
      () => parseConfig(input),
      error => {
        assert.ok(error instanceof Error, label);
        assert.equal(error.message, expected, label);
        assert.doesNotMatch(error.message, /secretToken|secretKey/, label);
        return true;
      },
      label,
    );
  }

  const mergeCases: ReadonlyArray<[string, unknown, string]> = [
    ['merge null', null, 'Settings update may change only muteShortcut, ptt, appearance and microphone.'],
    ['merge unknown key', { secretToken: 1 }, 'Settings update may change only muteShortcut, ptt, appearance and microphone.'],
    ['merge disallowed allowedOrigin', { allowedOrigin: 'https://other.example' }, 'Settings update may change only muteShortcut, ptt, appearance and microphone.'],
    ['merge ptt disallowed maxHoldMs', { ptt: { maxHoldMs: 120000 } }, 'Invalid ptt settings update.'],
    ['merge ptt holdDelayMs above max', { ptt: { holdDelayMs: 5000 } }, 'ptt.holdDelayMs must be an integer from 50 to 1000.'],
    ['merge ptt explicit undefined modifier', { ptt: { modifier: undefined } }, 'ptt.modifier must be left, right or either.'],
    ['merge ptt explicit undefined holdDelayMs', { ptt: { holdDelayMs: undefined } }, 'ptt.holdDelayMs must be an integer from 50 to 1000.'],
    ['merge ptt explicit undefined doubleTapMs', { ptt: { doubleTapMs: undefined } }, 'ptt.doubleTapMs must be an integer from 100 to 1000.'],
    ['merge appearance extra key', { appearance: { translucency: 0.5, secretKey: 1 } }, 'Invalid appearance settings update.'],
    ['merge appearance bad translucency', { appearance: { translucency: 2 } }, 'appearance.translucency must be a number from 0 to 1.'],
    ['merge microphone invalid', { microphone: { deviceId: '' } }, 'Invalid microphone settings.'],
    ['merge muteShortcut invalid', { muteShortcut: 'Command+Q' }, 'muteShortcut with a letter key must use at least two distinct modifiers.'],
  ];

  for (const [label, patch, expected] of mergeCases) {
    assert.throws(
      () => mergeSettings(base, patch),
      error => {
        assert.ok(error instanceof Error, label);
        assert.equal(error.message, expected, label);
        assert.doesNotMatch(error.message, /secretToken|secretKey/, label);
        return true;
      },
      label,
    );
  }
});
