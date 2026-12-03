import { closeSync, constants, fchmodSync, fstatSync, openSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ensureStateDirectory } from './private-state.mjs';

export function createJsonlLogger(config, { output = process.stdout } = {}) {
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
  };
}
