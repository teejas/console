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

export interface BlockedAlertsOptions {
  readStatus: (options: { signal: AbortSignal }) => Promise<OrchestratorStatus | null>;
  speak: (text: string, kind: 'blocked' | 'clear' | 'reminder', delegationId: string | null) => unknown;
  readWorkers?: ((options: { signal: AbortSignal }) => Promise<ManagedTerminalRow[] | null>) | null;
  speakWorker?: (text: string, address: string) => unknown;
  cancelWorker?: (address: string) => void;
  excludeWorkers?: () => string[];
  log?: (entry: Record<string, unknown>) => void;
  pollMs?: number;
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

export class BlockedAlerts {
  readStatus: (options: { signal: AbortSignal }) => Promise<OrchestratorStatus | null>;
  speak: (text: string, kind: 'blocked' | 'clear' | 'reminder', delegationId: string | null) => unknown;
  readWorkers: ((options: { signal: AbortSignal }) => Promise<ManagedTerminalRow[] | null>) | null;
  speakWorker: (text: string, address: string) => unknown;
  cancelWorker: (address: string) => void;
  excludeWorkers: () => string[];
  log: (entry: Record<string, unknown>) => void;
  pollMs: number;
  setTimer: (fn: () => void, ms: number) => TimerHandle;
  clearTimer: (id: TimerHandle | undefined) => void;
  readingWorkers: boolean;
  workers: Map<string, boolean>;
  state: OrchestratorStatus;
  running: boolean;
  seenTurns: Set<string>;
  controller?: AbortController;
  pollTimer?: TimerHandle;

  constructor({ readStatus, speak, readWorkers = null, speakWorker = (_text, _address) => false, cancelWorker = (_address) => {},
    excludeWorkers = () => [], log = () => {}, pollMs = 3000,
    setTimer = setTimeout, clearTimer = clearTimeout }: BlockedAlertsOptions) {
    this.readStatus = readStatus; this.speak = speak; this.log = log;
    this.pollMs = pollMs; this.setTimer = setTimer; this.clearTimer = clearTimer;
    this.readWorkers = readWorkers; this.speakWorker = speakWorker; this.cancelWorker = cancelWorker; this.excludeWorkers = excludeWorkers;
    this.readingWorkers = false;
    this.workers = new Map();
    this.state = { state: 'unavailable' }; this.running = false; this.seenTurns = new Set();
  }
  snapshot(): OrchestratorStatus { return { ...this.state }; }
  start(): void {
    if (this.running) return;
    this.running = true; this.controller = new AbortController(); void this.poll();
  }
  stop(): void {
    this.running = false; this.controller?.abort(); this.clearTimer(this.pollTimer);
  }
  async poll(): Promise<void> {
    if (this.readWorkers && !this.readingWorkers) { this.readingWorkers = true; void this.pollWorkers(); }
    try {
      const state = await this.readStatus({ signal: this.controller!.signal });
      if (this.running) this.observe(state);
    } catch { if (this.running) this.log({ event: 'orchestrator.status_unavailable' }); }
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
        this.speak(blockedNotice(kind), 'blocked', null);
      }
    } else if (state.state !== 'unavailable') {
      this.state = { state: state.state };
      if (wasBlocked) {
        this.log({ event: 'orchestrator.unblocked' });
        this.speak("It's clear now.", 'clear', null);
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
    for (const row of rows) {
      if (!managedRoles.includes(row?.labels?.role ?? '') || row.state !== 'live' || row.status?.state !== 'blocked'
          || typeof row.address !== 'string' || excluded.has(row.address) || (row.name !== undefined && excluded.has(row.name))) continue;
      blocked.set(row.address, row);
    }
    for (const address of this.workers.keys()) {
      if (!blocked.has(address)) { this.cancelWorker(address); this.workers.delete(address); }
    }
    for (const [address, row] of blocked) {
      if (this.workers.has(address)) continue;
      const raw = row.name || row.address;
      const label = typeof raw === 'string' && !containsSecret(raw) ? raw.replace(/[^A-Za-z0-9 ._-]/g, ' ').trim().slice(0, 80) : '';
      if (this.speakWorker(`${label || 'A managed task'} is waiting on a permission prompt`, address) !== false) this.workers.set(address, true);
    }
  }
  onTurn(delegationId: string): void {
    if (!this.running || typeof delegationId !== 'string' || !delegationId || this.seenTurns.has(delegationId)) return;
    this.seenTurns.add(delegationId);
    if (this.seenTurns.size > 2000) {
      const oldest = this.seenTurns.values().next().value;
      if (oldest !== undefined) this.seenTurns.delete(oldest);
    }
    if (this.state.state !== 'blocked') return;
    this.log({ event: 'orchestrator.blocked_turn', kind: this.state.kind });
    this.speak("I'm still waiting on a prompt in my terminal", 'reminder', delegationId);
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
