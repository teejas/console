import type { TelemetryLogContext } from '../../observability/telemetry-core.ts';
import type { TaskStore } from './task-store.ts';
import type { HcWatcher } from './hc-watcher.ts';
import type { TerminalRow, Task, TaskTelemetry, WatcherTelemetry, LifecycleState, LifecycleActor, LifecycleEntry, TelemetryEffect } from './types.ts';
import path from 'node:path';
import { readPrivateJson } from './task-store.ts';
import { writePrivateJson } from '../../voice/src/private-state.ts';
import { MANAGED_ROLES, harnessOf, stateOf, quietStates } from './screen.ts';
import { taskParent } from './telemetry.ts';
import { opaqueId, terminalId } from './classifier.ts';
import { sanitizeHookRecord } from './hook-record.ts';
import { spoolKind } from './canvas-spool.ts';

const elapsed = (start: number, end: number) => Math.max(0, end - start);
const overlap = (a: number, b: number, c: number, d: number) => Math.max(0, Math.min(b, d) - Math.max(a, c));
const dialogKind = (value: string) => ['permission', 'question', 'auth', 'trust_prompt', 'confirm_prompt', 'unknown'].includes(value) ? value : 'unknown';
const heartbeatMs = 60_000;

export type LifecycleWatcher = Pick<HcWatcher, 'rows' | 'workers' | 'connected' | 'orch' | 'saved'> & { taskFor: (row: TerminalRow) => Task | null | undefined };
export class WatcherLifecycle {
  declare store: Pick<TaskStore, 'dir'> & Partial<Pick<TaskStore, 'update' | 'list'>>;
  declare telemetry: WatcherTelemetry;
  declare now: () => number;
  declare file: string;
  declare state: LifecycleState;
  declare lastFlushMs: number;
  declare lastSpoolMs: number;
  declare lastSaved: string | undefined;
  declare effects: TelemetryEffect[];
  constructor({ store, telemetry, now = Date.now }: { store: Pick<TaskStore, 'dir'> & Partial<Pick<TaskStore, 'update' | 'list'>>; telemetry: WatcherTelemetry; now?: () => number }) {
    this.store = store; this.telemetry = telemetry; this.now = now;
    this.file = path.join(store.dir, 'telemetry-state.json');
    try { this.state = readPrivateJson(this.file, { actors: [], processes: [], sessions: [], compacts: [], agents: [], endedAgents: [] }); }
    catch { this.state = { actors: [], processes: [], sessions: [], compacts: [], agents: [], endedAgents: [] }; }
    if (!this.state || typeof this.state !== 'object' || Array.isArray(this.state)) this.state = {} as LifecycleState;
    for (const key of ['actors', 'processes', 'sessions', 'compacts', 'agents', 'endedAgents'] as const) {
      (this.state[key] as object[]) = Array.isArray(this.state[key]) ? this.state[key].filter(value => value && typeof value === 'object' && !Array.isArray(value)).slice(-256) : [];
    }
    if (!opaqueId(this.state.currentSession)) delete this.state.currentSession;
    this.state.actors = this.state.actors.filter(actor => terminalId(actor.address)
      && ['working', 'blocked', 'idle', 'done', 'error', 'unknown'].includes(actor.state)
      && ['claude', 'codex', 'opencode', 'subagent', 'shell'].includes(actor.harness)
      && [...MANAGED_ROLES, 'orchestrator'].includes(actor.role));
    for (const actor of this.state.actors) {
      actor.lastAtMs = now();
      if (actor.dialog && (!Number.isFinite(actor.dialog!.startMs) || actor.dialog!.startMs < 0 || !Number.isFinite(actor.dialog.lastHeartbeatMs))) actor.dialog = null;
      if (actor.dialog) actor.dialog!.kind = dialogKind(actor.dialog!.kind);
    }
    this.lastFlushMs = now(); this.lastSpoolMs = -Infinity; this.effects = [];
  }
  effect(type: string, name: string, attrs: Record<string, unknown> = {}, extra: Partial<TelemetryEffect> = {}) { if (this.effects.length < 1024) this.effects.push({ type, name, attrs, ...extra }); }
  log(name: string, attrs: Record<string, unknown> = {}, context: TelemetryLogContext = {}) { this.effect('log', name, attrs, { context }); }
  span(name: string, startMs: number, endMs: number, attrs: Record<string, unknown>, parent?: string) { this.effect('span', name, attrs, { startMs, endMs, parent }); }
  flushEffects() {
    const effects = this.effects.splice(0);
    for (const effect of effects) {
      try {
        if (effect.type === 'log') this.telemetry.log(effect.name, effect.attrs, effect.context);
        else if (effect.type === 'counter') this.telemetry.count(effect.name, effect.value!, effect.attrs);
        else this.telemetry.span?.(effect.name, effect.startMs!, effect.endMs!, effect.attrs, effect.parent);
      } catch {}
    }
  }
  save() {
    const value = JSON.stringify(this.state);
    if (value !== this.lastSaved) { writePrivateJson(this.file, this.state); this.lastSaved = value; }
    this.flushEffects();
  }
  base(task: Task, row: TerminalRow | null = null): Record<string, unknown> {
    return { 'task.id': task.id, ...(task.parentTaskId ? { 'parent_task.id': task.parentTaskId } : {}),
      'task.role': task.role, 'worker.harness': harnessOf(row ?? {}, task), 'hc.terminal': task.terminal,
      'branch.hash': task.branchHash, 'worker.review_round': task.reviewRound ?? 0,
      ...(this.state.currentSession ? { 'orch.session_id': this.state.currentSession } : {}) };
  }
  actorAttrs(actor: LifecycleActor) {
    return { 'hc.terminal': actor.address, 'worker.harness': actor.harness, 'console.role': actor.role,
      ...(this.state.currentSession ? { 'orch.session_id': this.state.currentSession } : {}) };
  }
  account(actor: LifecycleActor, endMs: number) {
    const seconds = elapsed(actor.lastAtMs, endMs) / 1000;
    if (seconds) this.effect('counter', 'orch.state.seconds', { 'orch.state': actor.state, 'worker.harness': actor.harness,
      'console.role': actor.role }, { value: seconds });
    actor.lastAtMs = endMs;
  }
  observeActors(watcher: Omit<LifecycleWatcher, 'saved'>, { periodic = false } = {}) {
    const now = this.now(), orch = watcher.orch(), next: LifecycleActor[] = [];
    for (const row of watcher.rows.values()) {
      if (row.state !== 'live' || (!MANAGED_ROLES.includes(row.labels?.role!) && row !== orch)) continue;
      const role = row === orch ? 'orchestrator' : row.labels!.role!, harness = harnessOf(row, watcher.taskFor(row));
      let actor = this.state.actors.find(value => value.address === row.address);
      if (!actor) actor = { address: row.address, role, harness, state: stateOf(row), lastAtMs: now, dialog: null };
      const state = stateOf(row);
      if (state !== actor.state || harness !== actor.harness || role !== actor.role) {
        this.account(actor, now); actor.state = state; actor.harness = harness; actor.role = role;
        this.log('orch.state.transition', { ...this.actorAttrs(actor), 'orch.state': state });
      } else if (periodic && now - this.lastFlushMs >= heartbeatMs) this.account(actor, now);
      const block = watcher.workers.get(row.address)?.block;
      const blocked = row.status?.state === 'blocked' || Boolean(block);
      if (blocked && !actor.dialog) {
        actor.dialog = { startMs: block?.since ?? now, kind: dialogKind((block?.kind ?? row.status?.kind ?? row.status?.blocked_kind)!), lastHeartbeatMs: now, parent: taskParent(watcher.taskFor(row) ?? {}) };
        this.log('orch.dialog.open', { ...this.actorAttrs(actor), 'orch.dialog_kind': actor.dialog!.kind });
      } else if (!blocked && actor.dialog) this.closeDialog(actor, now);
      if (actor.dialog && now - actor.dialog.lastHeartbeatMs >= heartbeatMs) {
        this.log('orch.dialog.heartbeat', { ...this.actorAttrs(actor), 'orch.dialog_kind': actor.dialog!.kind,
          duration_ms: elapsed(actor.dialog!.startMs, now) }); actor.dialog.lastHeartbeatMs = now;
      }
      next.push(actor);
    }
    for (const actor of this.state.actors) if (!next.some(value => value.address === actor.address)) {
      this.account(actor, now); if (actor.dialog) this.closeDialog(actor, now);
    }
    this.state.actors = next;
    this.state.processes = this.state.processes.filter(process => {
      const row = process.terminal ? watcher.rows.get(process.terminal) : null;
      if (row?.state === 'live' && harnessOf(row) === 'claude') process.observedClaude = true;
      const gone = watcher.connected && process.observedClaude && process.terminal && ((row && row.state !== 'live')
        || (row?.foreground && harnessOf(row) !== 'claude') || (!row && !process.terminal.includes('/')));
      if (gone) this.log('orch.process.exit', { 'hc.terminal': process.terminal, error_class: 'process_unavailable',
        duration_ms: elapsed(process.startMs, now), ...(process.session ? { 'orch.session_id': process.session } : {}) });
      return !gone;
    });
    if (periodic && now - this.lastFlushMs >= heartbeatMs) this.lastFlushMs = now;
    this.save();
  }
  closeDialog(actor: LifecycleActor, now: number) {
    this.span('orch.dialog', actor.dialog!.startMs, now, { ...this.actorAttrs(actor), 'orch.dialog_kind': actor.dialog!.kind }, actor.dialog!.parent);
    this.log('orch.dialog.closed', { ...this.actorAttrs(actor), 'orch.dialog_kind': actor.dialog!.kind,
      duration_ms: elapsed(actor.dialog!.startMs, now) }); actor.dialog = null;
  }
  syncTask(watcher: LifecycleWatcher, id: string, { beforeAck = null, failureCount = 0 }: { beforeAck?: Task | null; failureCount?: number } = {}) {
    const now = this.now(), effects = this.effects.length;
    try {
      this.store.update!(id, task => {
        const row = watcher.rows.get(task.terminal), actor = this.state.actors.find(value => value.address === task.terminal);
        const attrs = this.base(task, row), parent = taskParent(task), context = { traceparent: parent };
        const life: TaskTelemetry = task.telemetry ??= { workMs: 0, blockedMs: 0, handoffMs: 0, lastWorkToken: null, work: null, block: null, handoff: null, finished: false };
        if (life.finished) return;
        if (!life.orchSession && this.state.currentSession) life.orchSession = this.state.currentSession;
        if (life.orchSession) attrs['orch.session_id'] = life.orchSession;
        const end = task.closed ? Math.min(now, task.closedAtMs ?? now) : now;
        const token = task.lastWorkObservedAtMs;
        const currentRound = task.ackedAtMs! == null || token! > task.ackedAtMs!;
        const pendingAt = task.pendingSinceMs! ?? beforeAck?.pendingSinceMs;
        const reportEvidenceAt = task.reportMtimeMs! >= task.dispatchStartedAtMs
          && task.reportMtimeMs! > (task.ackedReportMtimeMs! ?? -Infinity) ? Math.min(end, task.reportMtimeMs!) : null;
        const markHandoffEvidence = () => {
          if (life.handoff && (pendingAt != null || (reportEvidenceAt != null && reportEvidenceAt >= life.handoff.startMs))) {
            life.handoff.reason = 'report_pending';
          }
        };
        markHandoffEvidence();
        if (!task.closed && !life.work && token != null && currentRound
          && (life.lastWorkToken == null || token > life.lastWorkToken)) {
          if (life.handoff?.reason !== 'report_pending') life.handoff = null;
          life.work = { startMs: token, blockedMs: 0, turn: row?.turn ?? 0 };
        }
        if (life.work) life.lastWorkToken = token;
        const observedBlock = !task.closed ? actor?.dialog : null;
        if (life.block && !observedBlock) {
          const duration = elapsed(life.block.startMs, end); life.blockedMs += duration;
          if (life.work) life.work.blockedMs += overlap(life.work.startMs, end, life.block.startMs, end);
          this.span('task.blocked', life.block.startMs, end, { ...attrs, 'orch.dialog_kind': life.block.kind }, parent); life.block = null;
        }
        if (!life.block && observedBlock && !task.closed) {
          life.block = { startMs: Math.max(task.dispatchStartedAtMs, observedBlock.startMs), kind: observedBlock.kind, lastHeartbeatMs: now };
        }
        const reportAt = task.reportMtimeMs! >= Math.max(task.dispatchStartedAtMs, life.work?.startMs ?? task.lastWorkStartMs ?? task.dispatchStartedAtMs) ? Math.min(end, task.reportMtimeMs!) : null;
        const acked = task.ackedAtMs! != null && task.ackedAtMs! >= (life.work?.startMs ?? task.lastWorkStartMs ?? task.dispatchStartedAtMs);
        if (life.work && (task.closed || quietStates.has(row?.status?.state!) || row?.status?.state === 'error' || reportAt != null || acked)) {
          const workEnd = Math.max(life.work.startMs, reportAt ?? (task.closed ? end
            : task.pendingSinceMs! >= life.work.startMs ? task.pendingSinceMs! : acked ? task.ackedAtMs! : now));
          const active = Math.max(0, elapsed(life.work.startMs, workEnd) - life.work.blockedMs
            - (life.block ? overlap(life.work.startMs, workEnd, life.block.startMs, workEnd) : 0));
          life.workMs += active;
          this.span('task.work', life.work.startMs, workEnd, { ...attrs, 'worker.turn_index': life.work.turn, 'task.work_ms': active,
            'task.outcome': row?.status?.state === 'error' ? 'error' : 'done' }, parent);
          if (!life.handoff) life.handoff = { startMs: workEnd, reason: 'work_end', lastHeartbeatMs: now, failures: failureCount };
          life.work = null;
        }
        const unackedReportAt = reportAt != null && task.reportMtimeMs! > (task.ackedReportMtimeMs! ?? -Infinity) ? reportAt : null;
        const handoffAt = pendingAt ?? unackedReportAt;
        if (!life.handoff && handoffAt != null) life.handoff = { startMs: handoffAt, reason: 'report_pending', lastHeartbeatMs: now, failures: failureCount };
        markHandoffEvidence();
        if (life.handoff) {
          life.handoff.failures = Math.max(life.handoff.failures, failureCount);
          if (task.closed || (task.ackedAtMs! != null && task.ackedAtMs! >= life.handoff.startMs)) {
            const handoffEnd = Math.max(life.handoff.startMs, task.ackedAtMs! ?? end);
            life.handoffMs += elapsed(life.handoff.startMs, handoffEnd);
            this.span('task.handoff', life.handoff.startMs, handoffEnd, { ...attrs, 'failure.count': life.handoff.failures,
              'task.ack_source': task.ackSource ?? 'terminal_closed' }, parent); life.handoff = null;
          } else if (life.handoff.reason === 'report_pending' && now - life.handoff.lastHeartbeatMs >= heartbeatMs) {
            this.log('task.report_unacked.heartbeat', { ...attrs, duration_ms: elapsed(life.handoff.startMs, now), 'failure.count': life.handoff.failures }, context);
            life.handoff.lastHeartbeatMs = now;
          }
        }
        if (life.block && now - life.block.lastHeartbeatMs >= heartbeatMs) {
          this.log('task.blocked.heartbeat', { ...attrs, duration_ms: elapsed(life.block.startMs, now), 'orch.dialog_kind': life.block.kind }, context);
          life.block.lastHeartbeatMs = now;
        }
        if (task.closed) {
          this.log('task.finished', { ...attrs, duration_ms: elapsed(task.dispatchStartedAtMs, end), 'task.work_ms': life.workMs,
            'task.blocked_ms': life.blockedMs, 'task.handoff_wait_ms': life.handoffMs, 'task.outcome': task.outcome ?? 'cancelled' }, context);
          life.finished = true;
        }
      });
      this.flushEffects();
    } catch (error) { this.effects.splice(effects); throw error; }
  }
  accountAgent(agent: LifecycleEntry, now: number) {
    const seconds = elapsed(agent.lastAtMs ?? agent.startMs, now) / 1000;
    if (seconds) this.effect('counter', 'orch.state.seconds', { 'orch.state': 'working', 'worker.harness': 'subagent', 'console.role': 'subagent' }, { value: seconds });
    agent.lastAtMs = now;
  }
  flushState() {
    for (const actor of this.state.actors) this.account(actor, this.now());
    for (const agent of this.state.agents) this.accountAgent(agent, this.now());
    this.save();
  }
  syncTasks(watcher: LifecycleWatcher) {
    for (const agent of this.state.agents) if (this.now() - (agent.lastAtMs ?? agent.startMs) >= heartbeatMs) this.accountAgent(agent, this.now());
    for (const task of this.store.list!()) {
      if (task.telemetry?.finished) continue;
      const spool = watcher.saved.spool.find(item => spoolKind(item) === 'worker_report' && item.taskId === task.id);
      this.syncTask(watcher, task.id, { failureCount: spool ? (spool.attempts ?? 0) + 1 : 0 });
    }
  }
  spool(watcher: LifecycleWatcher, force = false) {
    if (!force && this.now() - this.lastSpoolMs < heartbeatMs) return;
    const items = watcher.saved.spool.filter(item => spoolKind(item) === 'worker_report');
    this.log('hc.spool', { 'queue.depth': items.length, 'spool.oldest_age_s': items.length ? elapsed(Math.min(...items.map(item => item.createdAtMs)), this.now()) / 1000 : 0 });
    this.lastSpoolMs = this.now(); this.flushEffects();
  }
  hook(input: unknown) {
    const record = sanitizeHookRecord(input);
    if (!record) throw new Error('invalid_telemetry_hook');
    const { event, attributes: attrs, traceparent } = record, context = { traceparent }, now = this.now();
    const session = attrs['orch.session_id'] as string | undefined, agent = attrs['worker.session_id'] as string | undefined;
    if (event === 'PermissionDenied') this.log('orch.permission_denied', attrs, context);
    if (event === 'PostToolUseFailure') this.log(record.sendTarget ? 'hc.send_refused' : 'orch.tool_failure', attrs, context);
    if (event === 'PreCompact') {
      this.state.compacts = this.state.compacts.filter(value => value.session !== session || value.agent !== agent);
      this.state.compacts.push({ session, agent, startMs: now }); this.log('orch.compact.start', attrs, context);
    }
    if (event === 'PostCompact') {
      const start = this.state.compacts.find(value => value.session === session && value.agent === agent)?.startMs ?? now;
      this.log('orch.compact.end', { ...attrs, duration_ms: elapsed(start, now) }, context);
      this.state.compacts = this.state.compacts.filter(value => value.session !== session || value.agent !== agent);
    }
    if (event === 'SubagentStart' && agent && !this.state.endedAgents.some(value => value.agent === agent && value.session === session)) {
      if (!this.state.agents.some(value => value.agent === agent && value.session === session)) {
        this.state.agents.push({ session, agent, startMs: now, lastAtMs: now, parent: traceparent }); this.log('orch.subagent.start', attrs, context);
      }
    }
    if (event === 'SubagentStop' && agent) {
      const prior = this.state.agents.find(value => value.agent === agent && value.session === session);
      this.log('orch.subagent.end', { ...attrs, duration_ms: elapsed(prior?.startMs ?? now, now) }, context);
      if (prior) this.accountAgent(prior, now);
      if (prior) this.span('task.work', prior.startMs, now, { ...attrs, 'task.role': 'subagent', 'worker.harness': 'subagent', 'task.outcome': 'done' }, prior.parent);
      this.state.agents = this.state.agents.filter(value => value !== prior);
      this.state.endedAgents.push({ session, agent });
    }
    if (event === 'SessionStart') {
      if (session) this.state.currentSession = session;
      this.state.sessions = this.state.sessions.filter(value => value.session !== session);
      this.state.sessions.push({ session, startMs: now });
      const process = this.state.processes.find(value => value.id === record.processId);
      if (process) { process.session = session; }
      this.log('orch.session.start', attrs, context);
    }
    if (event === 'SessionEnd') {
      const prior = this.state.sessions.find(value => value.session === session);
      this.log('orch.session.end', { ...attrs, duration_ms: elapsed(prior?.startMs ?? now, now) }, context);
      this.state.sessions = this.state.sessions.filter(value => value !== prior);
      for (const pending of this.state.agents.filter(value => value.session === session)) {
        this.accountAgent(pending, now);
        this.span('task.work', pending.startMs, now, { ...attrs, 'worker.session_id': pending.agent,
          'task.role': 'subagent', 'worker.harness': 'subagent', 'task.outcome': 'cancelled' }, pending.parent);
      }
      for (const pending of this.state.agents.filter(value => value.session === session)) this.state.endedAgents.push({ session, agent: pending.agent });
      this.state.agents = this.state.agents.filter(value => value.session !== session);
      if (this.state.currentSession === session) delete this.state.currentSession;
    }
    if (event === 'ProcessStart' && record.processId) {
      if (!this.state.processes.some(value => value.id === record.processId)) this.state.processes.push({ id: record.processId, startMs: now, terminal: attrs['hc.terminal'] as string | undefined, observedClaude: false });
      this.log('orch.process.start', attrs, context);
    }
    if (event === 'ProcessExit' && record.processId) {
      const prior = this.state.processes.find(value => value.id === record.processId);
      this.log('orch.process.exit', { ...attrs, duration_ms: elapsed(prior?.startMs ?? now, now) }, context);
      this.state.processes = this.state.processes.filter(value => value !== prior);
    }
    for (const key of ['processes', 'sessions', 'compacts', 'agents', 'endedAgents'] as const) (this.state[key] as object[]) = this.state[key].slice(-256);
    this.save();
  }
}
