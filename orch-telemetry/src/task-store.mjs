import { randomBytes, createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readdirSync, mkdirSync, rmdirSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { ensureStateDirectory, writePrivateJson } from '../../voice/src/private-state.mjs';

export const taskIdPattern = /^tsk_[a-f0-9]{8}$/;
export const stateDirectory = (env = process.env) => env.ORCH_WATCH_STATE_DIR || path.join(os.homedir(), '.local/state/console-orch');
export const branchHash = branch => `br_${createHash('sha256').update(branch).digest('hex').slice(0, 12)}`;

export function readPrivateJson(file, fallback = null) {
  if (!existsSync(file)) return fallback;
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077)) throw new Error('insecure_state_file');
  return JSON.parse(readFileSync(file, 'utf8'));
}

export class TaskStore {
  constructor(dir = stateDirectory(), { now = Date.now } = {}) {
    this.dir = dir; this.now = now;
    ensureStateDirectory(dir); ensureStateDirectory(path.join(dir, 'tasks'));
  }
  file(id) {
    if (!taskIdPattern.test(id)) throw new Error('invalid_task_id');
    return path.join(this.dir, 'tasks', `${id}.json`);
  }
  list() {
    return readdirSync(path.join(this.dir, 'tasks')).filter(file => /^tsk_[a-f0-9]{8}\.json$/.test(file))
      .map(file => readPrivateJson(path.join(this.dir, 'tasks', file)));
  }
  get(id) { return readPrivateJson(this.file(id)); }
  save(task) { writePrivateJson(this.file(task.id), task); return task; }
  locked(work) {
    const lock = path.join(this.dir, 'tasks.lock');
    // Critical sections never span an await. A crashed lock needs inspection;
    // silently stealing it risks overwriting a concurrent acknowledgement.
    mkdirSync(lock, { mode: 0o700 });
    try { return work(); } finally { rmdirSync(lock); }
  }
  create(input) {
    const { terminal, role, harness, branch = '', reportPath, worktree, briefPath, parentTaskId } = input;
    if (typeof terminal !== 'string' || !/^(?:[A-Za-z0-9_.-]+\/)?[A-Za-z0-9_-]+$/.test(terminal)
        || !['planning', 'implementation', 'pr-review', 'pr-watch', 'research', 'subagent'].includes(role)
        || !['claude', 'codex', 'opencode', 'shell', 'subagent'].includes(harness)
        || !path.isAbsolute(reportPath ?? '') || (worktree && !path.isAbsolute(worktree))
        || (briefPath && !path.isAbsolute(briefPath)) || (parentTaskId && !taskIdPattern.test(parentTaskId))) throw new Error('invalid_task');
    return this.locked(() => {
      if (this.list().some(task => !task.closed && task.terminal === terminal)) throw new Error('terminal_has_active_task');
      const parent = parentTaskId ? this.get(parentTaskId) : null;
      if (parentTaskId && !parent) throw new Error('parent_task_not_found');
      return this.save({ id: `tsk_${randomBytes(4).toString('hex')}`, terminal, role, harness,
        branch, branchHash: branchHash(branch), reportPath, worktree, briefPath, parentTaskId,
        traceId: parent?.traceId ?? randomBytes(16).toString('hex'), rootSpanId: randomBytes(8).toString('hex'),
        dispatchStartedAtMs: this.now(), lastWorkStartMs: this.now(), closed: false });
    });
  }
  update(id, fn) {
    return this.locked(() => {
      const task = this.get(id);
      if (!task) throw new Error('task_not_found');
      const before = JSON.stringify(task);
      fn(task); return JSON.stringify(task) === before ? task : this.save(task);
    });
  }
}
