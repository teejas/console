import { chmodSync, closeSync, constants, fchmodSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import * as z from 'zod';
import { DEFAULT_PANEL_WIDTH, MAX_PANEL_WIDTH, MIN_PANEL_WIDTH } from './canvas-layout.ts';
import { isValidCanvasId } from './canvas-security.ts';
import type {
  CanvasWindowGeometryEntry,
  CanvasWindowGeometryMap,
  DesktopAppearanceConfig,
  DesktopCanvasConfig,
  DesktopConfig,
  DesktopMicrophoneConfig,
  DesktopPttConfig,
  GetCanvasWindowGeometryOptions,
  PttModifier,
  SaveConfigOptions,
  UpsertCanvasWindowGeometryOptions,
  VoiceDesktopAppearance,
} from './types.d.ts';

export const DEFAULT_SHORTCUT = 'CommandOrControl+Alt+Shift+M';
export const DEFAULT_PTT: DesktopPttConfig = Object.freeze({ modifier: 'either', holdDelayMs: 180, doubleTapMs: 300, maxHoldMs: 60000 });
export const DEFAULT_MICROPHONE: DesktopMicrophoneConfig = Object.freeze({ deviceId: 'default' });
export const validMicrophoneId = (id: unknown): id is string => typeof id === 'string' && id.length > 0 && id.length <= 1024 && !/[\u0000-\u001f\u007f]/.test(id) && id.trim() === id;

export const DEFAULT_APPEARANCE: DesktopAppearanceConfig = Object.freeze({ translucency: 0.7 });
export const MAX_CANVAS_GEOMETRY_ENTRIES = 64;
export const CANVAS_GEOMETRY_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const LEGACY_MIN_PANEL_WIDTH = 280;
const MIN_GEOMETRY_SIZE = 360;
const MAX_GEOMETRY_SIZE = 8000;
const MIN_GEOMETRY_COORD = -16000;
const MAX_GEOMETRY_COORD = 16000;

function isCanonicalAllowedOrigin(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  let url: URL;
  try { url = new URL(value); } catch { return false; }
  return value === url.origin && !url.username && !url.password
    && (url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === '127.0.0.1'));
}

export function canvasGeometryKey(origin: unknown, canvasId: unknown): string | null {
  if (!isCanonicalAllowedOrigin(origin) || !isValidCanvasId(canvasId)) return null;
  return `${origin}::${canvasId}`;
}

const INVALID_GEOMETRY_ERROR = 'Invalid canvas window geometry.';
const TRANSLUCENCY_ERROR = 'appearance.translucency must be a number from 0 to 1.';
const PANEL_WIDTH_ERROR = `canvas.panelWidth must be an integer from ${MIN_PANEL_WIDTH} to ${MAX_PANEL_WIDTH}.`;

function intRangeSchema(min: number, max: number, message: string): z.ZodNumber {
  return z.number({ error: message }).int({ error: message }).min(min, { error: message }).max(max, { error: message });
}

const CanvasWindowGeometryEntrySchema = z.strictObject({
  x: intRangeSchema(MIN_GEOMETRY_COORD, MAX_GEOMETRY_COORD, INVALID_GEOMETRY_ERROR),
  y: intRangeSchema(MIN_GEOMETRY_COORD, MAX_GEOMETRY_COORD, INVALID_GEOMETRY_ERROR),
  width: intRangeSchema(MIN_GEOMETRY_SIZE, MAX_GEOMETRY_SIZE, INVALID_GEOMETRY_ERROR),
  height: intRangeSchema(MIN_GEOMETRY_SIZE, MAX_GEOMETRY_SIZE, INVALID_GEOMETRY_ERROR),
  displayId: z.number({ error: INVALID_GEOMETRY_ERROR }).int({ error: INVALID_GEOMETRY_ERROR })
    .refine(Number.isSafeInteger, { error: INVALID_GEOMETRY_ERROR })
    .nullable()
    .optional()
    .default(null),
  maximized: z.boolean({ error: INVALID_GEOMETRY_ERROR }).optional().default(false),
  updatedAtMs: z.number({ error: INVALID_GEOMETRY_ERROR }).int({ error: INVALID_GEOMETRY_ERROR })
    .min(0, { error: INVALID_GEOMETRY_ERROR })
    .refine(Number.isSafeInteger, { error: INVALID_GEOMETRY_ERROR }),
}, { error: INVALID_GEOMETRY_ERROR });

const CanvasWindowGeometryMapSchema = z.record(z.string(), CanvasWindowGeometryEntrySchema, {
  error: INVALID_GEOMETRY_ERROR,
}).superRefine((record, ctx) => {
  const keys = Object.keys(record);
  if (keys.length > MAX_CANVAS_GEOMETRY_ENTRIES) {
    ctx.addIssue({ code: 'custom', message: INVALID_GEOMETRY_ERROR });
    return;
  }
  for (const key of keys) {
    const sep = key.lastIndexOf('::');
    if (sep <= 0) {
      ctx.addIssue({ code: 'custom', message: INVALID_GEOMETRY_ERROR });
      return;
    }
    const origin = key.slice(0, sep);
    const canvasId = key.slice(sep + 2);
    if (canvasGeometryKey(origin, canvasId) !== key) {
      ctx.addIssue({ code: 'custom', message: INVALID_GEOMETRY_ERROR });
      return;
    }
  }
});

function parseCanvasGeometryEntry(raw: unknown): CanvasWindowGeometryEntry {
  const parsed = CanvasWindowGeometryEntrySchema.safeParse(raw);
  if (!parsed.success) throw new Error('Invalid canvas window geometry.');
  return Object.freeze(parsed.data);
}

export function parseCanvasWindowGeometry(input: unknown): CanvasWindowGeometryMap | undefined {
  if (input === undefined) return undefined;
  const parsed = CanvasWindowGeometryMapSchema.safeParse(input);
  if (!parsed.success) throw new Error('Invalid canvas window geometry.');
  const out: Record<string, CanvasWindowGeometryEntry> = {};
  for (const [key, entry] of Object.entries(parsed.data)) {
    out[key] = Object.freeze(entry);
  }
  return Object.freeze(out);
}

export function getCanvasWindowGeometry(
  windowGeometry: CanvasWindowGeometryMap | null | undefined,
  { origin = '', canvasId = '', now = Date.now() }: GetCanvasWindowGeometryOptions = {},
): CanvasWindowGeometryEntry | null {
  const key = canvasGeometryKey(origin, canvasId);
  if (!key || !windowGeometry || !Object.hasOwn(windowGeometry, key)) return null;
  const entry = windowGeometry[key];
  if (!entry || now - entry.updatedAtMs > CANVAS_GEOMETRY_TTL_MS) return null;
  return entry;
}

export function upsertCanvasWindowGeometry(
  windowGeometry: CanvasWindowGeometryMap | null | undefined,
  { origin = '', canvasId = '', bounds = null, displayId = null, maximized = false, now = Date.now() }: UpsertCanvasWindowGeometryOptions = {},
): CanvasWindowGeometryMap {
  const key = canvasGeometryKey(origin, canvasId);
  if (!key || !bounds) return windowGeometry ? { ...windowGeometry } : {};
  const entry = parseCanvasGeometryEntry({
    x: Math.round(bounds.x),
    y: Math.round(bounds.y),
    width: Math.min(MAX_GEOMETRY_SIZE, Math.max(MIN_GEOMETRY_SIZE, Math.round(bounds.width))),
    height: Math.min(MAX_GEOMETRY_SIZE, Math.max(MIN_GEOMETRY_SIZE, Math.round(bounds.height))),
    displayId: typeof displayId === 'number' && Number.isSafeInteger(displayId) ? displayId : null,
    maximized: Boolean(maximized),
    updatedAtMs: Math.max(0, Math.floor(now)),
  });
  const kept: Array<[string, CanvasWindowGeometryEntry]> = [];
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

export function defaultConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.CONSOLE_DESKTOP_CONFIG || join(homedir(), '.config', 'console-desktop', 'config.json');
}

export function appearanceMetrics(translucency: unknown): VoiceDesktopAppearance {
  const t = typeof translucency === 'number' && Number.isFinite(translucency)
    ? Math.min(1, Math.max(0, Math.round(translucency * 100) / 100))
    : DEFAULT_APPEARANCE.translucency;
  const round4 = (value: number): number => Math.round(value * 10000) / 10000;
  return Object.freeze({
    translucency: t,
    bgAlpha: round4(Math.pow(1 - t, 1.5)),
    panelAlpha: round4(1 - t),
    bubbleAlpha: round4(Math.pow(1 - t, 0.85)),
    controlAlpha: round4(Math.pow(1 - t, 0.65)),
  });
}

const MODIFIER_GROUPS: Readonly<Record<string, string>> = Object.freeze({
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

function validateMuteShortcut(muteShortcut: unknown): string | null {
  if (muteShortcut === null) return null;
  if (typeof muteShortcut !== 'string' || muteShortcut.length > 120
      || !/^(?:(?:CommandOrControl|Command|Control|CmdOrCtrl|Cmd|Ctrl|Alt|Option|Shift|Super)\+)+(?:[A-Z0-9]|F(?:[1-9]|1[0-9]|2[0-4]))$/.test(muteShortcut)) {
    return 'muteShortcut must be a modified letter, digit, or function-key Electron accelerator.';
  }
  const parts = muteShortcut.split('+');
  const key = parts.at(-1) ?? '';
  const rawModifiers = parts.slice(0, -1);
  const modifiers = new Set(rawModifiers.map(token => MODIFIER_GROUPS[token]));
  if (modifiers.size !== rawModifiers.length) {
    return 'muteShortcut must not repeat modifiers.';
  }
  if (modifiers.size < 2 && /^[A-Z]$/.test(key)) {
    return 'muteShortcut with a letter key must use at least two distinct modifiers.';
  }
  const canonical = `${[...modifiers].sort().join('+')}+${key}`;
  if (SYSTEM_SHORTCUT_DENYLIST.has(canonical)) {
    return 'muteShortcut conflicts with a reserved system shortcut.';
  }
  return null;
}

const PttModifierSchema = z.enum(['left', 'right', 'either'] as const satisfies readonly PttModifier[], {
  error: 'ptt.modifier must be left, right or either.',
});

const AllowedOriginSchema = z.unknown().superRefine((value, ctx) => {
  let url: URL;
  try { url = new URL(value as string); } catch {
    ctx.addIssue({ code: 'custom', message: 'allowedOrigin must be an exact HTTP(S) origin.' });
    return;
  }
  if (typeof value !== 'string' || value !== url.origin
      || url.username || url.password
      || !(url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === '127.0.0.1'))) {
    ctx.addIssue({ code: 'custom', message: 'allowedOrigin must be an exact HTTPS origin, or HTTP on 127.0.0.1, without a path or trailing slash.' });
  }
}).transform(value => new URL(value as string).origin);

const MuteShortcutSchema = z.union([z.string(), z.null()], {
  error: 'muteShortcut must be a modified letter, digit, or function-key Electron accelerator.',
}).superRefine((value, ctx) => {
  const shortcutError = validateMuteShortcut(value);
  if (shortcutError) ctx.addIssue({ code: 'custom', message: shortcutError });
});

const DesktopPttObjectSchema = z.strictObject({
  modifier: PttModifierSchema,
  holdDelayMs: intRangeSchema(50, 1000, 'ptt.holdDelayMs must be an integer from 50 to 1000.'),
  doubleTapMs: intRangeSchema(100, 1000, 'ptt.doubleTapMs must be an integer from 100 to 1000.'),
  maxHoldMs: intRangeSchema(1000, 600000, 'ptt.maxHoldMs must be an integer from 1000 to 600000.'),
}, { error: 'Invalid ptt settings.' }).superRefine((ptt, ctx) => {
  if (ptt.holdDelayMs >= ptt.maxHoldMs) {
    ctx.addIssue({ code: 'custom', message: 'PTT activation must be shorter than maximum hold.' });
  }
});

const DesktopPttSchema = z.preprocess(
  raw => (raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...DEFAULT_PTT, ...raw } : raw),
  DesktopPttObjectSchema,
);

const DesktopAppearanceSchema = z.strictObject({
  translucency: z.number({ error: TRANSLUCENCY_ERROR })
    .min(0, { error: TRANSLUCENCY_ERROR })
    .max(1, { error: TRANSLUCENCY_ERROR })
    .default(DEFAULT_APPEARANCE.translucency),
}, { error: 'Invalid appearance settings.' });

const DesktopMicrophoneSchema = z.strictObject({
  deviceId: z.string({ error: 'Invalid microphone settings.' })
    .refine(validMicrophoneId, { error: 'Invalid microphone settings.' }),
}, { error: 'Invalid microphone settings.' });

const DesktopCanvasSchema = z.strictObject({
  panelWidth: z.number({ error: PANEL_WIDTH_ERROR })
    .int({ error: PANEL_WIDTH_ERROR })
    .min(LEGACY_MIN_PANEL_WIDTH, { error: PANEL_WIDTH_ERROR })
    .max(MAX_PANEL_WIDTH, { error: PANEL_WIDTH_ERROR })
    .transform(width => Math.max(MIN_PANEL_WIDTH, width))
    .optional()
    .default(DEFAULT_PANEL_WIDTH),
  restoreWidth: intRangeSchema(MIN_PANEL_WIDTH, MAX_PANEL_WIDTH, 'Invalid canvas restore width.').optional(),
  fullScreen: z.boolean({ error: 'Invalid canvas full-screen mode.' }).optional(),
  windowGeometry: CanvasWindowGeometryMapSchema.optional(),
}, { error: 'Invalid canvas settings.' });

export const DesktopConfigSchema = z.strictObject({
  allowedOrigin: AllowedOriginSchema,
  muteShortcut: MuteShortcutSchema.optional().default(DEFAULT_SHORTCUT),
  ptt: DesktopPttSchema.optional().default(DEFAULT_PTT),
  appearance: DesktopAppearanceSchema.optional().default(DEFAULT_APPEARANCE),
  microphone: DesktopMicrophoneSchema.optional().default(DEFAULT_MICROPHONE),
  devReload: z.boolean({ error: 'devReload must be a boolean.' }).optional().default(false),
  canvas: DesktopCanvasSchema.optional().default({ panelWidth: DEFAULT_PANEL_WIDTH }),
}, {
  error: 'Config must contain only allowedOrigin, muteShortcut, ptt, appearance, devReload, canvas and microphone.',
});

export const DesktopSettingsPatchSchema = z.strictObject({
  muteShortcut: z.unknown().optional(),
  ptt: z.strictObject({
    modifier: z.unknown().optional(),
    holdDelayMs: z.unknown().optional(),
    doubleTapMs: z.unknown().optional(),
  }, { error: 'Invalid ptt settings update.' }).optional(),
  appearance: z.strictObject({
    translucency: z.unknown().optional(),
  }, { error: 'Invalid appearance settings update.' }).optional(),
  microphone: z.unknown().optional(),
}, {
  error: 'Settings update may change only muteShortcut, ptt, appearance and microphone.',
});

function pickPrimaryIssue(issues: readonly z.core.$ZodIssue[]): z.core.$ZodIssue | undefined {
  const rootUnrecognized = issues.find(issue => issue.code === 'unrecognized_keys' && issue.path.length === 0);
  if (rootUnrecognized) return rootUnrecognized;
  const first = issues[0];
  if (!first) return undefined;
  if (first.path.length > 1) {
    const parentUnrecognized = issues.find(
      issue => issue.code === 'unrecognized_keys' && issue.path.length === 1 && issue.path[0] === first.path[0],
    );
    if (parentUnrecognized) return parentUnrecognized;
  }
  return first;
}

export function parseConfig(value: unknown): DesktopConfig {
  const parsed = DesktopConfigSchema.safeParse(value);
  if (!parsed.success) {
    throw new Error(pickPrimaryIssue(parsed.error.issues)?.message || 'Invalid desktop config.');
  }
  const data = parsed.data;
  const appearance: DesktopAppearanceConfig = Object.freeze({
    translucency: Math.round(data.appearance.translucency * 100) / 100,
  });
  const microphone: DesktopMicrophoneConfig = Object.freeze({ deviceId: data.microphone.deviceId });
  const ptt: DesktopPttConfig = Object.freeze({ ...data.ptt });
  const frozenGeometry = parseCanvasWindowGeometry(data.canvas.windowGeometry);
  const canvas: DesktopCanvasConfig = Object.freeze({
    panelWidth: data.canvas.panelWidth,
    ...(data.canvas.fullScreen === undefined ? {} : { fullScreen: data.canvas.fullScreen }),
    ...(data.canvas.restoreWidth === undefined ? {} : { restoreWidth: data.canvas.restoreWidth }),
    ...(frozenGeometry === undefined ? {} : { windowGeometry: frozenGeometry }),
  });
  return Object.freeze({
    allowedOrigin: data.allowedOrigin,
    muteShortcut: data.muteShortcut,
    ptt,
    appearance,
    devReload: data.devReload,
    canvas,
    microphone,
  });
}

export function mergeSettings(current: unknown, patch: unknown): DesktopConfig {
  const base = parseConfig(current);
  const parsedPatch = DesktopSettingsPatchSchema.safeParse(patch);
  if (!parsedPatch.success) {
    throw new Error(pickPrimaryIssue(parsedPatch.error.issues)?.message || 'Invalid desktop settings update.');
  }
  const rawPatch = patch as Record<string, unknown>;
  const nextPtt = rawPatch.ptt === undefined
    ? base.ptt
    : { ...base.ptt, ...(rawPatch.ptt as Record<string, unknown>), maxHoldMs: base.ptt.maxHoldMs };
  const nextAppearance = rawPatch.appearance === undefined
    ? base.appearance
    : { ...base.appearance, ...(rawPatch.appearance as Record<string, unknown>) };
  return parseConfig({
    allowedOrigin: base.allowedOrigin,
    muteShortcut: rawPatch.muteShortcut === undefined ? base.muteShortcut : rawPatch.muteShortcut,
    ptt: nextPtt,
    appearance: nextAppearance,
    devReload: base.devReload,
    canvas: base.canvas,
    microphone: rawPatch.microphone === undefined ? base.microphone : rawPatch.microphone,
  });
}

function errorCode(error: unknown): string | undefined {
  return error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined;
}

function checkParentDir(dir: string, uid: number | undefined): void {
  let stat;
  try { stat = lstatSync(dir); } catch { throw new Error('Config directory is unavailable.'); }
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('Config directory is invalid.');
  if (typeof uid === 'number' && stat.uid !== uid) throw new Error('Config directory owner is invalid.');
  if ((stat.mode & 0o022) !== 0) throw new Error('Config directory must not be group- or world-writable.');
}

function checkTargetFile(filename: string, uid: number | undefined): void {
  let stat;
  try { stat = lstatSync(filename); } catch (error: unknown) {
    if (errorCode(error) === 'ENOENT') return;
    throw new Error('Config file cannot be inspected.');
  }
  if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('Config target must be a regular file.');
  if (typeof uid === 'number' && stat.uid !== uid) throw new Error('Config target owner is invalid.');
}

export function saveConfig(
  filename: string,
  value: unknown,
  { uid = typeof process.getuid === 'function' ? process.getuid() : undefined }: SaveConfigOptions = {},
): DesktopConfig {
  const validated = parseConfig(value);
  const dir = dirname(filename);
  let created = false;
  try { lstatSync(dir); } catch (error: unknown) {
    if (errorCode(error) !== 'ENOENT') throw new Error('Config directory is unavailable.');
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      chmodSync(dir, 0o700);
      created = true;
    } catch { throw new Error('Could not create config directory.'); }
  }
  checkParentDir(dir, uid);
  checkTargetFile(filename, uid);
  const tempPath = join(dir, `.config.${randomBytes(12).toString('hex')}.tmp`);
  let fd: number | undefined;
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
  } catch (error: unknown) {
    if (fd !== undefined) { try { closeSync(fd); } catch {} }
    if (tempCreated) { try { unlinkSync(tempPath); } catch {} }
    if (error instanceof Error && /^Config /.test(error.message)) throw error;
    throw new Error(created ? 'Could not save new desktop config.' : 'Could not save desktop config.');
  }
}

export function loadConfig(filename: string = defaultConfigPath()): DesktopConfig {
  let contents: string;
  try { contents = readFileSync(filename, 'utf8'); }
  catch { throw new Error('Cannot read desktop config. Copy desktop/config.example to ~/.config/console-desktop/config.json.'); }
  let value: unknown;
  try { value = JSON.parse(contents); } catch { throw new Error('Desktop config must be valid JSON.'); }
  return parseConfig(value);
}
