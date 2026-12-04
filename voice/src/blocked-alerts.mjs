import { execFile } from 'node:child_process';
import { containsSecret } from './secret-redaction.mjs';

export function blockedNotice(kind) {
  const prompt = kind === 'question' ? 'a question' : 'a permission prompt';
  return `Heads up: your orchestrator is waiting on ${prompt} in its terminal. Please clear it.`;
}

export function summarizeOrchestratorStatus(terminal) {
  if (terminal?.state !== 'live' || terminal.status?.app !== 'claude-code'
      || !['idle', 'done', 'working', 'blocked'].includes(terminal.status.state)) return { state: 'unavailable' };
  const kind = terminal.status.kind ?? terminal.status.blocked_kind;
  return { state: terminal.status.state,
    ...(terminal.status.state === 'blocked' ? { kind: kind === 'question' ? 'question' : 'permission' } : {}) };
}

export class BlockedAlerts {
  constructor({ readStatus, speak, readWorkers = null, speakWorker = (_text, _address) => false, cancelWorker = (_address) => {},
    excludeWorkers = () => [], log = () => {}, pollMs = 3000,
    setTimer = setTimeout, clearTimer = clearTimeout }) {
    Object.assign(this, { readStatus, speak, log, pollMs, setTimer, clearTimer });
    this.readWorkers = readWorkers; this.speakWorker = speakWorker; this.cancelWorker = cancelWorker; this.excludeWorkers = excludeWorkers;
    this.readingWorkers = false;
    this.workers = new Map();
    this.state = { state: 'unavailable' }; this.running = false; this.seenTurns = new Set();
  }
  snapshot() { return { ...this.state }; }
  start() {
    if (this.running) return;
    this.running = true; this.controller = new AbortController(); void this.poll();
  }
  stop() {
    this.running = false; this.controller?.abort(); this.clearTimer(this.pollTimer);
  }
  async poll() {
    if (this.readWorkers && !this.readingWorkers) { this.readingWorkers = true; void this.pollWorkers(); }
    try {
      const state = await this.readStatus({ signal: this.controller.signal });
      if (this.running) this.observe(state);
    } catch { if (this.running) this.log({ event: 'orchestrator.status_unavailable' }); }
    if (this.running) {
      this.pollTimer = this.setTimer(() => { void this.poll(); }, this.pollMs); this.pollTimer.unref?.();
    }
  }
  observe(state) {
    if (!this.running || !state || !['idle', 'done', 'working', 'blocked'].includes(state.state)) return;
    const wasBlocked = this.state.state === 'blocked';
    if (state.state === 'blocked') {
      const kind = state.kind === 'question' ? 'question' : 'permission';
      this.state = { state: 'blocked', kind };
      if (!wasBlocked) {
        this.log({ event: 'orchestrator.blocked', kind });
        this.speak(blockedNotice(kind), 'blocked', null);
      }
    } else {
      this.state = { state: state.state };
      if (wasBlocked) {
        this.log({ event: 'orchestrator.unblocked' });
        this.speak("It's clear now.", 'clear', null);
      }
    }
  }
  async pollWorkers() {
    try {
      const rows = await this.readWorkers({ signal: this.controller.signal });
      if (this.running) this.observeWorkers(rows);
    } catch { /* An unavailable snapshot cannot re-arm existing episodes. */ }
    finally { this.readingWorkers = false; }
  }
  observeWorkers(rows) {
    if (!this.running || !Array.isArray(rows)) return;
    const blocked = new Map(), excluded = new Set(['orch', 'secretary', ...this.excludeWorkers()]);
    for (const row of rows) {
      if (!managedRoles.includes(row?.labels?.role) || row.state !== 'live' || row.status?.state !== 'blocked'
          || typeof row.address !== 'string' || excluded.has(row.address) || excluded.has(row.name)) continue;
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
  onTurn(delegationId) {
    if (!this.running || typeof delegationId !== 'string' || !delegationId || this.seenTurns.has(delegationId)) return;
    this.seenTurns.add(delegationId);
    if (this.seenTurns.size > 2000) this.seenTurns.delete(this.seenTurns.values().next().value);
    if (this.state.state !== 'blocked') return;
    this.log({ event: 'orchestrator.blocked_turn', kind: this.state.kind });
    this.speak('Your orchestrator is still waiting on a prompt in its terminal', 'reminder', delegationId);
  }
}

const managedRoles = ['implementation', 'pr-review', 'pr-watch', 'planning'];

// ls omits labels in its JSON output, so use the documented server-side filter.
/** @param {any} [options] */
export async function readManagedTerminals({ hcBin = 'hc', execFileImpl = execFile, signal } = {}) {
  const groups = await Promise.all(managedRoles.map(role => new Promise((resolve, reject) => {
    try {
      execFileImpl(hcBin, ['ls', '--json', '--label', `role=${role}`], { encoding: 'utf8', shell: false,
        timeout: 1000, maxBuffer: 256 * 1024, signal }, (error, stdout) => {
        if (error) { reject(new Error('managed_status_unavailable')); return; }
        try {
          const data = JSON.parse(stdout);
          if (!Array.isArray(data.terminals)) throw new Error();
          resolve(data.terminals.map(row => ({ address: row.address, name: row.name, state: row.state,
            status: { state: row.status?.state }, labels: { role } })));
        } catch { reject(new Error('managed_status_unavailable')); }
      });
    } catch { reject(new Error('managed_status_unavailable')); }
  })));
  return groups.flat();
}
