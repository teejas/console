#!/usr/bin/env node
import path from 'node:path';
import { statSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { TaskStore } from '../src/task-store.ts';

import type { Task } from '../src/types.ts';

export function orchTask(args: ['register' | 'ack' | 'finish', ...string[]], options?: { store?: TaskStore }): Task;
export function orchTask(args: string[], options?: { store?: TaskStore }): Task | Task[] | { archived: number };
export function orchTask(args: string[], { store = new TaskStore() } = {}) {
  const [command, ...rest] = args;
  if (command === 'register') {
    const { values } = parseArgs({ args: rest, options: Object.fromEntries(
      ['terminal', 'role', 'harness', 'branch', 'report', 'worktree', 'brief', 'parent'].map(key => [key, { type: 'string' as const }])) });
    return store.create({ terminal: values.terminal, role: values.role, harness: values.harness, branch: values.branch,
      reportPath: values.report, worktree: values.worktree, briefPath: values.brief, parentTaskId: values.parent });
  }
  if (command === 'prune' && !rest.length) return store.prune();
  if (command === 'list' && !rest.length) return store.list();
  if (command === 'ack' && rest.length === 1) return store.update(rest[0], task => {
    task.ackedAtMs = store.now(); task.ackedReportMtimeMs = task.reportMtimeMs ?? 0;
    try { task.ackedReportMtimeMs = Math.max(task.ackedReportMtimeMs, statSync(task.reportPath).mtimeMs); } catch {}
    task.pendingSinceMs = null; task.ackSource = 'explicit_or_followup';
  });
  if (command === 'finish' && rest.length === 2 && ['shipped', 'merged', 'dropped', 'cancelled'].includes(rest[1])) return store.update(rest[0], task => {
    task.closed = true; task.outcome = rest[1]; task.pendingSinceMs = null;
  });
  throw new Error('usage: orch-task register --terminal T --role R --harness H --report ABS_PATH | list | prune | ack ID | finish ID OUTCOME');
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try { process.stdout.write(`${JSON.stringify(orchTask(process.argv.slice(2)))}\n`); }
  catch { process.stderr.write('orch_task_failed\n'); process.exitCode = 1; }
}
