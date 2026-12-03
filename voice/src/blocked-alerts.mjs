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
  constructor({ readStatus, speak, log = () => {}, pollMs = 3000,
    setTimer = setTimeout, clearTimer = clearTimeout }) {
    Object.assign(this, { readStatus, speak, log, pollMs, setTimer, clearTimer });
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
  onTurn(delegationId) {
    if (!this.running || typeof delegationId !== 'string' || !delegationId || this.seenTurns.has(delegationId)) return;
    this.seenTurns.add(delegationId);
    if (this.seenTurns.size > 2000) this.seenTurns.delete(this.seenTurns.values().next().value);
    if (this.state.state !== 'blocked') return;
    this.log({ event: 'orchestrator.blocked_turn', kind: this.state.kind });
    this.speak('Your orchestrator is still waiting on a prompt in its terminal', 'reminder', delegationId);
  }
}
