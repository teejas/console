import { closeSync, constants, fchmodSync, fstatSync, openSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ensureStateDirectory } from './private-state.mjs';

/**
 * @param {{ stateDir: string, logPath: string }} config
 * @param {{ output?: { write(text: string): unknown }, telemetry?: { log(name: string, attrs?: Record<string, any>, context?: { body?: string, traceparent?: string }): unknown } | null }} [options]
 */
export function createJsonlLogger(config, { output = process.stdout, telemetry = null } = {}) {
  const directory = path.resolve(config.stateDir), file = path.resolve(config.logPath);
  if (path.dirname(file) !== directory) throw new Error('Voice log must be in the state directory');
  ensureStateDirectory(directory);
  function append(text) {
    const fd = openSync(file, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT
      | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.uid !== process.getuid()) throw new Error('Invalid voice log file');
      fchmodSync(fd, 0o600);
      writeFileSync(fd, text);
    } finally { closeSync(fd); }
  }
  append(''); // Fail before starting a session if the log cannot be opened safely.
  return entry => {
    const line = `${JSON.stringify(entry)}\n`;
    append(line); output.write(line);
    // Separate JSONL copies from named lifecycle events to preserve event counts.
    // Exporter drop diagnostics must not feed back into the exporter itself.
    if (entry?.event !== 'telemetry.dropped') {
      try {
        telemetry?.log('server.log', entry, { body: typeof entry?.message === 'string' ? entry.message : line.slice(0, -1),
          traceparent: entry?.traceparent });
      } catch { /* OTLP must not interrupt local logging or server operation. */ }
    }
  };
}
