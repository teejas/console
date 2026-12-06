import { redactSecrets } from './secret-redaction.ts';
import { execFile } from 'node:child_process';
import { summarizeOrchestratorStatus } from './blocked-alerts.ts';
import { DEFAULT_SETTINGS, type VoiceSettingsValues } from './settings-schema.ts';
import type { TerminalStatusInput, OrchestratorStatus, ManagedExecFile } from './blocked-alerts.ts';
import type { TelemetryClient } from './telemetry.ts';

export interface HcError extends Error {
  code?: string | number;
  killed?: boolean;
}

export interface HcDiagnostics {
  command: string;
  exitCode: number | null;
  errorCode?: string;
  elapsedMs?: number;
  stderr: string;
  stderrFirstLine?: string;
}

export interface TransportProgress {
  phase?: string;
  hc?: HcDiagnostics;
  terminalState?: string;
  kind?: string;
  reason?: string;
}

export interface TransportResult {
  status: string;
  reason?: string;
  kind?: string;
  transport?: string;
  terminalState?: string;
  hc?: HcDiagnostics;
  completion?: Promise<TransportResult>;
}

export type TransportSettings = Partial<Pick<VoiceSettingsValues, 'requestTimeoutMs' | 'presendMs' | 'sendMs' | 'stabilityGapMs'>>;

export interface TransportRequest {
  requestId: string;
  text: string;
  signal?: AbortSignal;
  deadlineMs?: number;
  preSendTimeoutMs?: number;
  onProgress?: (event: TransportProgress) => void;
  retry?: boolean;
  settings?: TransportSettings;
  traceparent?: string;
}

interface HcRequest {
  signal: AbortSignal;
  deadlineMs: number;
  redactValues: string[];
  last?: TransportProgress;
}

export interface ActiveTransportRequest extends HcRequest {
  requestId: string;
  text: string;
  preSendTimeoutMs: number;
  onProgress?: (event: TransportProgress) => void;
  settings?: TransportSettings;
  traceparent?: string;
  sendTimeoutMs: number;
  screenStabilityMs: number;
  overallSignal: AbortSignal;
  overallDeadlineMs: number;
}

interface HcValue extends TerminalStatusInput {
  address?: string;
  error?: { kind?: string };
  turn?: number;
}

interface HcResponse {
  error: HcError | null;
  stdout: string;
  value?: HcValue | null;
  hc: HcDiagnostics;
}

export type HcExecOptions = Parameters<ManagedExecFile>[2] & { signal: AbortSignal };
export type HcExecFile = (file: string, args: string[], options: HcExecOptions,
  callback: (error: HcError | null, stdout: string, stderr: string) => void) => unknown;

export interface OrchestratorTransportOptions {
  hcBin?: string;
  terminal?: string;
  execFileImpl?: HcExecFile;
  retryMs?: number;
  screenStabilityMs?: number;
  requestTimeoutMs?: number;
  sendTimeoutMs?: number;
  redactValues?: string[];
  isHookIdle?: (terminal: HcValue, request: ActiveTransportRequest) => boolean;
  observeTarget?: ((terminal: HcValue) => void) | null;
  telemetry?: Partial<Pick<TelemetryClient, 'log'>> | null;
  now?: () => number;
}


export function sanitizeHcStderr(stderr: unknown, redactValues: readonly string[] = [], { firstLine = false }: { firstLine?: boolean } = {}) {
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

function hcDiagnostics(command: string, error: HcError | null, stderr: string, redactValues: string[], elapsedMs: number): HcDiagnostics {
  return { command, exitCode: error ? (Number.isInteger(error.code) ? error.code as number : null) : 0,
    errorCode: typeof error?.code === 'string' && /^(?:E[A-Z0-9_]+|ABORT_ERR)$/.test(error.code) ? error.code : undefined,
    elapsedMs, stderr: sanitizeHcStderr(stderr, redactValues),
    stderrFirstLine: sanitizeHcStderr(stderr, redactValues, { firstLine: true }) };
}

const ansiPattern = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const rulePattern = /^\s*(?:[─━═]+\s+\S(?:[^\n]{0,60}\S)?\s+)?[─━═]{20,}(?:\s+\S(?:[^\n]{0,60}\S)?\s+[─━═]+)?\s*$/;
const strictDialogPattern = /(?:^\s*❯\s*1\.\s*Yes\b|\bEsc to cancel\b|\bEnter to select\b)/im;
const promptDialogPattern = /(?:^\s*❯\s*\d+\.\s*\S|\bDo you want to\b|\bEsc to cancel\b|\bEnter to select\b)/im;
const bgAgentTimerPattern = /^(\s*◯\s+[^\n]*?)\b(?:\d+h\s+)?(?:\d+m\s+)?\d+s(?:\s*·\s*[↓↑]\s*[\d.]+[kM]?\s*tokens?)?/gm;

export function parseScreen(stdout: unknown, tailLines = 15) {
  const clean = String(stdout ?? '').replace(ansiPattern, '').replace(/\r\n/g, '\n');
  const lines = clean.split('\n');
  while (lines.length && !lines.at(-1)!.trim()) lines.pop();
  let topRule = -1, draft = false;
  for (let r2 = lines.length - 1; r2 >= Math.max(0, lines.length - 25); r2--) {
    if (!rulePattern.test(lines[r2])) continue;
    for (let r1 = r2 - 1; r1 >= Math.max(0, r2 - 6); r1--) {
      if (!rulePattern.test(lines[r1])) continue;
      const boxLines = lines.slice(r1 + 1, r2);
      const box = boxLines.join('\n');
      if (/^\s*❯(?:\s|$)/m.test(box) && !promptDialogPattern.test(box)) {
        topRule = r1;
        const emptyPrompt = boxLines.some(line => /^\s*❯\s*$/.test(line))
          && boxLines.every(line => /^\s*(?:❯\s*)?$/.test(line));
        draft = !emptyPrompt;
        break;
      }
    }
    if (topRule >= 0) break;
  }
  if (topRule < 0 && lines.length && /^\s*❯\s*\S/.test(lines.at(-1)!)) draft = true;
  const bottomRegion = (topRule >= 0 ? lines.slice(topRule) : lines.slice(-20)).join('\n');
  const lastRegion = lines.slice(-tailLines).join('\n');
  const dialog = promptDialogPattern.test(bottomRegion) || strictDialogPattern.test(lastRegion);
  const transcriptLines = topRule >= 0 ? lines.slice(0, topRule) : lines;
  const transcript = transcriptLines.slice(-tailLines).join('\n').replace(bgAgentTimerPattern, '$1');
  return { transcript, dialog, draft };
}

export class OrchestratorTransport {
  declare hcBin: string;
  declare terminal: string;
  declare execFileImpl: HcExecFile;
  declare retryMs: number;
  declare screenStabilityMs: number;
  declare requestTimeoutMs: number;
  declare sendTimeoutMs: number;
  declare redactValues: string[];
  declare isHookIdle: NonNullable<OrchestratorTransportOptions['isHookIdle']>;
  declare observeTarget: OrchestratorTransportOptions['observeTarget'];
  declare now: () => number;
  declare telemetry: OrchestratorTransportOptions['telemetry'];
  declare pending: Map<string, { controller: AbortController; completion: Promise<TransportResult> }>;

  constructor({ hcBin = 'hc', terminal = 'orch', execFileImpl = execFile as HcExecFile,
    retryMs = 2000, screenStabilityMs = DEFAULT_SETTINGS.stabilityGapMs,
    requestTimeoutMs = DEFAULT_SETTINGS.requestTimeoutMs, sendTimeoutMs = DEFAULT_SETTINGS.sendMs,
    redactValues = [], isHookIdle = () => false, observeTarget = null, telemetry = null, now = Date.now }: OrchestratorTransportOptions = {}) {
    Object.assign(this, { hcBin, terminal, execFileImpl, retryMs, screenStabilityMs, requestTimeoutMs, sendTimeoutMs, redactValues, isHookIdle });
    this.observeTarget = observeTarget;
    this.now = now;
    this.telemetry = telemetry;
    this.pending = new Map();
  }

  async send({ requestId, text, signal, deadlineMs, preSendTimeoutMs, onProgress, retry = true, settings, traceparent = undefined }: TransportRequest): Promise<TransportResult> {
    if (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]+$/.test(requestId)
        || typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > 64 * 1024) {
      return { status: 'error', reason: 'invalid_request' };
    }
    if (this.pending.has(requestId)) return { status: 'busy', completion: this.pending.get(requestId)!.completion };
    const controller = new AbortController();
    const deadline = Math.min(this.now() + (settings?.requestTimeoutMs ?? this.requestTimeoutMs), deadlineMs ?? Infinity);
    const combined = AbortSignal.any([controller.signal, AbortSignal.timeout(Math.max(0, deadline - this.now())), ...(signal ? [signal] : [])]);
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

  sleep(ms: number, request: HcRequest): Promise<void> {
    return new Promise<void>(resolve => {
      const done = () => { clearTimeout(timer); request.signal.removeEventListener('abort', done); resolve(); };
      const timer = setTimeout(done, Math.max(0, Math.min(ms, request.deadlineMs - this.now())));
      request.signal.addEventListener('abort', done, { once: true });
      if (request.signal.aborted) done();
    });
  }

  async retry(request: ActiveTransportRequest): Promise<TransportResult> {
    while (!request.signal.aborted) {
      await this.sleep(this.retryMs, request);
      if (request.signal.aborted) break;
      const result = await this.attempt(request);
      if (!['busy', 'blocked'].includes(result.status)) return result;
    }
    return this.stopped(request);
  }

  progress(request: ActiveTransportRequest, phase: string, hc: HcDiagnostics, terminalState?: string, kind?: string) {
    request.last = { phase, hc, terminalState, ...(kind ? { kind } : {}) };
    this.telemetry?.log?.(`transport.${phase}`, {
      'voice.request_id': request.requestId,
      correlation_id: request.requestId,
      'executor.transport': 'hc-send',
      ...(Number.isFinite(hc?.elapsedMs) ? { duration_ms: Math.max(0, hc.elapsedMs!) } : {}),
      ...(phase === 'blocked' && typeof kind === 'string' ? { error_class: kind }
        : phase === 'busy' && typeof terminalState === 'string' ? { error_class: terminalState } : {}),
    }, request.traceparent ? { traceparent: request.traceparent } : undefined);
    try { request.onProgress?.(request.last); } catch {}
  }

  stopped(request: ActiveTransportRequest): TransportResult {
    const timedOut = request.signal.reason?.name === 'TimeoutError' || this.now() >= request.deadlineMs;
    return { status: timedOut && request.last?.phase === 'sending' ? 'unconfirmed' : 'error',
      reason: timedOut ? (request.last?.phase === 'sending' ? 'send_timeout'
        : request.last?.phase === 'busy' ? 'busy_timeout' : 'presend_timeout') : 'cancelled_or_timed_out',
      hc: request.last?.hc, terminalState: request.last?.terminalState };
  }

  phaseBudget(request: ActiveTransportRequest, timeoutMs: number) {
    const deadlineMs = Math.min(request.overallDeadlineMs, this.now() + timeoutMs);
    return { deadlineMs, signal: AbortSignal.any([request.overallSignal,
      AbortSignal.timeout(Math.max(0, deadlineMs - this.now()))]) };
  }

  async attempt(request: ActiveTransportRequest): Promise<TransportResult> {
    if (request.signal.aborted || this.now() >= request.deadlineMs) return this.stopped(request);
    const attempt = { ...request, ...this.phaseBudget(request, request.preSendTimeoutMs ?? this.requestTimeoutMs) };
    try { return await this.sendHc(attempt); }
    finally { request.last = attempt.last; }
  }

  async runHc(args: string[], request: HcRequest): Promise<HcResponse> {
    const startedAtMs = this.now();
    return new Promise<HcResponse>(resolve => {
      const finish = (error: HcError | null, stdout: string, stderr: string) => {
        let value: HcValue | null | undefined;
        for (const output of [stdout, stderr]) {
          try { value = JSON.parse(output); break; } catch {}
        }
        const hc = hcDiagnostics(args[0], error, stderr, request.redactValues, this.now() - startedAtMs);
        request.last = { ...request.last, hc };
        resolve({ error, stdout: typeof stdout === 'string' ? stdout : '', value, hc });
      };
      try {
        this.execFileImpl(this.hcBin, args, { encoding: 'utf8', shell: false, signal: request.signal,
          timeout: Math.max(1, request.deadlineMs - this.now()), maxBuffer: 256 * 1024 }, finish);
      } catch (error) { finish(error as HcError, '', ''); }
    });
  }

  async inspectStatus({ signal }: { signal?: AbortSignal } = {}): Promise<OrchestratorStatus> {
    const controller = new AbortController();
    const combined = AbortSignal.any([controller.signal, AbortSignal.timeout(2000), ...(signal ? [signal] : [])]);
    const response = await this.runHc(['get', this.terminal, '--json'], {
      signal: combined, deadlineMs: this.now() + 2000, redactValues: this.redactValues,
    });
    return response.error ? { state: 'unavailable' } : summarizeOrchestratorStatus(response.value);
  }

  async sendHc(request: ActiveTransportRequest): Promise<TransportResult> {
    const { text, signal } = request;
    const get = await this.runHc(['get', this.terminal, '--json'], request);
    if (signal.aborted || this.now() >= request.deadlineMs) return this.stopped(request);
    const terminal = get.value;
    if (get.error || terminal?.error || terminal?.state !== 'live' || terminal.status?.app !== 'claude-code') {
      return { status: 'error', reason: 'orchestrator_unavailable', hc: get.hc };
    }
    try { this.observeTarget?.(terminal); } catch {}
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
    if (!hookIdle && !['idle', 'done'].includes(terminal.status.state!)) return { status: 'error', reason: 'orchestrator_not_deliverable', hc: get.hc };
    if (hookIdle) {
      const first = await this.runHc(['read', this.terminal], request);
      if (signal.aborted || this.now() >= request.deadlineMs) return this.stopped(request);
      if (first.error) { this.progress(request, 'busy', first.hc, 'screen_read_failed'); return { status: 'busy' }; }
      const snap1 = parseScreen(first.stdout);
      if (snap1.dialog) { this.progress(request, 'busy', first.hc, 'screen_dialog'); return { status: 'busy' }; }
      if (snap1.draft) { this.progress(request, 'busy', first.hc, 'screen_draft'); return { status: 'busy' }; }
      await this.sleep(request.screenStabilityMs, request);
      if (signal.aborted || this.now() >= request.deadlineMs) return this.stopped(request);
      if (!this.isHookIdle?.(terminal, request)) { this.progress(request, 'busy', get.hc, 'working'); return { status: 'busy' }; }
      const second = await this.runHc(['read', this.terminal], request);
      if (signal.aborted || this.now() >= request.deadlineMs) return this.stopped(request);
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
    Object.assign(request, this.phaseBudget(request, request.sendTimeoutMs));
    this.progress(request, 'sending', { command: 'send', exitCode: null, stderr: '' }, effectiveState);
    if (request.signal.aborted) return this.stopped(request);
    const guard = effectiveState === 'idle' ? ['--if', 'idle']
      : hookIdle ? ['--if', 'working'] : [];
    const sent = await this.runHc(['send', this.terminal, ...guard, '--json', text], request);
    if (sent.value?.error?.kind === 'status_mismatch' || sent.hc.exitCode === 10) {
      this.progress(request, 'busy', sent.hc, 'status_mismatch');
      if (request.signal.aborted || this.now() >= request.deadlineMs) return this.stopped(request);
      return { status: 'busy' };
    }
    this.progress(request, 'sending', sent.hc, effectiveState);
    if (request.signal.aborted || this.now() >= request.deadlineMs) return this.stopped(request);
    if (sent.error?.killed || sent.error?.code === 'ETIMEDOUT') {
      return { status: 'unconfirmed', reason: 'send_timeout', hc: sent.hc, terminalState: effectiveState };
    }
    if (sent.error || sent.value?.error || !Number.isInteger(sent.value?.turn)) {
      return { status: 'error', reason: 'hc_delivery_unconfirmed', hc: sent.hc };
    }
    this.progress(request, 'sent', sent.hc, effectiveState);
    return { status: 'sent', transport: 'hc-send' };
  }
}
