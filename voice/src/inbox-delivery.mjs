import { DEFAULT_SETTINGS } from './settings-schema.mjs';

// All queue mutations run synchronously on the server's event loop. Only hc IO yields.
export class InboxDelivery {
  constructor({ inbox, transport, now = Date.now, onDelivered = () => {}, onBlocked = () => {}, log = () => {},
    ackTimeoutMs = DEFAULT_SETTINGS.ackWaitMs, getSettings = () => DEFAULT_SETTINGS, setTimer = setTimeout, clearTimer = clearTimeout }) {
    Object.assign(this, { inbox, transport, now, onDelivered, onBlocked, log, ackTimeoutMs, getSettings, setTimer, clearTimer });
    this.waiters = new Map(); this.delivering = null; this.closed = false;
  }

  send(request) {
    const entry = this.inbox.entries.get(request.requestId);
    if (!entry) return { status: 'error', reason: 'unknown_request' };
    let queued;
    const initial = new Promise(resolve => { queued = resolve; });
    const completion = new Promise(resolve => {
      const finish = result => { request.signal?.removeEventListener('abort', cancel); this.waiters.delete(entry.id); resolve(result); };
      const cancel = () => finish({ status: 'error', reason: 'cancelled' });
      this.waiters.set(entry.id, { finish, request, queued: result => queued({ ...result, completion }) });
      request.signal?.addEventListener('abort', cancel, { once: true });
      if (request.signal?.aborted) cancel();
    });
    void this.poll();
    return Promise.race([initial, completion]);
  }

  delivered(entry, terminalState) {
    if (!entry) return;
    if (this.delivering?.id === entry.id) {
      this.delivering.confirm?.(true);
      if (this.delivering.notified) return;
      this.delivering.notified = true;
    }
    this.onDelivered(entry, terminalState);
    this.waiters.get(entry.id)?.finish({ status: 'sent', terminalState });
  }

  ack(id, identity) {
    const result = this.inbox.ack(id, identity);
    // An hc ack means orch is working on this request, not on unrelated work.
    if (result.valid && result.state === 'delivered') this.delivered(result.entry, 'idle');
    return result;
  }

  waitForAck(entry, signal, timeoutMs = this.ackTimeoutMs) {
    if (['acked', 'answered'].includes(this.inbox.state(entry))) return Promise.resolve(true);
    return new Promise(resolve => {
      const finish = confirmed => {
        this.clearTimer(timer); signal.removeEventListener('abort', cancel);
        delete this.delivering.confirm;
        resolve(confirmed || ['acked', 'answered'].includes(this.inbox.state(entry)));
      };
      const cancel = () => finish(false);
      const timer = this.setTimer(() => finish(false), timeoutMs);
      this.delivering.confirm = finish;
      signal.addEventListener('abort', cancel, { once: true });
      if (signal.aborted) cancel();
    });
  }

  failed(entry, result, lastProgress) {
    const reason = result.reason || 'delivery_failed';
    this.inbox.withdraw(entry.id, reason);
    this.log({ event: 'inbox.withdrawn', requestId: entry.id, status: 'error', reason,
      hc: result.hc ?? lastProgress?.hc });
    this.waiters.get(entry.id)?.finish({ ...result, status: 'error', reason });
  }

  claim(identity) {
    // A hook cannot steal an hc send already in progress.
    if (this.closed || this.delivering) return null;
    const entry = this.inbox.oldestPending();
    if (!entry) return null;
    const delivered = this.inbox.deliver(entry.id, 'hook-inject', identity);
    const result = this.inbox.ack(delivered.id, identity);
    if (!result.valid) return null;
    this.delivered(result.entry, identity?.hookEvent === 'Stop' ? 'idle' : 'working');
    return result.entry;
  }

  async poll() {
    if (this.closed || this.delivering) return;
    const entry = this.inbox.oldestPending();
    if (!entry) return;
    const controller = new AbortController();
    const settings = this.waiters.get(entry.id)?.request.settings ?? entry.settings ?? this.getSettings();
    this.delivering = { id: entry.id, controller };
    let lastProgress;
    try {
      const result = await this.transport.send({ requestId: entry.id,
        text: `[voice:${entry.id}]${entry.followUpTo ? ` (Follow-up to ${entry.followUpTo})` : entry.supersedesId ? ` (Supersedes ${entry.supersedesId})` : ''} ${entry.transcript}`, retry: false,
        signal: controller.signal, preSendTimeoutMs: settings.presendMs, settings,
        deadlineMs: this.waiters.get(entry.id)?.request.deadlineMs,
        onProgress: event => {
          lastProgress = event;
          // Persist the attempt before hc can type the message. Orch may run
          // inbox-check before hc's successful-send callback reaches us.
          if (event.phase === 'sending') {
            try { this.inbox.deliver(entry.id, 'hc-send'); }
            catch (error) { controller.abort(); throw error; }
          }
          this.waiters.get(entry.id)?.request.onProgress?.(event);
          if (event.phase === 'blocked') this.onBlocked(event.kind);
        } });
      if (this.closed) return;
      if (result.status === 'sent' || ['acked', 'answered'].includes(this.inbox.state(entry))) {
        this.inbox.deliver(entry.id, 'hc-send');
        this.delivered(this.inbox.entries.get(entry.id), 'idle');
      }
      else if (result.status === 'unconfirmed') {
        // hc may have typed the request before timing out. Keep it delivered,
        // reserve the queue, and accept only proof for this exact ID. Never resend.
        this.log({ event: 'inbox.unconfirmed', requestId: entry.id, reason: result.reason, hc: result.hc });
        this.waiters.get(entry.id)?.request.onProgress?.({ phase: 'unconfirmed', reason: result.reason, hc: result.hc });
        const confirmed = await this.waitForAck(entry, controller.signal, settings.ackWaitMs);
        if (this.closed) return;
        if (confirmed) this.delivered(entry, 'idle');
        else this.failed(entry, result, lastProgress);
      }
      else if (['busy', 'blocked'].includes(result.status) || result.reason === 'presend_timeout') {
        // A refused status race or pre-send timeout means hc typed nothing.
        // Allow a hook or later poll to retry; never roll back an acked request.
        this.inbox.requeue(entry.id);
        this.log({ event: 'inbox.requeued', requestId: entry.id, status: result.status,
          reason: result.reason ?? lastProgress?.terminalState ?? result.status,
          hc: result.hc ?? lastProgress?.hc,
          ...(result.kind ? { kind: result.kind } : {}) });
        this.waiters.get(entry.id)?.queued({ ...result, status: result.status === 'error' ? 'busy' : result.status,
          terminalState: result.status === 'busy' ? 'working' : result.status === 'blocked' ? 'blocked' : undefined });
      } else if (result.status === 'error') {
        // An unconfirmed send must not be blindly repeated. Preserve history.
        this.failed(entry, result, lastProgress);
      }
    } catch {
      if (!this.closed) {
        this.failed(entry, { status: 'error', reason: 'delivery_failed' }, lastProgress);
      }
    } finally { controller.abort(); this.delivering = null; }
  }

  close() {
    this.closed = true; this.delivering?.controller.abort();
    for (const waiter of [...this.waiters.values()]) waiter.finish({ status: 'error', reason: 'closed' });
  }
}
