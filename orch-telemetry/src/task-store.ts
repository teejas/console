import type { Task, TaskInput } from './types.ts';
import { randomBytes, createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readdirSync, renameSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { acquireProcessLock } from './process-lock.ts';
import { ensureStateDirectory, writePrivateJson } from '../../voice/src/private-state.ts';

export const taskIdPattern = /^tsk_[a-f0-9]{8}$/;
export const stateDirectory = (env = process.env) => env.ORCH_WATCH_STATE_DIR || path.join(os.homedir(), '.local/state/console-orch');
export const branchHash = (branch: string) => `br_${createHash('sha256').update(branch).digest('hex').slice(0, 12)}`;

export function readPrivateJson<T>(file: string, fallback: T, options?: { maxBytes?: number }): T;
export function readPrivateJson<T = unknown>(file: string, fallback?: null, options?: { maxBytes?: number }): T | null;
export function readPrivateJson(file: string, fallback: unknown = null, { maxBytes = Infinity } = {}): unknown {
  if (!existsSync(file)) return fallback;
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.uid !== process.getuid!() || (stat.mode & 0o077)) throw new Error('insecure_state_file');
  if (stat.size > maxBytes) throw new Error('state_file_too_large');
  return JSON.parse(readFileSync(file, 'utf8'));
}

export class TaskStore {
  declare dir: string;
  declare now: () => number;
  constructor(dir = stateDirectory(), { now = Date.now } = {}) {
    this.dir = dir; this.now = now;
    ensureStateDirectory(dir); ensureStateDirectory(path.join(dir, 'tasks')); ensureStateDirectory(path.join(dir, 'task-archive'));
  }
  file(id: string) {
    if (!taskIdPattern.test(id)) throw new Error('invalid_task_id');
    return path.join(this.dir, 'tasks', `${id}.json`);
  }
  list() {
    return readdirSync(path.join(this.dir, 'tasks')).filter(file => /^tsk_[a-f0-9]{8}\.json$/.test(file))
      .map(file => readPrivateJson<Task>(path.join(this.dir, 'tasks', file))!);
  }
  archiveFile(id: string) { return path.join(this.dir, 'task-archive', path.basename(this.file(id))); }
  get(id: string) { return readPrivateJson<Task>(this.file(id)) ?? readPrivateJson<Task>(this.archiveFile(id)); }
  save(task: Task) { writePrivateJson(this.file(task.id), task); return task; }
  locked<T>(work: () => T) {
    const release = acquireProcessLock(this.dir, 'tasks.lock', { waitMs: 200 });
    try { return work(); } finally { release(); }
  }
  prune({ retentionMs = 7 * 86_400_000 } = {}) {
    return this.locked(() => {
      let archived = 0;
      for (const task of this.list()) {
        if (!task.closed || task.pendingSinceMs != null) continue;
        const closedAtMs = task.closedAtMs ?? lstatSync(this.file(task.id)).mtimeMs;
        if (this.now() - closedAtMs < retentionMs) continue;
        renameSync(this.file(task.id), this.archiveFile(task.id)); archived++;
      }
      return { archived };
    });
  }

  create(input: TaskInput) {
    const { terminal, role, harness, branch = '', reportPath, worktree, briefPath, parentTaskId } = input;
    if (typeof terminal !== 'string' || !/^(?:[A-Za-z0-9_.-]+\/)?[A-Za-z0-9_-]+$/.test(terminal)
        || !['planning', 'implementation', 'pr-review', 'pr-watch', 'research', 'subagent'].includes(role!)
        || !['claude', 'codex', 'opencode', 'shell', 'subagent'].includes(harness!)
        || !path.isAbsolute(reportPath ?? '') || (worktree && !path.isAbsolute(worktree))
        || (briefPath && !path.isAbsolute(briefPath)) || (parentTaskId && !taskIdPattern.test(parentTaskId))) throw new Error('invalid_task');
    return this.locked(() => {
      if (this.list().some(task => !task.closed && task.terminal === terminal)) throw new Error('terminal_has_active_task');
      const parent = parentTaskId ? this.get(parentTaskId) : null;
      if (parentTaskId && !parent) throw new Error('parent_task_not_found');
      return this.save({ id: `tsk_${randomBytes(4).toString('hex')}`, terminal, role: role!, harness: harness!,
        branch, branchHash: branchHash(branch), reportPath: reportPath!, worktree, briefPath, parentTaskId,
        traceId: parent?.traceId ?? randomBytes(16).toString('hex'), rootSpanId: randomBytes(8).toString('hex'),
        dispatchStartedAtMs: this.now(), lastWorkStartMs: this.now(), closed: false });
    });
  }
  update(id: string, fn: (task: Task) => void) {
    return this.locked(() => {
      const task = this.get(id);
      if (!task) throw new Error('task_not_found');
      const before = JSON.stringify(task), wasClosed = task.closed;
      fn(task);
      if (task.closed && !wasClosed) task.closedAtMs = this.now();
      if (JSON.stringify(task) !== before) writePrivateJson(existsSync(this.file(id)) ? this.file(id) : this.archiveFile(id), task);
      return task;
    });
  }
}
