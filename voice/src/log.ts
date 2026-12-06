import { closeSync, constants, fchmodSync, fstatSync, openSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { TelemetryClient } from './telemetry.ts';
import { ensureStateDirectory } from './private-state.ts';

export function createJsonlLogger(config: { stateDir: string; logPath: string }, { output = process.stdout, telemetry = null }: { output?: { write: (text: string) => unknown }; telemetry?: Pick<TelemetryClient, 'log'> | null } = {}) {
  const directory = path.resolve(config.stateDir), file = path.resolve(config.logPath);
  if (path.dirname(file) !== directory) throw new Error('Voice log must be in the state directory');
  ensureStateDirectory(directory);
  function append(text: string) {
    const fd = openSync(file, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT
      | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.uid !== process.getuid!()) throw new Error('Invalid voice log file');
      fchmodSync(fd, 0o600);
      writeFileSync(fd, text);
    } finally { closeSync(fd); }
  }
  append('');
  return (entry: Record<string, unknown>) => {
    const line = `${JSON.stringify(entry)}\n`;
    append(line); output.write(line);
    if (entry?.event !== 'telemetry.dropped') {
      try {
        telemetry?.log('server.log', entry, { body: typeof entry?.message === 'string' ? entry.message : line.slice(0, -1),
          traceparent: entry?.traceparent as string | undefined });
      } catch {}
    }
  };
}
