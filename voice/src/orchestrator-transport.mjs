import { redactSecrets } from './secret-redaction.mjs';
import { execFile } from 'node:child_process';
import { summarizeOrchestratorStatus } from './blocked-alerts.mjs';
import { DEFAULT_SETTINGS } from './settings-schema.mjs';

export function sanitizeHcStderr(stderr, redactValues = [], { firstLine = false } = {}) {
  let text = typeof stderr === 'string' ? stderr : '';
  const sensitive = redactValues.filter(value => typeof value === 'string' && value)
    .flatMap(value => [value, JSON.stringify(value).slice(1, -1)]);
  for (const value of [...new Set(sensitive)].sort((a, b) => b.length - a.length)) {
    text = text.split(value).join('[redacted]');
  }
  text = text
    .replace(/\bBearer\s+[^\s"',;]+/gi, 'Bearer [redacted]')
    .replace(/\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{8,}/g, '[redacted]')
    .replace(/("(?:api_?key|token|authorization|password|secret)"\s*:\s*)"(?:\\.|[^"\\])*"/gi, '$1"[redacted]"')
    .replace(/\b((?:api[-_]?key|token|authorization|password|secret)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1[redacted]')
    .replace(/\/(?:Users|home|private|tmp|var|etc|opt|usr)\/[^\s"'<>]*/g, '[path]');
  text = redactSecrets(text);
  return (firstLine ? text.split(/\r?\n/, 1)[0] : text).replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 2048);
}

function hcDiagnostics(command, error, stderr, redactValues, elapsedMs) {
  return { command, exitCode: error ? (Number.isInteger(error.code) ? error.code : null) : 0,
    errorCode: typeof error?.code === 'string' && /^(?:E[A-Z0-9_]+|ABORT_ERR)$/.test(error.code) ? error.code : undefined,
    elapsedMs, stderr: sanitizeHcStderr(stderr, redactValues),
    stderrFirstLine: sanitizeHcStderr(stderr, redactValues, { firstLine: true }) };
}

const ansiPattern = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const rulePattern = /^\s*[─━═]{20,}\s*$/;
const strictDialogPattern = /(?:^\s*❯\s*1\.\s*Yes\b|\bEsc to cancel\b|\bEnter to select\b)/im;
const promptDialogPattern = /(?:^\s*❯\s*\d+\.\s*\S|\bDo you want to\b|\bEsc to cancel\b|\bEnter to select\b)/im;
const bgAgentTimerPattern = /^(\s*◯\b[^\n]*?)\b(?:\d+m\s+)?\d+s(?:\s*·\s*[↓↑]\s*[\d.]+k?\s*tokens?)?/gm;

export function parseScreen(stdout, tailLines = 15) {
  const clean = String(stdout ?? '').replace(ansiPattern, '').replace(/\r\n/g, '\n');
  const lines = clean.split('\n');
  while (lines.length && !lines.at(-1).trim()) lines.pop();
  // Locate Claude Code's input box framed by two horizontal rules (topRule..r2),
  // excluding dialogs whose inner lines contain numbered options or dialog markers.
  let topRule = -1, draft = false;
  for (let r2 = lines.length - 1; r2 >= Math.max(0, lines.length - 15); r2--) {
    if (!rulePattern.test(lines[r2])) continue;
    for (let r1 = r2 - 1; r1 >= Math.max(0, r2 - 6); r1--) {
      if (!rulePattern.test(lines[r1])) continue;
      const boxLines = lines.slice(r1 + 1, r2);
      const box = boxLines.join('\n');
      if (/^\s*❯(?:\s|$)/m.test(box) && !promptDialogPattern.test(box)) {
        topRule = r1;
        // Require the input-box line after '❯' (and any continuation lines) to be empty
        // so voice delivery never merges with a half-typed draft.
        const emptyPrompt = boxLines.some(line => /^\s*❯\s*$/.test(line))
          && boxLines.every(line => /^\s*(?:❯\s*)?$/.test(line));
        draft = !emptyPrompt;
        break;
      }
    }
    if (topRule >= 0) break;
  }
  if (topRule < 0 && lines.length && /^\s*❯\s*\S/.test(lines.at(-1))) draft = true;
  const bottomRegion = (topRule >= 0 ? lines.slice(topRule) : lines.slice(-20)).join('\n');
  const lastRegion = lines.slice(-tailLines).join('\n');
  const dialog = promptDialogPattern.test(bottomRegion) || strictDialogPattern.test(lastRegion);
  const transcriptLines = topRule >= 0 ? lines.slice(0, topRule) : lines;
  const transcript = transcriptLines.slice(-tailLines).join('\n').replace(bgAgentTimerPattern, '$1');
  return { transcript, dialog, draft };
}

export class OrchestratorTransport {
  constructor({ hcBin = 'hc', terminal = 'orch', execFileImpl = execFile,
    retryMs = 2000, screenStabilityMs = DEFAULT_SETTINGS.stabilityGapMs,
    requestTimeoutMs = DEFAULT_SETTINGS.requestTimeoutMs, sendTimeoutMs = DEFAULT_SETTINGS.sendMs,
    redactValues = [], isHookIdle = () => false, telemetry = null } = {}) {
    Object.assign(this, { hcBin, terminal, execFileImpl, retryMs, screenStabilityMs, requestTimeoutMs, sendTimeoutMs, redactValues, isHookIdle });
    this.telemetry = telemetry;
    this.pending = new Map();
  }

  async send({ requestId, text, signal, deadlineMs, preSendTimeoutMs, onProgress, retry = true, settings, traceparent = undefined }) {
    if (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]+$/.test(requestId)
        || typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > 64 * 1024) {
      return { status: 'error', reason: 'invalid_request' };
    }
    if (this.pending.has(requestId)) return { status: 'busy', completion: this.pending.get(requestId).completion };
    const controller = new AbortController();
    const deadline = Math.min(Date.now() + (settings?.requestTimeoutMs ?? this.requestTimeoutMs), deadlineMs ?? Infinity);
    const combined = AbortSignal.any([controller.signal, AbortSignal.timeout(Math.max(0, deadline - Date.now())), ...(signal ? [signal] : [])]);
    const request = { requestId, text, signal: combined, deadlineMs: deadline, preSendTimeoutMs: preSendTimeoutMs ?? settings?.presendMs ?? DEFAULT_SETTINGS.presendMs, onProgress,
      settings, traceparent, sendTimeoutMs: settings?.sendMs ?? this.sendTimeoutMs,
      screenStabilityMs: settings?.stabilityGapMs ?? this.screenStabilityMs,
      overallSignal: combined, overallDeadlineMs: deadline,
      redactValues: [...this.redactValues, text] };
    const result = await this.attempt(request);
    if (!retry || !['busy', 'blocked'].includes(result.status)) return result;
    const completion = this.retry(request).finally(() => this.pending.delete(requestId));
    this.pending.set(requestId, { controller, completion });
    return { status: result.status, ...(result.kind ? { kind: result.kind } : {}), completion };
  }

  close() {
    for (const { controller } of this.pending.values()) controller.abort();
  }

  sleep(ms, request) {
    return new Promise(resolve => {
      const done = () => { clearTimeout(timer); request.signal.removeEventListener('abort', done); resolve(); };
      const timer = setTimeout(done, Math.max(0, Math.min(ms, request.deadlineMs - Date.now())));
      request.signal.addEventListener('abort', done, { once: true });
      if (request.signal.aborted) done();
    });
  }

  async retry(request) {
    while (!request.signal.aborted) {
      await this.sleep(this.retryMs, request);
      if (request.signal.aborted) break;
      const result = await this.attempt(request);
      if (!['busy', 'blocked'].includes(result.status)) return result;
    }
    return this.stopped(request);
  }

  progress(request, phase, hc, terminalState, kind) {
    request.last = { phase, hc, terminalState, ...(kind ? { kind } : {}) };
    this.telemetry?.log?.(`transport.${phase}`, {
      'voice.request_id': request.requestId,
      correlation_id: request.requestId,
      'executor.transport': 'hc-send',
      ...(Number.isFinite(hc?.elapsedMs) ? { duration_ms: Math.max(0, hc.elapsedMs) } : {}),
      ...(phase === 'blocked' && typeof kind === 'string' ? { error_class: kind }
        : phase === 'busy' && typeof terminalState === 'string' ? { error_class: terminalState } : {}),
    }, request.traceparent ? { traceparent: request.traceparent } : undefined);
    try { request.onProgress?.(request.last); } catch {}
  }

  stopped(request) {
    const timedOut = request.signal.reason?.name === 'TimeoutError' || Date.now() >= request.deadlineMs;
    return { status: timedOut && request.last?.phase === 'sending' ? 'unconfirmed' : 'error',
      reason: timedOut ? (request.last?.phase === 'sending' ? 'send_timeout'
        : request.last?.phase === 'busy' ? 'busy_timeout' : 'presend_timeout') : 'cancelled_or_timed_out',
      hc: request.last?.hc, terminalState: request.last?.terminalState };
  }

  phaseBudget(request, timeoutMs) {
    const deadlineMs = Math.min(request.overallDeadlineMs, Date.now() + timeoutMs);
    return { deadlineMs, signal: AbortSignal.any([request.overallSignal,
      AbortSignal.timeout(Math.max(0, deadlineMs - Date.now()))]) };
  }

  async attempt(request) {
    if (request.signal.aborted || Date.now() >= request.deadlineMs) return this.stopped(request);
    const attempt = { ...request, ...this.phaseBudget(request, request.preSendTimeoutMs ?? this.requestTimeoutMs) };
    try { return await this.sendHc(attempt); }
    finally { request.last = attempt.last; }
  }

  async runHc(args, request) {
    const startedAtMs = Date.now();
    return new Promise(resolve => {
      const finish = (error, stdout, stderr) => {
        let value;
        for (const output of [stdout, stderr]) {
          try { value = JSON.parse(output); break; } catch {}
        }
        const hc = hcDiagnostics(args[0], error, stderr, request.redactValues, Date.now() - startedAtMs);
        request.last = { ...request.last, hc };
        resolve({ error, stdout: typeof stdout === 'string' ? stdout : '', value, hc });
      };
      try {
        this.execFileImpl(this.hcBin, args, { encoding: 'utf8', shell: false, signal: request.signal,
          timeout: Math.max(1, request.deadlineMs - Date.now()), maxBuffer: 256 * 1024 }, finish);
      } catch (error) { finish(error, '', ''); }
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
    const hookIdle = terminal.status.state === 'working' && Boolean(this.isHookIdle?.(terminal, request));
    if (terminal.status.state === 'working' && !hookIdle) {
      this.progress(request, 'busy', get.hc, terminal.status.state);
      return { status: 'busy' };
    }
    if (!hookIdle && !['idle', 'done'].includes(terminal.status.state)) return { status: 'error', reason: 'orchestrator_not_deliverable', hc: get.hc };
    if (hookIdle) {
      // Prove the transcript region above the input box is stable across two
      // snapshots and no permission/question dialog is visible, while ignoring
      // live timers in the background-task panel below the input box.
      const first = await this.runHc(['read', this.terminal], request);
      if (signal.aborted || Date.now() >= request.deadlineMs) return this.stopped(request);
      if (first.error) { this.progress(request, 'busy', first.hc, 'screen_read_failed'); return { status: 'busy' }; }
      const snap1 = parseScreen(first.stdout);
      if (snap1.dialog) { this.progress(request, 'busy', first.hc, 'screen_dialog'); return { status: 'busy' }; }
      if (snap1.draft) { this.progress(request, 'busy', first.hc, 'screen_draft'); return { status: 'busy' }; }
      await this.sleep(request.screenStabilityMs, request);
      if (signal.aborted || Date.now() >= request.deadlineMs) return this.stopped(request);
      if (!this.isHookIdle?.(terminal, request)) { this.progress(request, 'busy', get.hc, 'working'); return { status: 'busy' }; }
      const second = await this.runHc(['read', this.terminal], request);
      if (signal.aborted || Date.now() >= request.deadlineMs) return this.stopped(request);
      if (second.error) { this.progress(request, 'busy', second.hc, 'screen_read_failed'); return { status: 'busy' }; }
      const snap2 = parseScreen(second.stdout);
      if (snap2.dialog) { this.progress(request, 'busy', second.hc, 'screen_dialog'); return { status: 'busy' }; }
      if (snap2.draft) { this.progress(request, 'busy', second.hc, 'screen_draft'); return { status: 'busy' }; }
      if (snap1.transcript !== snap2.transcript) {
        this.progress(request, 'busy', second.hc, 'screen_changing');
        return { status: 'busy' };
      }
      if (!this.isHookIdle?.(terminal, request)) { this.progress(request, 'busy', get.hc, 'working'); return { status: 'busy' }; }
    }
    const effectiveState = hookIdle ? 'done' : terminal.status.state;
    // Idle checks retain their short budget. The send gets a fresh budget,
    // bounded by the caller's overall request deadline and cancellation signal.
    Object.assign(request, this.phaseBudget(request, request.sendTimeoutMs));
    this.progress(request, 'sending', { command: 'send', exitCode: null, stderr: '' }, effectiveState);
    // A failed pre-send persistence callback must prevent terminal input.
    if (request.signal.aborted) return this.stopped(request);
    // hc --if accepts only idle/working. For done, omit --if (hc has no --if done).
    // For hook-confirmed idle while hc reports working (background agents), guard
    // with --if working so a sudden transition to blocked returns status_mismatch
    // and requeues instead of typing into a dialog. Never force.
    const guard = effectiveState === 'idle' ? ['--if', 'idle']
      : hookIdle ? ['--if', 'working'] : [];
    const sent = await this.runHc(['send', this.terminal, ...guard, '--json', text], request);
    if (sent.value?.error?.kind === 'status_mismatch' || sent.hc.exitCode === 10) {
      this.progress(request, 'busy', sent.hc, 'status_mismatch');
      if (request.signal.aborted || Date.now() >= request.deadlineMs) return this.stopped(request);
      return { status: 'busy' };
    }
    this.progress(request, 'sending', sent.hc, effectiveState);
    if (request.signal.aborted || Date.now() >= request.deadlineMs) return this.stopped(request);
    if (sent.error?.killed || sent.error?.code === 'ETIMEDOUT') {
      return { status: 'unconfirmed', reason: 'send_timeout', hc: sent.hc, terminalState: effectiveState };
    }
    if (sent.error || sent.value?.error || !Number.isInteger(sent.value?.turn)) {
      return { status: 'error', reason: 'hc_delivery_unconfirmed', hc: sent.hc };
    }
    this.progress(request, 'sent', sent.hc, effectiveState);
    // started:false does not mean the text was not delivered. Never resend it.
    return { status: 'sent', transport: 'hc-send' };
  }
}
