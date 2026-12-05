import { closeSync, constants, existsSync, fchmodSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, watch, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, isAbsolute, join } from 'node:path';
import type {
  CreateDevReloaderOptions,
  DevReloadAction,
  DevReloadEnabledOptions,
  DevReloader,
  DevReloadWatcher,
  RectBounds,
  TimerHandle,
} from './types.d.ts';

export const DEFAULT_DEBOUNCE_MS = 1500;
const WATCH_DIRS = ['dist', 'main', 'preload', 'build'] as const;

export function isDevReloadEnabled({ config, argv = [], isPackaged = false }: DevReloadEnabledOptions = {}): boolean {
  return isPackaged !== true && (config?.devReload === true || (Array.isArray(argv) && argv.includes('--dev-reload')));
}

export function classifyChange(relativePath: unknown): DevReloadAction | null {
  if (typeof relativePath !== 'string' || !relativePath) return null;
  const normalized = relativePath.replace(/\\/g, '/').replace(/^(?:\.\/|\/)+/, '');
  if (!normalized || normalized.split('/').includes('..') || /(?:^|\/)\.[^/]+$/.test(normalized)) return null;
  if (normalized === 'build/ptt-helper') return 'respawn-helper';
  if (normalized === 'package.json' || /^(?:dist|main)\/[^/]+\.mjs$/.test(normalized)) return 'relaunch';
  if (/^(?:dist|preload)\/[^/]+\.(?:cjs|html|css|js)$/.test(normalized)) return 'reload';
  return null;
}

export function parseWindowBounds(value: unknown): Readonly<RectBounds> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { x, y, width, height } = value as Record<string, unknown>;
  if (typeof x !== 'number' || typeof y !== 'number' || typeof width !== 'number' || typeof height !== 'number') return null;
  if (![x, y, width, height].every(Number.isInteger)) return null;
  if (width < 400 || width > 8000 || height < 300 || height > 8000) return null;
  if (x < -16000 || x > 16000 || y < -16000 || y > 16000) return null;
  return Object.freeze({ x, y, width, height });
}

export function loadWindowBounds(filename: string): Readonly<RectBounds> | null {
  try {
    return parseWindowBounds(JSON.parse(readFileSync(filename, 'utf8')));
  } catch { return null; }
}

export function saveWindowBounds(filename: string, value: unknown): boolean {
  const bounds = parseWindowBounds(value);
  if (!bounds) return false;
  const dir = dirname(filename);
  let fd: number | undefined;
  let tempPath: string | undefined;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      const stat = lstatSync(filename);
      if (stat.isSymbolicLink() || !stat.isFile()) return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOENT') return false;
    }
    tempPath = join(dir, `.bounds.${randomBytes(8).toString('hex')}.tmp`);
    fd = openSync(tempPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    fchmodSync(fd, 0o600);
    writeFileSync(fd, `${JSON.stringify(bounds)}\n`, 'utf8');
    closeSync(fd);
    fd = undefined;
    renameSync(tempPath, filename);
    tempPath = undefined;
    return true;
  } catch {
    if (fd !== undefined) { try { closeSync(fd); } catch {} }
    if (tempPath) { try { unlinkSync(tempPath); } catch {} }
    return false;
  }
}

export function createDevReloader({
  appDir,
  watchImpl = watch,
  existsImpl = existsSync,
  debounceMs = DEFAULT_DEBOUNCE_MS,
  isBusy,
  onRelaunch,
  onReload,
  onRespawnHelper,
  onDeferred = () => {},
  onLog = () => {},
  setTimer = setTimeout,
  clearTimer = clearTimeout,
}: CreateDevReloaderOptions): DevReloader {
  if (!isAbsolute(appDir)) throw new Error('Dev reload requires an absolute app directory.');
  const watchers: DevReloadWatcher[] = [];
  const pending = new Set<DevReloadAction>();
  let timer: TimerHandle;
  let waitingDebounce = false;
  let deferred = false;
  let stopped = false;
  let executing = false;

  const closeWatchers = (): void => {
    while (watchers.length) {
      const watcher = watchers.pop();
      try { watcher?.close?.(); } catch {}
    }
  };

  const attemptApply = (): boolean => {
    if (stopped || executing || waitingDebounce || pending.size === 0) return false;
    if (isBusy()) {
      if (!deferred) {
        deferred = true;
        onDeferred(true);
        onLog('deferred');
      }
      return false;
    }
    const actions = new Set(pending);
    pending.clear();
    if (deferred) {
      deferred = false;
      onDeferred(false);
    }
    executing = true;
    const finish = (): void => {
      executing = false;
      if (!stopped && !waitingDebounce && pending.size > 0) attemptApply();
    };
    if (actions.has('relaunch')) {
      stopped = true;
      closeWatchers();
      onLog('relaunch');
      Promise.resolve().then(() => onRelaunch()).catch(() => {});
      return true;
    }
    const run = async (): Promise<void> => {
      if (actions.has('respawn-helper')) {
        onLog('respawn-helper');
        await onRespawnHelper();
      }
      if (actions.has('reload')) {
        onLog('reload');
        await onReload();
      }
    };
    void run().catch(() => {}).finally(finish);
    return true;
  };

  const recordChange = (relativePath: string): DevReloadAction | null => {
    if (stopped) return null;
    const action = classifyChange(relativePath);
    if (!action) return null;
    pending.add(action);
    clearTimer(timer);
    waitingDebounce = true;
    timer = setTimer(() => {
      waitingDebounce = false;
      timer = undefined;
      attemptApply();
    }, debounceMs);
    return action;
  };

  const addWatcher = (targetDir: string, prefix: string): void => {
    if (!existsImpl(targetDir)) return;
    try {
      const watcher = watchImpl(targetDir, { persistent: false }, (_eventType, filename) => {
        if (!filename) return;
        const name = String(filename);
        recordChange(prefix ? `${prefix}/${name}` : name);
      });
      watcher.on?.('error', () => {});
      watchers.push(watcher);
    } catch {}
  };

  addWatcher(appDir, '');
  for (const subdir of WATCH_DIRS) addWatcher(join(appDir, subdir), subdir);

  return Object.freeze({
    recordChange,
    flush: () => attemptApply(),
    stop() {
      stopped = true;
      waitingDebounce = false;
      clearTimer(timer);
      timer = undefined;
      pending.clear();
      if (deferred) {
        deferred = false;
        onDeferred(false);
      }
      closeWatchers();
    },
  });
}
