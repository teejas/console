import { closeSync, constants, fchmodSync, linkSync, lstatSync, mkdirSync, openSync,
  renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';

export interface WritePrivateOptions {
  exclusive?: boolean;
}

export class PrivateStateError extends Error {
  code: string;
  constructor(code: string) { super(code); this.code = code; }
}

export function ensureStateDirectory(dir: string, { create = true }: { create?: boolean } = {}): void {
  let stat;
  try {
    // mkdir does not change the permissions of an existing directory.
    if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
    stat = lstatSync(dir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? '';
    throw new PrivateStateError(['EEXIST', 'ENOTDIR'].includes(code)
      ? 'state_directory_not_directory' : 'state_directory_unavailable');
  }
  if (!stat.isDirectory()) throw new PrivateStateError('state_directory_not_directory');
  if (stat.uid !== process.getuid?.()) throw new PrivateStateError('state_directory_wrong_owner');
  if ((stat.mode & 0o077) !== 0) throw new PrivateStateError('state_directory_insecure_mode');
}

export function writePrivateText(filePath: string, content: string | NodeJS.ArrayBufferView, { exclusive = false }: WritePrivateOptions = {}): void {
  ensureStateDirectory(path.dirname(filePath));
  const temp = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  let fd: number | undefined;
  try {
    fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    fchmodSync(fd, 0o600);
    writeFileSync(fd, content);
    closeSync(fd); fd = undefined;
    if (exclusive) linkSync(temp, filePath);
    else renameSync(temp, filePath);
  } finally {
    if (fd !== undefined) closeSync(fd);
    try { unlinkSync(temp); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
}

export function writePrivateJson(filePath: string, value: unknown, options?: WritePrivateOptions): void {
  writePrivateText(filePath, `${JSON.stringify(value)}\n`, options);
}
