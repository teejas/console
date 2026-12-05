import { execFile } from 'node:child_process';
import { containsSecret } from './secret-redaction.ts';

export type BlockedKind = 'question' | 'permission';
export type LiveOrchestratorStateName = 'idle' | 'done' | 'working' | 'blocked';
export interface OrchestratorStatus {
  state: 'unavailable' | LiveOrchestratorStateName;
  kind?: string;
}

export interface TerminalStatusInput {
  state?: string;
  status?: { app?: string; state?: string; kind?: string; blocked_kind?: string } | null;
}

export interface ManagedTerminalRow {
  address: string;
  name?: string;
  state?: string;
  status?: { state?: string } | null;
  labels?: { role?: string } | null;
}

export type TimerHandle = ReturnType<typeof setTimeout> | number;
export type AlertTargetKind = 'primary' | 'worker';
export type AlertDecisionKind = 'sent' | 'dropped' | 'deduped' | 'excluded' | 'cleared' | 'poll_ok' | 'poll_error';
export type NormalizedOrchState = 'working' | 'blocked' | 'idle' | 'done' | 'error' | 'unknown';

export interface BlockedAlertsTelemetry {
  log?: (name: string, attributes?: Record<string, string | number | boolean>) => void;
}

export interface AlertDecisionInput {
  targetKind: AlertTargetKind;
  role?: string | null;
  state?: string | null;
  dialogKind?: string | null;
  decision: AlertDecisionKind;
  errorClass?: string | null;
}

export interface BlockedAlertsOptions {
  readStatus: (options: { signal: AbortSignal }) => Promise<OrchestratorStatus | null>;
  speak: (text: string, kind: 'blocked' | 'clear' | 'reminder', delegationId: string | null) => unknown;
  readWorkers?: ((options: { signal: AbortSignal }) => Promise<ManagedTerminalRow[] | null>) | null;
  speakWorker?: (text: string, address: string) => unknown;
  cancelWorker?: (address: string) => void;
  excludeWorkers?: () => string[];
  log?: (entry: Record<string, unknown>) => void;
  pollMs?: number;
  telemetry?: BlockedAlertsTelemetry | null;
  sessionId?: string | null;
  target?: string;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => TimerHandle;
  clearTimer?: (id: TimerHandle | undefined) => void;
}

export type ManagedExecFile = (
  file: string,
  args: readonly string[],
  options: { encoding: 'utf8'; shell: false; timeout: number; maxBuffer: number; signal?: AbortSignal },
  callback: (error: Error | null, stdout: string) => void,
) => unknown;

export interface ReadManagedTerminalsOptions {
  hcBin?: string;
  execFileImpl?: ManagedExecFile;
  signal?: AbortSignal;
}

export function blockedNotice(kind: string | undefined): string {
  const prompt = kind === 'question' ? 'a question' : 'a permission prompt';
  return `Heads up: I'm waiting on ${prompt} in my terminal. Please clear it.`;
}

export function summarizeOrchestratorStatus(terminal: TerminalStatusInput | null | undefined): OrchestratorStatus {
  if (terminal?.state !== 'live' || terminal.status?.app !== 'claude-code'
      || !['idle', 'done', 'working', 'blocked'].includes(terminal.status.state ?? '')) return { state: 'unavailable' };
  const state = terminal.status.state as LiveOrchestratorStateName;
  const kind = terminal.status.kind ?? terminal.status.blocked_kind;
  return state === 'blocked'
    ? { state: 'blocked', kind: kind === 'question' ? 'question' : 'permission' }
    : { state };
}

const ALERT_POLL_HEARTBEAT_MS = 60_000;
const ORCH_STATES = new Set<string>(['working', 'blocked', 'idle', 'done', 'error', 'unknown']);

function announcerRole(name: string): string {
  return name === 'orch' ? 'orchestrator' : name === 'secretary' ? 'secretary' : 'other';
}

function normalizedOrchState(state: string | null | undefined): NormalizedOrchState {
  return typeof state === 'string' && ORCH_STATES.has(state) ? (state as NormalizedOrchState) : 'unknown';
}

export class BlockedAlerts {
  readStatus: (options: { signal: AbortSignal }) => Promise<OrchestratorStatus | null>;
  speak: (text: string, kind: 'blocked' | 'clear' | 'reminder', delegationId: string | null) => unknown;
  readWorkers: ((options: { signal: AbortSignal }) => Promise<ManagedTerminalRow[] | null>) | null;
  speakWorker: (text: string, address: string) => unknown;
  cancelWorker: (address: string) => void;
  excludeWorkers: () => string[];
  log: (entry: Record<string, unknown>) => void;
  pollMs: number;
  telemetry: BlockedAlertsTelemetry | null;
  sessionId: string | null;
  target: string;
  now: () => number;
  setTimer: (fn: () => void, ms: number) => TimerHandle;
  clearTimer: (id: TimerHandle | undefined) => void;
  readingWorkers: boolean;
  workers: Map<string, string>;
  seenWorkerDecision: Map<string, string>;
  lastPollLogAtMs: number;
  lastPollKey: string | null;
  primaryAnnounced: boolean;
  state: OrchestratorStatus;
  running: boolean;
  seenTurns: Set<string>;
  controller?: AbortController;
  pollTimer?: TimerHandle;

  constructor({ readStatus, speak, readWorkers = null, speakWorker = (_text, _address) => false, cancelWorker = (_address) => {},
    excludeWorkers = () => [], log = () => {}, pollMs = 3000,
    telemetry = null, sessionId = null, target = 'orch', now = Date.now,
    setTimer = setTimeout, clearTimer = clearTimeout }: BlockedAlertsOptions) {
    this.readStatus = readStatus; this.speak = speak; this.log = log;
    this.pollMs = pollMs; this.setTimer = setTimer; this.clearTimer = clearTimer;
    this.readWorkers = readWorkers; this.speakWorker = speakWorker; this.cancelWorker = cancelWorker; this.excludeWorkers = excludeWorkers;
    this.telemetry = telemetry; this.sessionId = sessionId; this.target = target || 'orch'; this.now = now;
    this.readingWorkers = false;
    this.workers = new Map();
    this.seenWorkerDecision = new Map();
    this.lastPollLogAtMs = -Infinity;
    this.lastPollKey = null;
    this.primaryAnnounced = false;
    this.state = { state: 'unavailable' }; this.running = false; this.seenTurns = new Set();
  }
  snapshot(): OrchestratorStatus { return { ...this.state }; }
  baseAlertAttributes(targetKind: AlertTargetKind, role: string | null = null): Record<string, string> {
    return {
      ...(this.sessionId ? { 'voice.session_id': this.sessionId, correlation_id: this.sessionId } : {}),
      'voice.announcer_target': this.target,
      'voice.alert_target_kind': targetKind,
      'console.role': role ?? announcerRole(this.target),
    };
  }
  emitPoll(state: string | null | undefined, decision: 'poll_ok' | 'poll_error', errorClass: string | null = null): void {
    const normalized = normalizedOrchState(state);
    const key = `${decision}:${normalized}:${errorClass ?? ''}`;
    const ts = this.now();
    if (this.lastPollKey === key && ts - this.lastPollLogAtMs < ALERT_POLL_HEARTBEAT_MS) return;
    this.lastPollKey = key;
    this.lastPollLogAtMs = ts;
    this.telemetry?.log?.('voice.alert.poll', {
      ...this.baseAlertAttributes('primary'),
      'orch.state': normalized,
      'voice.alert_decision': decision,
      ...(errorClass ? { error_class: errorClass } : {}),
    });
    if (decision === 'poll_ok' && normalized === 'blocked' && this.state.state === 'blocked' && this.primaryAnnounced) {
      this.emitDecision({
        targetKind: 'primary',
        state: 'blocked',
        dialogKind: this.state.kind ?? null,
        decision: 'deduped',
        errorClass: 'already_announced',
      });
    }
  }
  emitDecision({ targetKind, role = null, state = null, dialogKind = null, decision, errorClass = null }: AlertDecisionInput): void {
    this.telemetry?.log?.('voice.alert.decision', {
      ...this.baseAlertAttributes(targetKind, role),
      ...(state ? { 'orch.state': normalizedOrchState(state) } : {}),
      ...(dialogKind ? { 'orch.dialog_kind': dialogKind } : {}),
      'voice.alert_decision': decision,
      ...(errorClass ? { error_class: errorClass } : {}),
    });
  }
  start(): void {
    if (this.running) return;
    this.running = true; this.controller = new AbortController(); void this.poll();
  }
  stop(): void {
    this.running = false; this.controller?.abort(); this.clearTimer(this.pollTimer);
    this.seenWorkerDecision.clear(); this.lastPollKey = null; this.lastPollLogAtMs = -Infinity; this.primaryAnnounced = false;
  }
  async poll(): Promise<void> {
    if (this.readWorkers && !this.readingWorkers) { this.readingWorkers = true; void this.pollWorkers(); }
    try {
      const state = await this.readStatus({ signal: this.controller!.signal });
      if (this.running) {
        if (state && ['idle', 'done', 'working', 'blocked'].includes(state.state)) {
          this.emitPoll(state.state, 'poll_ok');
          this.observe(state);
        } else {
          this.emitPoll('unknown', 'poll_error', 'status_unavailable');
        }
      }
    } catch {
      if (this.running) {
        this.log({ event: 'orchestrator.status_unavailable' });
        this.telemetry?.log?.('orchestrator.status_unavailable', {
          ...this.baseAlertAttributes('primary'),
          'orch.state': 'unknown',
          error_class: 'status_unavailable',
        });
        this.emitPoll('unknown', 'poll_error', 'status_unavailable');
      }
    }
    if (this.running) {
      this.pollTimer = this.setTimer(() => { void this.poll(); }, this.pollMs);
      if (typeof this.pollTimer === 'object' && this.pollTimer !== null) this.pollTimer.unref?.();
    }
  }
  observe(state: OrchestratorStatus | null | undefined): void {
    if (!this.running || !state || !['idle', 'done', 'working', 'blocked'].includes(state.state)) return;
    const wasBlocked = this.state.state === 'blocked';
    if (state.state === 'blocked') {
      const kind: BlockedKind = state.kind === 'question' ? 'question' : 'permission';
      this.state = { state: 'blocked', kind };
      if (!wasBlocked) {
        this.log({ event: 'orchestrator.blocked', kind });
        this.telemetry?.log?.('orchestrator.blocked', {
          ...this.baseAlertAttributes('primary'),
          'orch.state': 'blocked',
          'orch.dialog_kind': kind,
        });
        const spoken = this.speak(blockedNotice(kind), 'blocked', null);
        this.primaryAnnounced = spoken !== false;
        this.emitDecision({
          targetKind: 'primary',
          state: 'blocked',
          dialogKind: kind,
          decision: spoken === false ? 'dropped' : 'sent',
          ...(spoken === false ? { errorClass: 'bridge_closed' } : {}),
        });
      }
    } else if (state.state !== 'unavailable') {
      this.state = { state: state.state };
      this.primaryAnnounced = false;
      if (wasBlocked) {
        this.log({ event: 'orchestrator.unblocked' });
        this.telemetry?.log?.('orchestrator.unblocked', {
          ...this.baseAlertAttributes('primary'),
          'orch.state': state.state,
        });
        this.speak("It's clear now.", 'clear', null);
        this.emitDecision({ targetKind: 'primary', state: state.state, decision: 'cleared' });
      }
    }
  }
  async pollWorkers(): Promise<void> {
    try {
      const rows = await this.readWorkers!({ signal: this.controller!.signal });
      if (this.running) this.observeWorkers(rows);
    } catch { /* An unavailable snapshot cannot re-arm existing episodes. */ }
    finally { this.readingWorkers = false; }
  }
  observeWorkers(rows: ManagedTerminalRow[] | null | undefined): void {
    if (!this.running || !Array.isArray(rows)) return;
    const blocked = new Map<string, ManagedTerminalRow>(), excluded = new Set(['orch', 'secretary', ...this.excludeWorkers()]);
    const rowsByAddress = new Map<string, ManagedTerminalRow>();
    const activeBlockedKeys = new Set<string>();
    for (const row of rows) {
      if (typeof row?.address === 'string') rowsByAddress.set(row.address, row);
      const role = row?.labels?.role ?? '';
      if (!managedRoles.includes(role) || row.state !== 'live' || row.status?.state !== 'blocked'
          || typeof row.address !== 'string') continue;
      activeBlockedKeys.add(row.address);
      if (excluded.has(row.address) || (row.name !== undefined && excluded.has(row.name))) {
        if (this.seenWorkerDecision.get(row.address) !== 'excluded') {
          this.seenWorkerDecision.set(row.address, 'excluded');
          this.emitDecision({
            targetKind: 'worker', role, state: 'blocked',
            decision: 'excluded', errorClass: 'excluded_target',
          });
        }
        continue;
      }
      blocked.set(row.address, row);
    }
    for (const [address, role] of this.workers) {
      if (!blocked.has(address)) {
        const current = rowsByAddress.get(address);
        const clearedState = current?.state === 'live' ? normalizedOrchState(current.status?.state) : 'unknown';
        this.cancelWorker(address);
        this.workers.delete(address);
        this.emitDecision({
          targetKind: 'worker', role: role || 'other',
          state: clearedState, decision: 'cleared',
        });
      }
    }
    for (const address of [...this.seenWorkerDecision.keys()]) {
      if (!activeBlockedKeys.has(address)) this.seenWorkerDecision.delete(address);
    }
    for (const [address, row] of blocked) {
      const role = row.labels?.role ?? 'other';
      if (this.workers.has(address)) {
        if (this.seenWorkerDecision.get(address) !== 'deduped') {
          this.seenWorkerDecision.set(address, 'deduped');
          this.emitDecision({
            targetKind: 'worker', role, state: 'blocked',
            decision: 'deduped', errorClass: 'already_announced',
          });
        }
        continue;
      }
      const raw = row.name || row.address;
      const label = typeof raw === 'string' && !containsSecret(raw) ? raw.replace(/[^A-Za-z0-9 ._-]/g, ' ').trim().slice(0, 80) : '';
      if (this.speakWorker(`${label || 'A managed task'} is waiting on a permission prompt`, address) !== false) {
        this.workers.set(address, role);
        this.seenWorkerDecision.set(address, 'sent');
        this.emitDecision({ targetKind: 'worker', role, state: 'blocked', decision: 'sent' });
      } else if (this.seenWorkerDecision.get(address) !== 'dropped') {
        this.seenWorkerDecision.set(address, 'dropped');
        this.emitDecision({
          targetKind: 'worker', role, state: 'blocked',
          decision: 'dropped', errorClass: 'speak_failed',
        });
      }
    }
  }
  onTurn(delegationId: string): void {
    if (!this.running || typeof delegationId !== 'string' || !delegationId) return;
    if (this.seenTurns.has(delegationId)) {
      if (this.state.state === 'blocked') {
        this.emitDecision({
          targetKind: 'primary', state: 'blocked', dialogKind: this.state.kind ?? null,
          decision: 'deduped', errorClass: 'duplicate_delegation',
        });
      }
      return;
    }
    this.seenTurns.add(delegationId);
    if (this.seenTurns.size > 2000) {
      const oldest = this.seenTurns.values().next().value;
      if (oldest !== undefined) this.seenTurns.delete(oldest);
    }
    if (this.state.state !== 'blocked') return;
    this.log({ event: 'orchestrator.blocked_turn', kind: this.state.kind });
    this.telemetry?.log?.('orchestrator.blocked_turn', {
      ...this.baseAlertAttributes('primary'),
      'orch.state': 'blocked',
      ...(this.state.kind ? { 'orch.dialog_kind': this.state.kind } : {}),
    });
    const spoken = this.speak("I'm still waiting on a prompt in my terminal", 'reminder', delegationId);
    this.emitDecision({
      targetKind: 'primary',
      state: 'blocked',
      dialogKind: this.state.kind ?? null,
      decision: spoken === false ? 'dropped' : 'sent',
      ...(spoken === false ? { errorClass: 'bridge_closed' } : {}),
    });
  }
}

const managedRoles = ['implementation', 'pr-review', 'pr-watch', 'planning'];

// ls omits labels in its JSON output, so use the documented server-side filter.
export async function readManagedTerminals({ hcBin = 'hc', execFileImpl = execFile as ManagedExecFile, signal }: ReadManagedTerminalsOptions = {}): Promise<ManagedTerminalRow[]> {
  const groups = await Promise.all(managedRoles.map(role => new Promise<ManagedTerminalRow[]>((resolve, reject) => {
    try {
      execFileImpl(hcBin, ['ls', '--json', '--label', `role=${role}`], { encoding: 'utf8', shell: false,
        timeout: 1000, maxBuffer: 256 * 1024, signal }, (error, stdout) => {
        if (error) { reject(new Error('managed_status_unavailable')); return; }
        try {
          const data = JSON.parse(stdout) as { terminals?: Array<{ address: string; name?: string; state?: string; status?: { state?: string } }> };
          if (!Array.isArray(data.terminals)) throw new Error();
          resolve(data.terminals.map(row => ({ address: row.address, name: row.name, state: row.state,
            status: { state: row.status?.state }, labels: { role } })));
        } catch { reject(new Error('managed_status_unavailable')); }
      });
    } catch { reject(new Error('managed_status_unavailable')); }
  })));
  return groups.flat();
}
