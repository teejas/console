import { execFile } from 'node:child_process';
import { summarizeOrchestratorStatus } from './blocked-alerts.mjs';

export function sanitizeHcStderr(stderr, redactValues = []) {
  let text = typeof stderr === 'string' ? stderr : '';
  const sensitive = redactValues.filter(value => typeof value === 'string' && value)
    .flatMap(value => [value, JSON.stringify(value).slice(1, -1)]);
  for (const value of [...new Set(sensitive)].sort((a, b) => b.length - a.length)) {
    text = text.split(value).join('[redacted]');
  }
  return text
    .replace(/\bBearer\s+[^\s"',;]+/gi, 'Bearer [redacted]')
    .replace(/\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{8,}/g, '[redacted]')
    .replace(/("(?:api_?key|token|authorization|password|secret)"\s*:\s*)"(?:\\.|[^"\\])*"/gi, '$1"[redacted]"')
    .replace(/\b((?:api[-_]?key|token|authorization|password|secret)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1[redacted]')
    .replace(/\/(?:Users|home|private|tmp|var|etc|opt|usr)\/[^\s"'<>]*/g, '[path]')
    .replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 2048);
}

function hcDiagnostics(command, error, stderr, redactValues) {
  return { command, exitCode: error ? (Number.isInteger(error.code) ? error.code : null) : 0,
    errorCode: typeof error?.code === 'string' && /^(?:E[A-Z0-9_]+|ABORT_ERR)$/.test(error.code) ? error.code : undefined,
    stderr: sanitizeHcStderr(stderr, redactValues) };
}

export class OrchestratorTransport {
  constructor({ hcBin = 'hc', terminal = 'orch', execFileImpl = execFile,
    retryMs = 2000, requestTimeoutMs = 45_000, redactValues = [] } = {}) {
    Object.assign(this, { hcBin, terminal, execFileImpl, retryMs, requestTimeoutMs, redactValues });
    this.pending = new Map();
  }

  async send({ requestId, text, signal, deadlineMs, onProgress }) {
    if (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]+$/.test(requestId)
        || typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > 64 * 1024) {
      return { status: 'error', reason: 'invalid_request' };
    }
    if (this.pending.has(requestId)) return { status: 'busy', completion: this.pending.get(requestId).completion };
    const controller = new AbortController();
    const deadline = Math.min(Date.now() + this.requestTimeoutMs, deadlineMs ?? Infinity);
    const combined = AbortSignal.any([controller.signal, AbortSignal.timeout(Math.max(0, deadline - Date.now())), ...(signal ? [signal] : [])]);
    const request = { requestId, text, signal: combined, deadlineMs: deadline, onProgress,
      redactValues: [...this.redactValues, text] };
    const result = await this.attempt(request);
    if (!['busy', 'blocked'].includes(result.status)) return result;
    const completion = this.retry(request).finally(() => this.pending.delete(requestId));
    this.pending.set(requestId, { controller, completion });
    return { status: result.status, ...(result.kind ? { kind: result.kind } : {}), completion };
  }

  close() {
    for (const { controller } of this.pending.values()) controller.abort();
  }

  async retry(request) {
    while (!request.signal.aborted) {
      await new Promise(resolve => {
        const done = () => { clearTimeout(timer); request.signal.removeEventListener('abort', done); resolve(); };
        const timer = setTimeout(done, Math.max(0, Math.min(this.retryMs, request.deadlineMs - Date.now())));
        request.signal.addEventListener('abort', done, { once: true });
        if (request.signal.aborted) done();
      });
      if (request.signal.aborted) break;
      const result = await this.attempt(request);
      if (!['busy', 'blocked'].includes(result.status)) return result;
    }
    return this.stopped(request);
  }

  progress(request, phase, hc, terminalState, kind) {
    request.last = { phase, hc, terminalState, ...(kind ? { kind } : {}) };
    try { request.onProgress?.(request.last); } catch {}
  }

  stopped(request) {
    const timedOut = request.signal.reason?.name === 'TimeoutError' || Date.now() >= request.deadlineMs;
    return { status: 'error', reason: timedOut ? (request.last?.phase === 'busy' ? 'busy_timeout' : 'send_timeout') : 'cancelled_or_timed_out',
      hc: request.last?.hc, terminalState: request.last?.terminalState };
  }

  async attempt(request) {
    if (request.signal.aborted || Date.now() >= request.deadlineMs) return this.stopped(request);
    return this.sendHc(request);
  }

  async runHc(args, request) {
    return new Promise(resolve => {
      try {
        this.execFileImpl(this.hcBin, args, { encoding: 'utf8', shell: false, signal: request.signal,
          timeout: Math.max(1, request.deadlineMs - Date.now()), maxBuffer: 256 * 1024 }, (error, stdout, stderr) => {
          let value;
          for (const output of [stdout, stderr]) {
            try { value = JSON.parse(output); break; } catch {}
          }
          resolve({ error, value, hc: hcDiagnostics(args[0], error, stderr, request.redactValues) });
        });
      } catch (error) { resolve({ error: true, hc: hcDiagnostics(args[0], error, '', request.redactValues) }); }
    });
  }

  async inspectStatus({ signal } = {}) {
    const controller = new AbortController();
    const combined = AbortSignal.any([controller.signal, AbortSignal.timeout(2000), ...(signal ? [signal] : [])]);
    const response = await this.runHc(['get', this.terminal, '--json'], {
      signal: combined, deadlineMs: Date.now() + 2000, redactValues: this.redactValues,
    });
    return response.error ? { state: 'unavailable' } : summarizeOrchestratorStatus(response.value);
  }

  async sendHc(request) {
    const { text, signal } = request;
    const get = await this.runHc(['get', this.terminal, '--json'], request);
    if (signal.aborted || Date.now() >= request.deadlineMs) return this.stopped(request);
    const terminal = get.value;
    if (get.error || terminal?.error || terminal?.state !== 'live' || terminal.status?.app !== 'claude-code') {
      return { status: 'error', reason: 'orchestrator_unavailable', hc: get.hc };
    }
    if (terminal.status.state === 'blocked') {
      const { kind } = summarizeOrchestratorStatus(terminal);
      this.progress(request, 'blocked', get.hc, 'blocked', kind);
      return { status: 'blocked', kind };
    }
    if (terminal.status.state === 'working') {
      this.progress(request, 'busy', get.hc, terminal.status.state);
      return { status: 'busy' };
    }
    if (!['idle', 'done'].includes(terminal.status.state)) return { status: 'error', reason: 'orchestrator_not_deliverable', hc: get.hc };
    this.progress(request, 'sending', { command: 'send', exitCode: null, stderr: '' }, terminal.status.state);
    // hc --if accepts only idle/working. A done session is ready but unseen,
    // so use the checked get status and omit --if for that state. Never force.
    const guard = terminal.status.state === 'idle' ? ['--if', 'idle'] : [];
    const sent = await this.runHc(['send', this.terminal, ...guard, '--json', text], request);
    if (sent.value?.error?.kind === 'status_mismatch' || sent.hc.exitCode === 10) {
      this.progress(request, 'busy', sent.hc, 'status_mismatch');
      if (signal.aborted || Date.now() >= request.deadlineMs) return this.stopped(request);
      return { status: 'busy' };
    }
    this.progress(request, 'sending', sent.hc, terminal.status.state);
    if (signal.aborted || Date.now() >= request.deadlineMs) return this.stopped(request);
    if (sent.error || sent.value?.error || !Number.isInteger(sent.value?.turn)) {
      return { status: 'error', reason: 'hc_delivery_unconfirmed', hc: sent.hc };
    }
    this.progress(request, 'sent', sent.hc, terminal.status.state);
    // started:false does not mean the text was not delivered. Never resend it.
    return { status: 'sent', transport: 'hc-send' };
  }
}
