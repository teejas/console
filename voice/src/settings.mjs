import { lstatSync, watch } from 'node:fs';
import path from 'node:path';
import { loadPrivateFile } from './config.mjs';
import { ensureStateDirectory, writePrivateJson } from './private-state.mjs';
import { DEFAULT_SETTINGS, SETTINGS_RANGES, SettingsValidationError, validateSettings } from './settings-schema.mjs';

// One-shot readers use defaults on missing/invalid files. A running store can
// retain its last good snapshot and report why a reload was rejected.
export function readSettingsFile(file, { previous = DEFAULT_SETTINGS, defaults = DEFAULT_SETTINGS, onRejected = () => {} } = {}) {
  try {
    try { lstatSync(file); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return defaults;
    }
    ensureStateDirectory(path.dirname(file), { create: false });
    const content = loadPrivateFile(file, { label: 'voice settings', exactMode: 0o600, requireOwner: true });
    return validateSettings(JSON.parse(content), defaults);
  } catch (error) { onRejected(error); return previous; }
}

export class VoiceSettings {
  constructor({ file, log = () => {}, debounceMs = 150, defaults = DEFAULT_SETTINGS, telemetry = null }) {
    this.file = path.resolve(file); this.log = log; this.debounceMs = debounceMs;
    this.defaults = defaults; this.values = defaults; this.telemetry = telemetry; this.closed = false; this.listeners = new Set();
    this.reload(); this.startWatching();
  }

  snapshot() { return this.values; }
  subscribe(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  describe() { return { values: this.values, defaults: this.defaults, ranges: SETTINGS_RANGES }; }

  reportRejected(source, error) {
    // Fixed reasons and schema keys only: never log file contents or paths.
    const reason = error instanceof SettingsValidationError ? 'validation' : error instanceof SyntaxError ? 'invalid_json' : 'unsafe_or_unreadable_file';
    this.log({ event: 'settings.rejected', source, reason,
      ...(error instanceof SettingsValidationError ? { errors: Object.fromEntries(
        Object.entries(error.errors).filter(([key]) => Object.hasOwn(DEFAULT_SETTINGS, key) || key === 'settings')) } : {}) });
    this.telemetry?.log?.('settings.rejected', { error_class: reason });
  }

  swap(values, source) {
    const changes = Object.fromEntries(Object.keys(DEFAULT_SETTINGS).filter(key => this.values[key] !== values[key])
      .map(key => [key, { old: this.values[key], new: values[key] }]));
    if (!Object.keys(changes).length) return;
    this.values = values;
    this.log({ event: 'settings.changed', source, changes });
    this.telemetry?.log?.('settings.changed', { 'executor.transport': values.orchTransport });
    for (const listener of this.listeners) listener(values);
  }

  reload() {
    this.swap(readSettingsFile(this.file, { previous: this.values, defaults: this.defaults,
      onRejected: error => this.reportRejected('file', error) }), 'file');
  }

  update(patch) {
    let next;
    try { next = validateSettings(patch, this.values); }
    catch (error) { this.reportRejected('api', error); throw error; }
    // Publish only after a successful atomic, private write.
    writePrivateJson(this.file, next);
    this.swap(next, 'api'); this.startWatching();
    return this.describe();
  }

  startWatching() {
    if (this.closed || this.watcher) return;
    clearTimeout(this.retryTimer);
    try {
      // Directory watching survives atomic saves and deletion/recreation.
      this.watcher = watch(path.dirname(this.file), { persistent: false }, (_event, name) => {
        if (name != null && name.toString() !== path.basename(this.file)) return;
        clearTimeout(this.timer);
        this.timer = setTimeout(() => { this.timer = null; this.reload(); }, this.debounceMs);
        this.timer.unref?.();
      });
      this.watcher.on('error', () => { this.watcher?.close(); this.watcher = null; this.startWatching(); });
      // Catch a save made while the directory was missing or the watch was down.
      this.reload();
    } catch {
      this.retryTimer = setTimeout(() => this.startWatching(), 1000);
      this.retryTimer.unref?.();
    }
  }

  close() {
    this.closed = true; this.listeners.clear(); this.watcher?.close(); this.watcher = null;
    clearTimeout(this.timer); clearTimeout(this.retryTimer);
  }
}
