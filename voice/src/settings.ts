import { lstatSync, watch, type FSWatcher } from 'node:fs';
import path from 'node:path';
import { loadPrivateFile } from './config.ts';
import { ensureStateDirectory, writePrivateJson } from './private-state.ts';
import { DEFAULT_SETTINGS, SETTINGS_RANGES, SettingsValidationError, validateSettings } from './settings-schema.ts';
import type { VoiceSettingsValues } from './settings-schema.ts';
import type { TelemetryClient } from './telemetry.ts';

export interface SettingsLogEntry {
  event: string;
  source: string;
  reason?: string;
  errors?: Record<string, string>;
  changes?: Record<string, { old: unknown; new: unknown }>;
}

interface SettingsOptions {
  file: string;
  log?: (entry: SettingsLogEntry) => void;
  debounceMs?: number;
  pollIntervalMs?: number;
  defaults?: Readonly<VoiceSettingsValues>;
  telemetry?: Pick<TelemetryClient, 'log'> | null;
}

export function readSettingsFile(file: string, { previous = DEFAULT_SETTINGS, defaults = DEFAULT_SETTINGS, onRejected = () => {} }: { previous?: Readonly<VoiceSettingsValues>; defaults?: Readonly<VoiceSettingsValues>; onRejected?: (error: unknown) => void } = {}) {
  try {
    try { lstatSync(file); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return defaults;
    }
    ensureStateDirectory(path.dirname(file), { create: false });
    const content = loadPrivateFile(file, { label: 'voice settings', exactMode: 0o600, requireOwner: true });
    return validateSettings(JSON.parse(content), defaults);
  } catch (error) { onRejected(error); return previous; }
}

export class VoiceSettings {
  declare file: string;
  declare log: NonNullable<SettingsOptions['log']>;
  declare debounceMs: number;
  declare defaults: Readonly<VoiceSettingsValues>;
  declare values: Readonly<VoiceSettingsValues>;
  declare telemetry: SettingsOptions['telemetry'];
  declare closed: boolean;
  declare listeners: Set<(values: Readonly<VoiceSettingsValues>) => void>;
  declare watcher: FSWatcher | null | undefined;
  declare timer: ReturnType<typeof setTimeout> | null | undefined;
  declare retryTimer: ReturnType<typeof setTimeout> | undefined;
  declare pollTimer: ReturnType<typeof setInterval>;
  declare observedFingerprint: string;
  constructor({ file, log = () => {}, debounceMs = 150, pollIntervalMs = 2000, defaults = DEFAULT_SETTINGS, telemetry = null }: SettingsOptions) {
    this.file = path.resolve(file); this.log = log; this.debounceMs = debounceMs;
    this.defaults = defaults; this.values = defaults; this.telemetry = telemetry; this.closed = false; this.listeners = new Set();
    this.reload(); this.startWatching();
    this.pollTimer = setInterval(() => this.checkForChanges(), pollIntervalMs);
    this.pollTimer.unref?.();
  }

  snapshot() { return this.values; }
  subscribe(listener: (values: Readonly<VoiceSettingsValues>) => void) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  describe() { return { values: this.values, defaults: this.defaults, ranges: SETTINGS_RANGES }; }

  reportRejected(source: string, error: unknown) {
    const reason = error instanceof SettingsValidationError ? 'validation' : error instanceof SyntaxError ? 'invalid_json' : 'unsafe_or_unreadable_file';
    this.log({ event: 'settings.rejected', source, reason,
      ...(error instanceof SettingsValidationError ? { errors: Object.fromEntries(
        Object.entries(error.errors).filter(([key]) => Object.hasOwn(DEFAULT_SETTINGS, key) || key === 'settings')) } : {}) });
    this.telemetry?.log?.('settings.rejected', { error_class: reason });
  }

  swap(values: Readonly<VoiceSettingsValues>, source: string) {
    const changes = Object.fromEntries((Object.keys(DEFAULT_SETTINGS) as (keyof VoiceSettingsValues)[]).filter(key => this.values[key] !== values[key])
      .map(key => [key, { old: this.values[key], new: values[key] }]));
    if (!Object.keys(changes).length) return;
    this.values = values;
    this.log({ event: 'settings.changed', source, changes });
    this.telemetry?.log?.('settings.changed', { 'executor.transport': values.orchTransport });
    for (const listener of this.listeners) listener(values);
  }

  readFingerprint() {
    try {
      const file = lstatSync(this.file), directory = lstatSync(path.dirname(this.file));
      return JSON.stringify([file.mtimeMs, file.size, file.ino, file.ctimeMs, directory.mode, directory.uid]);
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unavailable';
    }
  }

  checkForChanges() {
    if (this.closed) return;
    const fingerprint = this.readFingerprint();
    if (fingerprint === this.observedFingerprint) return;
    this.observedFingerprint = fingerprint;
    clearTimeout(this.timer!);
    this.timer = setTimeout(() => { this.timer = null; this.reload(); }, this.debounceMs);
    this.timer.unref?.();
  }

  reload() {
    this.observedFingerprint = this.readFingerprint();
    this.swap(readSettingsFile(this.file, { previous: this.values, defaults: this.defaults,
      onRejected: error => this.reportRejected('file', error) }), 'file');
  }

  update(patch: unknown) {
    let next;
    try { next = validateSettings(patch, this.values); }
    catch (error) { this.reportRejected('api', error); throw error; }
    writePrivateJson(this.file, next);
    this.swap(next, 'api'); this.startWatching();
    return this.describe();
  }

  startWatching() {
    if (this.closed || this.watcher) return;
    clearTimeout(this.retryTimer);
    try {
      this.watcher = watch(path.dirname(this.file), { persistent: false }, (_event, name) => {
        if (name != null && name.toString() !== path.basename(this.file)) return;
        this.checkForChanges();
      });
      this.watcher.on('error', () => { this.watcher?.close(); this.watcher = null; this.startWatching(); });
      this.reload();
    } catch {
      this.retryTimer = setTimeout(() => this.startWatching(), 1000);
      this.retryTimer.unref?.();
    }
  }

  close() {
    this.closed = true; this.listeners.clear(); this.watcher?.close(); this.watcher = null;
    clearTimeout(this.timer!); clearTimeout(this.retryTimer); clearInterval(this.pollTimer);
  }
}
