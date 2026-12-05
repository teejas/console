import { chmodSync, closeSync, constants, fchmodSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { DEFAULT_PANEL_WIDTH, MAX_PANEL_WIDTH, MIN_PANEL_WIDTH } from './canvas-layout.mjs';
import { isValidCanvasId } from './canvas-security.mjs';

export const DEFAULT_SHORTCUT = 'CommandOrControl+Alt+Shift+M';
export const DEFAULT_PTT = Object.freeze({ modifier: 'either', holdDelayMs: 180, doubleTapMs: 300, maxHoldMs: 60000 });
export const DEFAULT_MICROPHONE = Object.freeze({ deviceId: 'default' });
export const validMicrophoneId = id => typeof id === 'string' && id.length > 0 && id.length <= 1024 && !/[\u0000-\u001f\u007f]/.test(id) && id.trim() === id;

export const DEFAULT_APPEARANCE = Object.freeze({ translucency: 0.7 });
export const MAX_CANVAS_GEOMETRY_ENTRIES = 64;
export const CANVAS_GEOMETRY_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const MIN_GEOMETRY_SIZE = 360;
const MAX_GEOMETRY_SIZE = 8000;
const MIN_GEOMETRY_COORD = -16000;
const MAX_GEOMETRY_COORD = 16000;
const GEOMETRY_KEYS = new Set(['x', 'y', 'width', 'height', 'displayId', 'maximized', 'updatedAtMs']);

function isCanonicalAllowedOrigin(value) {
  if (typeof value !== 'string') return false;
  let url;
  try { url = new URL(value); } catch { return false; }
  return value === url.origin && !url.username && !url.password
    && (url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === '127.0.0.1'));
}

export function canvasGeometryKey(origin, canvasId) {
  if (!isCanonicalAllowedOrigin(origin) || !isValidCanvasId(canvasId)) return null;
  return `${origin}::${canvasId}`;
}

function parseCanvasGeometryEntry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid canvas window geometry.');
  for (const key of Object.keys(raw)) {
    if (!GEOMETRY_KEYS.has(key)) throw new Error('Invalid canvas window geometry.');
  }
  const { x, y, width, height, displayId = null, maximized = false, updatedAtMs } = raw;
  if (![x, y, width, height].every(Number.isInteger)) throw new Error('Invalid canvas window geometry.');
  if (width < MIN_GEOMETRY_SIZE || width > MAX_GEOMETRY_SIZE || height < MIN_GEOMETRY_SIZE || height > MAX_GEOMETRY_SIZE) {
    throw new Error('Invalid canvas window geometry.');
  }
  if (x < MIN_GEOMETRY_COORD || x > MAX_GEOMETRY_COORD || y < MIN_GEOMETRY_COORD || y > MAX_GEOMETRY_COORD) {
    throw new Error('Invalid canvas window geometry.');
  }
  if (displayId !== null && !Number.isSafeInteger(displayId)) throw new Error('Invalid canvas window geometry.');
  if (typeof maximized !== 'boolean') throw new Error('Invalid canvas window geometry.');
  if (!Number.isSafeInteger(updatedAtMs) || updatedAtMs < 0) throw new Error('Invalid canvas window geometry.');
  return Object.freeze({ x, y, width, height, displayId, maximized, updatedAtMs });
}

export function parseCanvasWindowGeometry(input) {
  if (input === undefined) return undefined;
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid canvas window geometry.');
  const entries = Object.entries(input);
  if (entries.length > MAX_CANVAS_GEOMETRY_ENTRIES) throw new Error('Invalid canvas window geometry.');
  const out = {};
  for (const [key, raw] of entries) {
    const sep = key.lastIndexOf('::');
    if (sep <= 0) throw new Error('Invalid canvas window geometry.');
    const origin = key.slice(0, sep);
    const canvasId = key.slice(sep + 2);
    if (canvasGeometryKey(origin, canvasId) !== key) throw new Error('Invalid canvas window geometry.');
    out[key] = parseCanvasGeometryEntry(raw);
  }
  return Object.freeze(out);
}

export function getCanvasWindowGeometry(windowGeometry, { origin = '', canvasId = '', now = Date.now() } = {}) {
  const key = canvasGeometryKey(origin, canvasId);
  if (!key || !windowGeometry || !Object.hasOwn(windowGeometry, key)) return null;
  const entry = windowGeometry[key];
  if (!entry || now - entry.updatedAtMs > CANVAS_GEOMETRY_TTL_MS) return null;
  return entry;
}

export function upsertCanvasWindowGeometry(windowGeometry, { origin = '', canvasId = '', bounds = null, displayId = null, maximized = false, now = Date.now() } = {}) {
  const key = canvasGeometryKey(origin, canvasId);
  if (!key || !bounds) return windowGeometry ? { ...windowGeometry } : {};
  const entry = parseCanvasGeometryEntry({
    x: Math.round(bounds.x),
    y: Math.round(bounds.y),
    width: Math.min(MAX_GEOMETRY_SIZE, Math.max(MIN_GEOMETRY_SIZE, Math.round(bounds.width))),
    height: Math.min(MAX_GEOMETRY_SIZE, Math.max(MIN_GEOMETRY_SIZE, Math.round(bounds.height))),
    displayId: Number.isSafeInteger(displayId) ? displayId : null,
    maximized: Boolean(maximized),
    updatedAtMs: Math.max(0, Math.floor(now)),
  });
  const kept = [];
  if (windowGeometry && typeof windowGeometry === 'object') {
    for (const [existingKey, existing] of Object.entries(windowGeometry)) {
      if (existingKey === key) continue;
      if (existing && now - existing.updatedAtMs <= CANVAS_GEOMETRY_TTL_MS) {
        kept.push([existingKey, existing]);
      }
    }
  }
  kept.push([key, entry]);
  kept.sort((a, b) => b[1].updatedAtMs - a[1].updatedAtMs);
  const bounded = kept.slice(0, MAX_CANVAS_GEOMETRY_ENTRIES);
  return Object.freeze(Object.fromEntries(bounded));
}

export function defaultConfigPath(env = process.env) {
  return env.CONSOLE_DESKTOP_CONFIG || join(homedir(), '.config', 'console-desktop', 'config.json');
}

export function appearanceMetrics(translucency) {
  const t = typeof translucency === 'number' && Number.isFinite(translucency)
    ? Math.min(1, Math.max(0, Math.round(translucency * 100) / 100))
    : DEFAULT_APPEARANCE.translucency;
  const round4 = value => Math.round(value * 10000) / 10000;
  return Object.freeze({
    translucency: t,
    bgAlpha: round4(Math.pow(1 - t, 1.5)),
    panelAlpha: round4(1 - t),
    bubbleAlpha: round4(Math.pow(1 - t, 0.85)),
    controlAlpha: round4(Math.pow(1 - t, 0.65)),
  });
}

const MODIFIER_GROUPS = Object.freeze({
  CommandOrControl: 'meta', CmdOrCtrl: 'meta', Command: 'meta', Cmd: 'meta',
  Control: 'ctrl', Ctrl: 'ctrl',
  Alt: 'alt', Option: 'alt',
  Shift: 'shift',
  Super: 'super',
});
const SYSTEM_SHORTCUT_DENYLIST = new Set([
  'alt+F4',
  'meta+0', 'meta+1', 'meta+2', 'meta+3', 'meta+4', 'meta+5', 'meta+6', 'meta+7', 'meta+8', 'meta+9',
  'meta+shift+3', 'meta+shift+4', 'meta+shift+5', 'meta+shift+6',
  'meta+shift+N', 'meta+shift+P', 'meta+shift+Q', 'meta+shift+T', 'meta+shift+W', 'meta+shift+Z',
  'alt+meta+H', 'alt+meta+I', 'alt+meta+J', 'alt+meta+M', 'alt+meta+Q', 'alt+meta+W',
  'ctrl+meta+F', 'ctrl+meta+Q',
  'ctrl+shift+C', 'ctrl+shift+Q', 'ctrl+shift+V', 'ctrl+shift+W',
]);

function validateMuteShortcut(muteShortcut) {
  if (muteShortcut === null) return;
  if (typeof muteShortcut !== 'string' || muteShortcut.length > 120
      || !/^(?:(?:CommandOrControl|Command|Control|CmdOrCtrl|Cmd|Ctrl|Alt|Option|Shift|Super)\+)+(?:[A-Z0-9]|F(?:[1-9]|1[0-9]|2[0-4]))$/.test(muteShortcut)) {
    throw new Error('muteShortcut must be a modified letter, digit, or function-key Electron accelerator.');
  }
  const parts = muteShortcut.split('+');
  const key = parts.at(-1);
  const rawModifiers = parts.slice(0, -1);
  const modifiers = new Set(rawModifiers.map(token => MODIFIER_GROUPS[token]));
  if (modifiers.size !== rawModifiers.length) {
    throw new Error('muteShortcut must not repeat modifiers.');
  }
  if (modifiers.size < 2 && /^[A-Z]$/.test(key)) {
    throw new Error('muteShortcut with a letter key must use at least two distinct modifiers.');
  }
  const canonical = `${[...modifiers].sort().join('+')}+${key}`;
  if (SYSTEM_SHORTCUT_DENYLIST.has(canonical)) {
    throw new Error('muteShortcut conflicts with a reserved system shortcut.');
  }
}

export function parseConfig(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).some(key => !['allowedOrigin', 'muteShortcut', 'ptt', 'appearance', 'devReload', 'canvas', 'microphone'].includes(key))) {
    throw new Error('Config must contain only allowedOrigin, muteShortcut, ptt, appearance, devReload, canvas and microphone.');
  }
  let url;
  try { url = new URL(value.allowedOrigin); } catch { throw new Error('allowedOrigin must be an exact HTTP(S) origin.'); }
  if (typeof value.allowedOrigin !== 'string' || value.allowedOrigin !== url.origin
      || url.username || url.password
      || !(url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === '127.0.0.1'))) {
    throw new Error('allowedOrigin must be an exact HTTPS origin, or HTTP on 127.0.0.1, without a path or trailing slash.');
  }
  const muteShortcut = value.muteShortcut === undefined ? DEFAULT_SHORTCUT : value.muteShortcut;
  validateMuteShortcut(muteShortcut);
  const input = value.ptt === undefined ? {} : value.ptt;
  if (!input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).some(key => !Object.hasOwn(DEFAULT_PTT, key))) throw new Error('Invalid ptt settings.');
  const ptt = { ...DEFAULT_PTT, ...input };
  if (!['left', 'right', 'either'].includes(ptt.modifier)) throw new Error('ptt.modifier must be left, right or either.');
  for (const [key, min, max] of [['holdDelayMs', 50, 1000], ['doubleTapMs', 100, 1000], ['maxHoldMs', 1000, 600000]]) {
    if (!Number.isInteger(ptt[key]) || ptt[key] < min || ptt[key] > max) throw new Error(`ptt.${key} must be an integer from ${min} to ${max}.`);
  }
  if (ptt.holdDelayMs >= ptt.maxHoldMs) throw new Error('PTT activation must be shorter than maximum hold.');
  const appearanceInput = value.appearance === undefined ? {} : value.appearance;
  if (!appearanceInput || typeof appearanceInput !== 'object' || Array.isArray(appearanceInput)
      || Object.keys(appearanceInput).some(key => !Object.hasOwn(DEFAULT_APPEARANCE, key))) {
    throw new Error('Invalid appearance settings.');
  }
  const rawTranslucency = appearanceInput.translucency === undefined ? DEFAULT_APPEARANCE.translucency : appearanceInput.translucency;
  if (typeof rawTranslucency !== 'number' || !Number.isFinite(rawTranslucency) || rawTranslucency < 0 || rawTranslucency > 1) {
    throw new Error('appearance.translucency must be a number from 0 to 1.');
  }
  const microphoneInput = value.microphone === undefined ? DEFAULT_MICROPHONE : value.microphone;
  if (!microphoneInput || typeof microphoneInput !== 'object' || Array.isArray(microphoneInput)
      || Object.keys(microphoneInput).some(key => key !== 'deviceId') || !validMicrophoneId(microphoneInput.deviceId)) {
    throw new Error('Invalid microphone settings.');
  }
  const microphone = Object.freeze({ deviceId: microphoneInput.deviceId });
  const devReload = value.devReload === undefined ? false : value.devReload;
  if (typeof devReload !== 'boolean') throw new Error('devReload must be a boolean.');
  const appearance = Object.freeze({ translucency: Math.round(rawTranslucency * 100) / 100 });
  const canvasInput = value.canvas === undefined ? {} : value.canvas;
  if (!canvasInput || typeof canvasInput !== 'object' || Array.isArray(canvasInput)
      || Object.keys(canvasInput).some(key => !['panelWidth', 'restoreWidth', 'fullScreen', 'windowGeometry'].includes(key))) throw new Error('Invalid canvas settings.');
  const requestedWidth = canvasInput.panelWidth === undefined ? DEFAULT_PANEL_WIDTH : canvasInput.panelWidth;
  // Accept widths written by the previous 280 px minimum, then migrate them.
  const panelWidth = Number.isInteger(requestedWidth) && requestedWidth >= 280 ? Math.max(MIN_PANEL_WIDTH, requestedWidth) : requestedWidth;
  if (!Number.isSafeInteger(panelWidth) || panelWidth < MIN_PANEL_WIDTH || panelWidth > MAX_PANEL_WIDTH) {
    throw new Error(`canvas.panelWidth must be an integer from ${MIN_PANEL_WIDTH} to ${MAX_PANEL_WIDTH}.`);
  }
  const restoreWidth = canvasInput.restoreWidth;
  if (restoreWidth !== undefined && (!Number.isSafeInteger(restoreWidth) || restoreWidth < MIN_PANEL_WIDTH || restoreWidth > MAX_PANEL_WIDTH)) {
    throw new Error('Invalid canvas restore width.');
  }
  const fullScreen = canvasInput.fullScreen;
  if (fullScreen !== undefined && typeof fullScreen !== 'boolean') throw new Error('Invalid canvas full-screen mode.');
  const windowGeometry = parseCanvasWindowGeometry(canvasInput.windowGeometry);
  const canvas = Object.freeze({
    panelWidth,
    ...(fullScreen === undefined ? {} : { fullScreen }),
    ...(restoreWidth === undefined ? {} : { restoreWidth }),
    ...(windowGeometry === undefined ? {} : { windowGeometry }),
  });
  return Object.freeze({ allowedOrigin: url.origin, muteShortcut, ptt: Object.freeze(ptt), appearance, devReload, canvas, microphone });
}

export function mergeSettings(current, patch) {
  const base = parseConfig(current);
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)
      || Object.keys(patch).some(key => !['muteShortcut', 'ptt', 'appearance', 'microphone'].includes(key))) {
    throw new Error('Settings update may change only muteShortcut, ptt, appearance and microphone.');
  }
  let nextPtt = base.ptt;
  if (patch.ptt !== undefined) {
    if (!patch.ptt || typeof patch.ptt !== 'object' || Array.isArray(patch.ptt)
        || Object.keys(patch.ptt).some(key => !['modifier', 'holdDelayMs', 'doubleTapMs'].includes(key))) {
      throw new Error('Invalid ptt settings update.');
    }
    nextPtt = { ...base.ptt, ...patch.ptt, maxHoldMs: base.ptt.maxHoldMs };
  }
  let nextAppearance = base.appearance;
  if (patch.appearance !== undefined) {
    if (!patch.appearance || typeof patch.appearance !== 'object' || Array.isArray(patch.appearance)
        || Object.keys(patch.appearance).some(key => key !== 'translucency')) {
      throw new Error('Invalid appearance settings update.');
    }
    nextAppearance = { ...base.appearance, ...patch.appearance };
  }
  return parseConfig({
    allowedOrigin: base.allowedOrigin,
    muteShortcut: patch.muteShortcut === undefined ? base.muteShortcut : patch.muteShortcut,
    ptt: nextPtt,
    appearance: nextAppearance,
    devReload: base.devReload,
    canvas: base.canvas,
    microphone: patch.microphone === undefined ? base.microphone : patch.microphone,
  });
}

function checkParentDir(dir, uid) {
  let stat;
  try { stat = lstatSync(dir); } catch { throw new Error('Config directory is unavailable.'); }
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('Config directory is invalid.');
  if (typeof uid === 'number' && stat.uid !== uid) throw new Error('Config directory owner is invalid.');
  if ((stat.mode & 0o022) !== 0) throw new Error('Config directory must not be group- or world-writable.');
}

function checkTargetFile(filename, uid) {
  let stat;
  try { stat = lstatSync(filename); } catch (error) {
    if (error?.code === 'ENOENT') return;
    throw new Error('Config file cannot be inspected.');
  }
  if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('Config target must be a regular file.');
  if (typeof uid === 'number' && stat.uid !== uid) throw new Error('Config target owner is invalid.');
}

export function saveConfig(filename, value, { uid = typeof process.getuid === 'function' ? process.getuid() : undefined } = {}) {
  const validated = parseConfig(value);
  const dir = dirname(filename);
  let created = false;
  try { lstatSync(dir); } catch (error) {
    if (error?.code !== 'ENOENT') throw new Error('Config directory is unavailable.');
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      chmodSync(dir, 0o700);
      created = true;
    } catch { throw new Error('Could not create config directory.'); }
  }
  checkParentDir(dir, uid);
  checkTargetFile(filename, uid);
  const tempPath = join(dir, `.config.${randomBytes(12).toString('hex')}.tmp`);
  let fd;
  let tempCreated = false;
  try {
    fd = openSync(tempPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    tempCreated = true;
    fchmodSync(fd, 0o600);
    writeFileSync(fd, `${JSON.stringify(validated, null, 2)}\n`, 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    checkParentDir(dir, uid);
    checkTargetFile(filename, uid);
    renameSync(tempPath, filename);
    tempCreated = false;
    return validated;
  } catch (error) {
    if (fd !== undefined) { try { closeSync(fd); } catch {} }
    if (tempCreated) { try { unlinkSync(tempPath); } catch {} }
    if (error instanceof Error && /^Config /.test(error.message)) throw error;
    throw new Error(created ? 'Could not save new desktop config.' : 'Could not save desktop config.');
  }
}

export function loadConfig(filename = defaultConfigPath()) {
  let contents;
  try { contents = readFileSync(filename, 'utf8'); }
  catch { throw new Error('Cannot read desktop config. Copy desktop/config.example to ~/.config/console-desktop/config.json.'); }
  let value;
  try { value = JSON.parse(contents); } catch { throw new Error('Desktop config must be valid JSON.'); }
  return parseConfig(value);
}
