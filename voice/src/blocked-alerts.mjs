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
  constructor({ readStatus, speak, log = () => {}, pollMs = 3000, repeatMs = 30_000,
    now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout }) {
    Object.assign(this, { readStatus, speak, log, pollMs, repeatMs, now, setTimer, clearTimer });
    this.state = { state: 'unavailable' }; this.running = false; this.lastNoticeAt = -Infinity;
  }
  snapshot() { return { ...this.state }; }
  start() {
    if (this.running) return;
    this.running = true; this.controller = new AbortController(); void this.poll();
  }
  stop() {
    this.running = false; this.controller?.abort(); this.clearTimer(this.pollTimer); this.clearTimer(this.repeatTimer);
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
  observe(state, { notify = false } = {}) {
    if (!this.running || !state || !['idle', 'done', 'working', 'blocked'].includes(state.state)) return;
    const wasBlocked = this.state.state === 'blocked';
    if (state.state === 'blocked') {
      const kind = state.kind === 'question' ? 'question' : 'permission';
      const changed = !wasBlocked || this.state.kind !== kind;
      this.state = { state: 'blocked', kind };
      if (changed) this.log({ event: 'orchestrator.blocked', kind });
      if (changed || notify) this.announceBlocked();
      if (changed) this.armRepeat();
    } else {
      this.state = { state: state.state }; this.clearTimer(this.repeatTimer);
      if (wasBlocked) {
        this.log({ event: 'orchestrator.unblocked' });
        this.speak("Thanks, it's clear now", 'clear');
      }
    }
  }
  announceBlocked() {
    if (!this.running || this.state.state !== 'blocked') return;
    if (this.now() - this.lastNoticeAt < Math.min(1000, this.pollMs, this.repeatMs)) return;
    if (this.speak(blockedNotice(this.state.kind), 'blocked') !== false) this.lastNoticeAt = this.now();
  }
  armRepeat() {
    this.clearTimer(this.repeatTimer);
    this.repeatTimer = this.setTimer(() => {
      if (!this.running || this.state.state !== 'blocked') return;
      this.announceBlocked(); this.log({ event: 'orchestrator.blocked_repeat', kind: this.state.kind }); this.armRepeat();
    }, this.repeatMs);
    this.repeatTimer.unref?.();
  }
}
