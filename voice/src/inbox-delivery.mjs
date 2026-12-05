import { DEFAULT_SETTINGS } from './settings-schema.ts';

export class SocketCircuitBreaker {
  /** @param {any} options */
  constructor({ now = Date.now, resetMs = 600_000, onChange = () => {} } = {}) {
    this.now = now; this.resetMs = resetMs; this.onChange = onChange;
    this.state = 'CLOSED'; this.consecutiveUnacked = 0; this.openedAtMs = 0;
  }
  available() {
    if (this.state === 'OPEN' && this.now() - this.openedAtMs >= this.resetMs) this.state = 'HALF_OPEN';
    return this.state !== 'OPEN';
  }
  reset() {
    const changed = this.state !== 'CLOSED';
    this.state = 'CLOSED'; this.consecutiveUnacked = 0;
    if (changed) this.onChange('closed');
  }
  recordUnacked() {
    if (++this.consecutiveUnacked >= 2 || this.state === 'HALF_OPEN') {
      this.state = 'OPEN'; this.openedAtMs = this.now(); this.onChange('open');
    }
  }
}

// All queue mutations run synchronously on the server's event loop. Only hc IO yields.
export class InboxDelivery {
  /** @param {any} options */
  constructor({ inbox, transport, targetName = undefined, now = Date.now, onDelivered = () => {}, onBlocked = () => {}, log = () => {},
    socketTransport, readTarget, telemetry, queueWhenTargetDown = false, onNotice = (_kind, _entry) => {},
    ackTimeoutMs = DEFAULT_SETTINGS.ackWaitMs, getSettings = () => DEFAULT_SETTINGS, setTimer = setTimeout, clearTimer = clearTimeout }) {
    this.inbox = inbox; this.transport = transport; this.targetName = targetName; this.now = now; this.onDelivered = onDelivered;
    this.onBlocked = onBlocked; this.log = log; this.ackTimeoutMs = ackTimeoutMs; this.getSettings = getSettings;
    this.setTimer = setTimer; this.clearTimer = clearTimer;
    this.queueWhenTargetDown = queueWhenTargetDown; this.socketTransport = socketTransport; this.readTarget = readTarget; this.telemetry = telemetry; this.onNotice = onNotice;
    this.breaker = new SocketCircuitBreaker({ now, onChange: state => {
      if (state === 'open') this.socketLog({ event: 'inbox.socket_circuit_open' });
      else this.socketLog({ event: 'inbox.socket_circuit_closed' });
      if (state === 'open') this.telemetry?.counter('voice_socket_circuit_open', 1, { 'executor.transport': 'session-socket' });
    } });
    this.mode = getSettings().orchTransport; this.registration = null;
    this.unansweredStops = new Map(); this.waiters = new Map(); this.delivering = null; this.closed = false;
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
    let result = this.inbox.ack(id, identity);
    if (!result.valid && this.inbox.reviveUnacked(id, identity)) {
      result = { valid: true, state: 'delivered', entry: this.inbox.entries.get(id) };
      this.socketLog({ event: 'inbox.socket_revived', requestId: id });
    }
    if (result.valid && result.entry?.deliveryMethod === 'session-socket') this.breaker.reset();
    // An hc ack means orch is working on this request, not on unrelated work.
    if (result.valid && result.state === 'delivered') this.delivered(result.entry, 'idle');
    return result;
  }

  waitForAck(entry, signal, timeoutMs = this.ackTimeoutMs) {
    if (['acked', 'answered'].includes(this.inbox.state(entry))) return Promise.resolve(true);
    return new Promise(resolve => {
      const finish = confirmed => {
        this.clearTimer(timer); signal.removeEventListener('abort', cancel);
        if (this.delivering?.id === entry.id) delete this.delivering.confirm;
        this.clearTimer(this.delivering?.stopTimer);
        resolve(confirmed || ['acked', 'answered'].includes(this.inbox.state(entry)));
      };
      const cancel = () => finish(false);
      const timer = this.setTimer(() => finish(false), timeoutMs);
      this.delivering.confirm = finish;
      this.delivering.waiting = true;
      if (this.delivering.stopAtMs != null) this.armStopSettle();
      signal.addEventListener('abort', cancel, { once: true });
      if (signal.aborted) cancel();
    });
  }

  onSettingsReload(values) {
    if (this.mode === 'hc' && values.orchTransport === 'auto') this.breaker.reset();
    this.mode = values.orchTransport;
  }

  onSocketRegistered(reg) {
    if (!this.registration || this.registration.sessionId !== reg.sessionId || this.registration.socketPath !== reg.socketPath) this.breaker.reset();
    this.registration = reg;
    void this.poll();
  }

  onTargetStop(terminalId, ts = this.now()) {
    for (const entry of this.inbox.entries.values()) {
      if (entry.targetName !== 'secretary' || this.inbox.state(entry) !== 'acked' || entry.terminalId !== terminalId
          || !Number.isFinite(entry.ackedAtMs) || entry.ackedAtMs >= ts || this.unansweredStops.has(entry.id)) continue;
      const ackedAtMs = entry.ackedAtMs;
      const timer = this.setTimer(() => {
        this.unansweredStops.delete(entry.id);
        if (this.closed || this.inbox.state(entry) !== 'acked' || entry.ackedAtMs !== ackedAtMs) return;
        this.inbox.withdraw(entry.id, 'unanswered_stop');
        this.socketLog({ event: 'inbox.unanswered_stop', requestId: entry.id });
        this.onNotice('unanswered', entry);
        void this.poll();
      }, Math.max(0, ts + 5000 - this.now()));
      timer?.unref?.(); this.unansweredStops.set(entry.id, timer);
    }
    const attempt = this.delivering;
    if (attempt?.socket && attempt.terminalId === terminalId && ts > attempt.writtenAtMs) {
      attempt.stopAtMs = ts;
      if (attempt.waiting) this.armStopSettle();
    }
  }

  armStopSettle() {
    const attempt = this.delivering;
    if (attempt.stopTimer) return;
    attempt.stopTimer = this.setTimer(() => attempt.confirm?.(false), Math.max(0, attempt.stopAtMs + 5000 - this.now()));
  }

  socketLog(event) {
    this.log(event);
    const entry = this.inbox.entries.get(event.requestId);
    this.telemetry?.log?.(event.event, { 'voice.request_id': event.requestId, 'executor.transport': entry?.deliveryMethod },
      { traceparent: entry?.traceparent });
  }

  fallback(entry, reason) {
    this.inbox.requeue(entry.id);
    this.socketLog({ event: 'inbox.socket_fallback', requestId: entry.id, reason });
    this.telemetry?.counter('voice_socket_fallback', 1, { 'executor.transport': 'hc-send', 'error_class': reason });
  }

  async sendSocket(entry, request, settings) {
    const mode = this.getSettings().orchTransport;
    if (mode === 'hc' || !this.socketTransport) return null;
    const target = await this.readTarget({ signal: request.signal });
    if (target?.state !== 'live' || target.status?.app !== 'claude-code') return { status: 'target_down' };
    if (target.status.state === 'blocked') return { status: 'blocked', kind: target.status.kind };
    if (mode === 'auto' && !this.breaker.available()) { this.fallback(entry, 'circuit_open'); return null; }
    let result;
    try { result = await this.socketTransport.send({ ...request, onWriting: (reg, terminalState) => {
      this.inbox.deliver(entry.id, 'session-socket', reg);
      Object.assign(this.delivering, { socket: true, terminalId: reg.terminalId, writtenAtMs: this.now() });

    } }); } catch { result = { status: this.delivering.socket ? 'post_write' : 'pre_write', reason: 'connect_failed' }; }
    if (result.status === 'pre_write') {
      if (!['pending', 'delivered'].includes(this.inbox.state(entry))) return { status: 'error', reason: 'request_retired' };
      this.inbox.requeue(entry.id);
      if (mode === 'auto') { this.fallback(entry, result.reason); return null; }
      return { status: 'error', reason: result.reason };
    }
    if (result.status === 'written') {
      if (result.terminalState === 'working') this.onNotice('working', entry);
      const waitMs = result.terminalState === 'working'
        ? Math.max(0, settings.requestTimeoutMs - (this.now() - this.delivering.writtenAtMs)) : settings.ackWaitMs;
      const confirmed = await this.waitForAck(entry, request.signal, waitMs);
      if (confirmed) return { status: 'socket_acked', terminalState: result.terminalState };
      if (result.terminalState === 'working' && this.now() - this.delivering.writtenAtMs >= settings.requestTimeoutMs) {
        this.socketLog({ event: 'inbox.socket_wait_capped', requestId: entry.id });
      }
    }
    if (['written', 'post_write'].includes(result.status)) {
      // Even a post-connect write error may have raced a valid hook ack.
      if (['acked', 'answered'].includes(this.inbox.state(entry))) return { status: 'socket_acked', terminalState: result.terminalState };
      if (this.closed) return { status: 'error', reason: 'closed' };
      this.socketLog({ event: 'inbox.socket_unacked', requestId: entry.id });
      this.telemetry?.counter('voice_socket_unacked', 1, { 'executor.transport': 'session-socket', 'error_class': 'socket_unacked' });
      this.breaker.recordUnacked();
      this.onNotice('unacked', entry);
      return { status: 'error', reason: 'socket_unacked' };
    }
    return result;
  }

  failed(entry, result, lastProgress) {
    const reason = result.reason || 'delivery_failed';
    this.inbox.withdraw(entry.id, reason);
    this.log({ event: 'inbox.withdrawn', requestId: entry.id, status: 'error', reason,
      hc: result.hc ?? lastProgress?.hc });
    this.telemetry?.log?.('inbox.delivery.withdrawn', {
      'voice.request_id': entry.id,
      correlation_id: entry.correlation_id ?? entry.id,
      'executor.transport': entry.deliveryMethod ?? this.getSettings().orchTransport,
      error_class: reason,
      ...(Number.isFinite(entry.createdAtMs) ? { duration_ms: Math.max(0, this.now() - entry.createdAtMs) } : {}),
    }, { traceparent: this.delivering?.deliverySpan?.traceparent ?? entry.traceparent });
    this.waiters.get(entry.id)?.finish({ ...result, status: 'error', reason });
  }

  claim(identity) {
    // A hook cannot steal an hc send already in progress.
    if (this.closed || this.delivering) return null;
    const entry = this.inbox.oldestPending(this.targetName);
    if (!entry) return null;
    const delivered = this.inbox.deliver(entry.id, 'hook-inject', identity);
    const result = this.inbox.ack(delivered.id, identity);
    if (!result.valid) return null;
    this.delivered(result.entry, identity?.hookEvent === 'Stop' ? 'idle' : 'working');
    return result.entry;
  }

  async poll() {
    if (this.closed || this.delivering) return;
    const entry = this.inbox.oldestPending(this.targetName);
    if (!entry) return;
    const controller = new AbortController();
    const settings = this.waiters.get(entry.id)?.request.settings ?? entry.settings ?? this.getSettings();
    const pollStartedAtMs = this.now();
    const deliverySpan = this.telemetry?.startSpan?.('orch.delivery', {
      parent: entry.traceparent,
      attributes: {
        'voice.request_id': entry.id,
        correlation_id: entry.correlation_id ?? entry.id,
        'executor.transport': this.getSettings().orchTransport,
      },
    });
    this.delivering = { id: entry.id, controller, deliverySpan };
    let deliveryOutcome = 'failed';
    let deliveryErrorClass;
    /** @type {any} */
    let lastProgress;
    try {
      const relation = entry.followUpTo ? `(Follow-up to ${entry.followUpTo}) `
        : entry.supersedesId ? `(Supersedes ${entry.supersedesId}) ` : '';
      const tag = entry.kind === 'typed' ? 'typed' : 'voice';
      const rawPreview = entry.kind === 'typed'
        ? entry.transcript.replace(/\s+/gu, ' ').trim()
        : entry.transcript;
      const preview = `${relation}${rawPreview}`.slice(0, 300);
      const request = { requestId: entry.id,
        text: `[${tag}:${entry.id}] ${preview}`, retry: false,
        signal: controller.signal, preSendTimeoutMs: settings.presendMs, settings,
        traceparent: deliverySpan?.traceparent ?? entry.traceparent,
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
        } };
      let targetDown = false;
      if (this.queueWhenTargetDown && this.getSettings().orchTransport === 'hc') {
        const target = await this.readTarget({ signal: controller.signal });
        targetDown = target?.state !== 'live' || target.status?.app !== 'claude-code';
      }
      const result = targetDown ? { status: 'target_down' } : this.getSettings().orchTransport === 'hc' || !this.socketTransport
        ? await this.transport.send(request) : await this.sendSocket(entry, request, settings) ?? await this.transport.send(request);
      if (this.closed) { deliveryOutcome = 'closed'; return; }
      if (result.status === 'socket_acked') {
        deliveryOutcome = 'sent';
        this.delivered(entry, result.terminalState);
      }
      else if (result.status === 'target_down' || (this.queueWhenTargetDown && result.reason === 'orchestrator_unavailable')) {
        deliveryOutcome = 'queued'; deliveryErrorClass = 'target_down';
        this.onNotice('offline', entry);
        this.waiters.get(entry.id)?.queued({ status: 'busy', terminalState: 'unavailable', reason: 'target_down' });
      }
      else if (result.status === 'sent' || ['acked', 'answered'].includes(this.inbox.state(entry))) {
        deliveryOutcome = 'sent';
        this.inbox.deliver(entry.id, 'hc-send');
        this.delivered(this.inbox.entries.get(entry.id), 'idle');
      }
      else if (result.status === 'unconfirmed') {
        // hc may have typed the request before timing out. Keep it delivered,
        // reserve the queue, and accept only proof for this exact ID. Never resend.
        this.log({ event: 'inbox.unconfirmed', requestId: entry.id, reason: result.reason, hc: result.hc });
        this.telemetry?.log?.('inbox.delivery.unconfirmed', {
          'voice.request_id': entry.id,
          correlation_id: entry.correlation_id ?? entry.id,
          'executor.transport': this.inbox.entries.get(entry.id)?.deliveryMethod ?? 'hc-send',
          ...(typeof result.reason === 'string' ? { error_class: result.reason } : {}),
          duration_ms: Math.max(0, this.now() - pollStartedAtMs),
        }, { traceparent: deliverySpan?.traceparent ?? entry.traceparent });
        this.waiters.get(entry.id)?.request.onProgress?.({ phase: 'unconfirmed', reason: result.reason, hc: result.hc });
        const confirmed = await this.waitForAck(entry, controller.signal, settings.ackWaitMs);
        if (this.closed) { deliveryOutcome = 'closed'; return; }
        if (confirmed) { deliveryOutcome = 'sent'; this.delivered(entry, 'idle'); }
        else { deliveryOutcome = 'failed'; deliveryErrorClass = result.reason; this.failed(entry, result, lastProgress); }
      }
      else if (['busy', 'blocked'].includes(result.status) || result.reason === 'presend_timeout') {
        // A refused status race or pre-send timeout means hc typed nothing.
        // Allow a hook or later poll to retry; never roll back an acked request.
        const requeueReason = result.reason ?? lastProgress?.terminalState ?? result.status;
        deliveryOutcome = 'requeued'; deliveryErrorClass = requeueReason;
        this.inbox.requeue(entry.id);
        this.log({ event: 'inbox.requeued', requestId: entry.id, status: result.status,
          reason: requeueReason,
          hc: result.hc ?? lastProgress?.hc,
          ...(result.kind ? { kind: result.kind } : {}) });
        this.telemetry?.log?.('inbox.delivery.requeued', {
          'voice.request_id': entry.id,
          correlation_id: entry.correlation_id ?? entry.id,
          'executor.transport': this.getSettings().orchTransport,
          ...(typeof requeueReason === 'string' ? { error_class: requeueReason } : {}),
          duration_ms: Math.max(0, this.now() - pollStartedAtMs),
        }, { traceparent: deliverySpan?.traceparent ?? entry.traceparent });
        this.waiters.get(entry.id)?.queued({ ...result, status: result.status === 'error' ? 'busy' : result.status,
          terminalState: result.status === 'busy' ? 'working' : result.status === 'blocked' ? 'blocked' : undefined });
      } else if (result.status === 'error') {
        // An unconfirmed send must not be blindly repeated. Preserve history.
        deliveryOutcome = 'failed'; deliveryErrorClass = result.reason ?? 'delivery_failed';
        this.failed(entry, result, lastProgress);
      }
    } catch {
      if (!this.closed) {
        deliveryOutcome = 'failed'; deliveryErrorClass = 'delivery_failed';
        this.failed(entry, { status: 'error', reason: 'delivery_failed' }, lastProgress);
      } else {
        deliveryOutcome = 'closed';
      }
    } finally {
      deliverySpan?.end({
        'event.name': deliveryOutcome,
        'executor.transport': this.inbox.entries.get(entry.id)?.deliveryMethod ?? this.getSettings().orchTransport,
        duration_ms: Math.max(0, this.now() - pollStartedAtMs),
        ...(typeof deliveryErrorClass === 'string' ? { error_class: deliveryErrorClass } : {}),
      });
      controller.abort(); this.clearTimer(this.delivering?.stopTimer); this.delivering = null;
    }
  }

  close() {
    this.closed = true; this.delivering?.controller.abort();
    for (const timer of this.unansweredStops.values()) this.clearTimer(timer);
    this.unansweredStops.clear();
    for (const waiter of [...this.waiters.values()]) waiter.finish({ status: 'error', reason: 'closed' });
  }
}
