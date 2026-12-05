import { lstatSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmdirSync, unlinkSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { ensureStateDirectory, writePrivateJson } from '../../voice/src/private-state.mjs';

const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// Same unique-owner publication/recovery pattern as secretary escalation locks.
// Only a proven dead owner's unique file is removed. rmdir/rename cannot replace
// a new owner's nonempty directory when multiple processes race to recover.
export function acquireProcessLock(dir, name, { killImpl = process.kill, waitMs = 0 } = {}) {
  ensureStateDirectory(dir);
  const lock = path.join(dir, name), staging = mkdtempSync(path.join(dir, `.${name}-`));
  const owner = `owner-${randomUUID()}.json`;
  let published = false;
  const deadline = performance.now() + waitMs;
  const busy = () => Object.assign(new Error('process_lock_busy'), { code: 'LOCK_BUSY' });
  try {
    writePrivateJson(path.join(staging, owner), { pid: process.pid });
    for (;;) {
      try {
        let exists = false;
        try { lstatSync(lock); exists = true; } catch (error) { if (error.code !== 'ENOENT') throw error; }
        if (exists) {
          const stat = lstatSync(lock);
          if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o700) throw new Error('process_lock_unsafe');
          const files = readdirSync(lock);
          if (!files.length) throw busy();
          if (files.length !== 1 || !/^owner-[a-f0-9-]+\.json$/.test(files[0])) throw new Error('process_lock_unsafe');
          const file = path.join(lock, files[0]), ownerStat = lstatSync(file);
          if (!ownerStat.isFile() || ownerStat.size > 1024 || ownerStat.uid !== process.getuid() || (ownerStat.mode & 0o777) !== 0o600) throw new Error('process_lock_unsafe');
          const prior = JSON.parse(readFileSync(file, 'utf8'));
          if (!Number.isSafeInteger(prior.pid) || prior.pid <= 0) throw new Error('process_lock_unsafe');
          try { killImpl(prior.pid, 0); throw busy(); }
          catch (error) { if (error.code !== 'ESRCH') throw busy(); }
          unlinkSync(file);
          try { rmdirSync(lock); } catch (error) { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error; }
        }
        renameSync(staging, lock); published = true; break;
      } catch (error) {
        if (!['LOCK_BUSY', 'ENOENT', 'EEXIST', 'ENOTEMPTY'].includes(error.code) || performance.now() >= deadline) throw error;
        pause(Math.min(10, Math.max(0, deadline - performance.now())));
      }
    }
  } finally {
    if (!published) { unlinkSync(path.join(staging, owner)); rmdirSync(staging); }
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    try { unlinkSync(path.join(lock, owner)); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
    try { rmdirSync(lock); } catch (error) { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error; }
  };
}
