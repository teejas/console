import type { ReceiptLog } from './report-queue.ts';
import type { TaskStore } from './task-store.ts';
import type { Alert, TerminalRow, Worker, WatcherTelemetry, WatcherState, WorkerReceipt, CanvasInput, CanvasSpoolItem, WorkerSpoolItem, CanvasStatusEvent, OrchStatus } from './types.ts';
import { statSync, readdirSync, existsSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { writePrivateJson, writePrivateText } from '../../voice/src/private-state.ts';
import { readPrivateJson } from './task-store.ts';
import { MANAGED_ROLES, SCREEN_POLL_MS, STARTUP_WINDOW_MAX_MS, stateOf, harnessOf, quietStates,
  screenHash, startupDialog } from './screen.ts';
import { validReportMessage } from './report-schema.ts';
import { drainReceipts } from './report-queue.ts';
import { WatcherLifecycle } from './lifecycle.ts';
import { sanitizeHookRecord } from './hook-record.ts';
import { safeKey, workerAlert } from './alert-router.ts';
import { MAX_CANVAS_PENDING, MAX_CANVAS_SEEN, SpoolError, canvasMessageDigest, normalizeSpoolState,
  pruneCanvasState, spoolKind, validateCanvasSpoolItem, validCallbackPort, pinnedCallbackUrl } from './canvas-spool.ts';
import { CANVAS_ACTION_ID_RE } from '../../voice/src/canvas-actions.mjs';

export const noopTelemetry: WatcherTelemetry = { log() {}, count() {}, span() {} };
const reportStat = (file: string) => { try { const s = statSync(file); return s.isFile() && s.size > 0 ? s.mtimeMs : 0; } catch { return 0; } };
export function worktreeStamp(root: string | undefined) {
  if (!root) return 0;
  let latest = 0, remaining = 2000;
  const walk = (dir: string, depth: number) => {
    if (depth > 6 || remaining <= 0) return;
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (--remaining < 0) break;
        if (entry.isSymbolicLink() || ['.git', 'node_modules', '.venv', 'coverage'].includes(entry.name)) continue;
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(file, depth + 1);
        else latest = Math.max(latest, statSync(file).mtimeMs);
      }
    } catch {}
  };
  walk(root, 0); return latest;
}

export function localCommandTokens(command: unknown) {
  if (typeof command !== 'string' || command.length > 64 * 1024 || /[;&|`$<>()\n]/.test(command)) return [];
  const parts = command.match(/"[^"\n]*"|'[^'\n]*'|[^\s"']+/g) ?? [];
  return parts.map(part => /^["']/.test(part) ? part.slice(1, -1) : part);
}

export interface WatcherOptions {
  store: TaskStore;
  router: { reconcile: (alerts: Alert[]) => Promise<unknown> };
  now?: () => number;
  readScreen?: (terminal: string) => Promise<string>;
  telemetry?: WatcherTelemetry;
  receiptLog?: ReceiptLog;
  persistState?: typeof writePrivateJson;
  notifyCanvasStatus?: (item: CanvasSpoolItem, status: string) => Promise<unknown>;
  canvasCallbackPort?: unknown;
  canvasStateLog?: (event: string) => unknown;
  startupWithoutTask?: string[];
  retryMode?: string;
  sendIdle?: ((message: string) => Promise<unknown>) | null;
  readOrch?: (() => Promise<OrchStatus>) | null;
  modeAValidated?: boolean;
  modeAStillValid?: () => boolean;
}
export class HcWatcher {
  declare store: TaskStore;
  declare router: WatcherOptions['router'];
  declare now: () => number;
  declare readScreen: NonNullable<WatcherOptions['readScreen']>;
  declare telemetry: WatcherTelemetry;
  declare receiptLog: ReceiptLog | undefined;
  declare persistState: typeof writePrivateJson;
  declare notifyCanvasStatus: NonNullable<WatcherOptions['notifyCanvasStatus']>;
  declare canvasCallbackPort: unknown;
  declare canvasStateLog: NonNullable<WatcherOptions['canvasStateLog']>;
  declare startupWithoutTask: string[];
  declare retryMode: string;
  declare sendIdle: WatcherOptions['sendIdle'];
  declare readOrch: WatcherOptions['readOrch'];
  declare modeAStillValid: () => boolean;
  declare file: string;
  declare saved: WatcherState;
  declare rows: Map<string, TerminalRow>;
  declare workers: Map<string, Worker>;
  declare connected: boolean;
  declare lastHcHeartbeatMs: number | null;
  declare lastPruneMs: number;
  declare lastHeartbeatWriteMs: number;
  declare lastAccountingMs: number;
  declare idleSince: number | null;
  declare lastSaved: string | undefined;
  declare lifecycle: WatcherLifecycle;
  constructor({ store, router, now = Date.now, readScreen = async () => '', telemetry = noopTelemetry, receiptLog = undefined,
    persistState = writePrivateJson, notifyCanvasStatus = async () => {}, canvasCallbackPort = undefined,
    canvasStateLog = (event: string) => process.stderr.write(`${JSON.stringify({ event })}\n`),
    startupWithoutTask = [], retryMode = 'B', sendIdle = null, readOrch = null, modeAValidated = false, modeAStillValid = () => modeAValidated }: WatcherOptions) {
    if (retryMode === 'A' && (!modeAValidated || !sendIdle || !readOrch)) throw new Error('mode_a_requires_probe');
    this.store = store; this.router = router; this.now = now; this.readScreen = readScreen; this.telemetry = telemetry; this.receiptLog = receiptLog; this.persistState = persistState; this.notifyCanvasStatus = notifyCanvasStatus; this.canvasCallbackPort = canvasCallbackPort; this.canvasStateLog = canvasStateLog; this.startupWithoutTask = startupWithoutTask; this.retryMode = retryMode; this.sendIdle = sendIdle; this.readOrch = readOrch; this.modeAStillValid = modeAStillValid;
    this.file = path.join(store.dir, 'watcher-state.json');
    this.saved = normalizeSpoolState(readPrivateJson(this.file, { spool: [], activeOrchBlockedIncident: null, blockedPendingSince: null, episodes: {} }), { now: now(), log: event => { this.safeLog(event); this.canvasStateLog(event); } });
    this.saved.episodes ??= {};
    this.rows = new Map(); this.workers = new Map(); this.connected = false; this.lastHcHeartbeatMs = null;
    this.lastPruneMs = -Infinity; this.lastHeartbeatWriteMs = -Infinity; this.lastAccountingMs = now(); this.idleSince = null;
    this.syncFlag();
    this.lifecycle = new WatcherLifecycle({ store, telemetry, now });
  }
  commitSaved(next: WatcherState) {
    const serialized = JSON.stringify(next);
    if (serialized !== this.lastSaved) {
      try { this.persistState(this.file, next); } catch { throw new SpoolError(503, 'unavailable'); }
      this.lastSaved = serialized;
    }
    this.saved = next;
    try { this.syncFlag(); } catch { this.safeLog('spool.flag_failed'); }
  }
  save() { this.commitSaved(this.saved); }
  safeLog(event: string, attrs: Record<string, unknown> = {}) { try { this.telemetry.log(event, attrs); } catch {} }
  telemetryStep(work: () => unknown) {
    try { return work(); } catch {
      this.lifecycle.effects.length = 0; this.safeLog('watcher.telemetry_failed', { error_class: 'telemetry_state_failed' });
    }
  }
  canvasCallbacks(events: CanvasStatusEvent[]) {
    for (const { item, status } of events) {
      void Promise.resolve().then(() => this.notifyCanvasStatus(item, status))
        .catch(() => { this.safeLog('canvas.callback_failed'); });
    }
  }
  expireCanvas() {
    if ((this.saved.canvasReplayStateInvalid || !this.saved.canvasSeenIds.some(entry => entry.expiresAtMs <= this.now()))
        && !this.saved.spool.some(item => spoolKind(item) === 'canvas_action' && item.expiresAtMs! <= this.now())
        && !(Array.isArray(this.saved.canvasExpiredIds) && this.saved.canvasExpiredIds.some(entry => entry.retainUntilMs <= this.now()))) return;
    const next = structuredClone(this.saved), events = pruneCanvasState(next, this.now());
    this.commitSaved(next); this.canvasCallbacks(events);
  }
  syncFlag() {
    const flag = path.join(this.store.dir, 'spool.flag');
    const pending = this.saved.spool.length || this.store.list().some(task => !task.closed && task.pendingSinceMs! != null);
    if (pending && !existsSync(flag)) writePrivateText(flag, 'pending\n');
    else if (!pending && existsSync(flag)) unlinkSync(flag);
  }
  observeLiveness() { this.connected = true; this.lastHcHeartbeatMs = this.now(); }
  disconnect() { this.connected = false; }
  snapshot(rows: TerminalRow[]) {
    const next = new Map(rows.map(row => [row.address, row]));
    for (const task of this.store.list()) {
      if (!task.closed && ((!next.has(task.terminal) && !task.terminal.includes('/')) || (next.has(task.terminal) && next.get(task.terminal)!.state !== 'live'))) {
        this.ack(task.id, 'terminal_closed', true);
      }
      if (task.parentTaskId && !task.parentAcked) {
        this.ack(task.parentTaskId, 'explicit_or_followup');
        this.store.update(task.id, current => { current.parentAcked = true; });
      }
    }
    this.rows = next;
    for (const [address, worker] of this.workers) {
      if (!next.has(address) || !MANAGED_ROLES.includes(next.get(address)!.labels?.role!)) this.workers.delete(address);
      else worker.row = next.get(address)!;
    }
    for (const row of rows) {
      if (row.state !== 'live' || !MANAGED_ROLES.includes(row.labels?.role!)) continue;
      let worker = this.workers.get(row.address);
      if (!worker) {
        worker = { row, firstSeenAtMs: this.now(), seenKnownState: false, lastChangeMs: this.now(),
          lastPollMs: -Infinity, hash: null, turn: row.turn, block: this.saved.episodes[row.address] ?? null };
        this.workers.set(row.address, worker);
      }
      if (row.status?.state && stateOf(row) !== 'unknown') worker.seenKnownState = true;
      if (row.status?.state === 'working') {
        const task = this.taskFor(row);
        if (task && (worker.previousState !== 'working' || task.lastWorkObservedAtMs == null)) {
          this.store.update(task.id, current => {
            current.lastWorkStartMs = this.now();
            current.lastWorkObservedAtMs = current.lastWorkStartMs;
          });
        }
      }
      if (row.turn !== worker.turn) { worker.lastChangeMs = this.now(); worker.turn = row.turn; }
      worker.previousState = row.status?.state; worker.row = row;
    }
    const orch = this.orch();
    this.idleSince = orch?.status?.state === 'idle' ? this.idleSince ?? this.now() : null;
    this.telemetryStep(() => { this.lifecycle.observeActors(this); this.lifecycle.syncTasks(this); });
  }
  orch() { return [...this.rows.values()].find(row => row.name === 'orch' || row.labels?.role === 'orchestrator'); }
  taskFor(row: TerminalRow) {
    const tasks = this.store.list();
    const labeled = tasks.find(task => task.id === row.labels?.task_id && !task.closed);
    return labeled ?? tasks.find(task => task.terminal === row.address && !task.closed);
  }
  ack(id: string, source: string, closed = false) {
    const beforeAck = this.store.get(id), spool = this.saved.spool.find(item => spoolKind(item) === 'worker_report' && item.taskId === id);
    const failureCount = spool ? (spool.attempts ?? 0) + 1 : 0;
    const task = this.store.update(id, current => {
      current.ackedAtMs = this.now(); current.ackedReportMtimeMs = Math.max(current.reportMtimeMs ?? 0, reportStat(current.reportPath));
      current.pendingSinceMs = null; current.ackSource = source; current.closed ||= closed;
    });
    this.saved.spool = this.saved.spool.filter(item => spoolKind(item) !== 'worker_report' || item.taskId !== id); this.save();
    this.telemetryStep(() => { this.lifecycle.syncTask(this, id, { beforeAck, failureCount }); this.lifecycle.spool(this, true); });
    return task;
  }
  enqueue(value: unknown) {
    const body = value as WorkerReceipt | null;
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('invalid_spool_item');
    if (body.kind === 'canvas_action') return this.enqueueCanvas(body);
    if (!body || ![undefined, 'worker_report'].includes(body.kind)) throw new Error('invalid_spool_item');
    const { taskId, source, target = 'orch', message } = body;
    const task = this.store.get(taskId!);
    if (!task || task.closed || source !== task.terminal || target !== 'orch'
        || !validReportMessage(message)) throw new Error('invalid_spool_item');
    if (!this.saved.spool.some(item => spoolKind(item) === 'worker_report' && item.taskId === taskId)) {
      this.saved.spool.push({ kind: 'worker_report', taskId: taskId!, source, target, message, createdAtMs: this.now(), attempts: 0, nextAttemptMs: this.now() });
      this.safeLog('hc.send_refused', { 'task.id': taskId }); this.save();
      this.telemetryStep(() => { this.lifecycle.syncTask(this, taskId!, { failureCount: 1 }); this.lifecycle.spool(this, true); });
    }
  }
  enqueueCanvas(body: unknown) {
    if (this.saved.canvasReplayStateInvalid) throw new SpoolError(503, 'unavailable');
    const input = validateCanvasSpoolItem(body), now = this.now();
    if (input.statusCallbackUrl !== undefined) {
      if (!validCallbackPort(this.canvasCallbackPort)) throw new SpoolError(503, 'unavailable');
      if (!pinnedCallbackUrl(input.statusCallbackUrl, this.canvasCallbackPort)) throw new SpoolError(400, 'invalid_spool_item');
    }
    const next = structuredClone(this.saved), events = pruneCanvasState(next, now);
    if (next.canvasSeenIds.some(entry => entry.actionId === input.actionId)) throw new SpoolError(409, 'duplicate');
    if (next.canvasSeenIds.length >= MAX_CANVAS_SEEN) {
      const earliest = Math.min(...next.canvasSeenIds.map(entry => entry.expiresAtMs));
      throw new SpoolError(429, 'dedupe_capacity', Math.max(1, Math.ceil((earliest - now) / 1000)));
    }
    const canvas = next.spool.filter((item): item is CanvasSpoolItem => spoolKind(item) === 'canvas_action');
    const previous = canvas.find(item => item.dedupeKey === input.dedupeKey);
    if (previous?.leaseUntilMs! > now) throw new SpoolError(409, 'item_leased');
    if (!previous && canvas.length >= MAX_CANVAS_PENDING) {
      const earliest = Math.min(...canvas.map(item => item.expiresAtMs));
      throw new SpoolError(429, 'spool_full', Math.max(1, Math.ceil((earliest - now) / 1000)));
    }
    if (previous) {
      next.spool = next.spool.filter(item => item !== previous);
      const prevSeen = next.canvasSeenIds.find(entry => entry.actionId === previous.actionId);
      if (prevSeen) {
        prevSeen.canvasId ??= previous.canvasId;
        prevSeen.digest ??= canvasMessageDigest(previous.canvasId, previous.message);
        prevSeen.status = 'superseded';
        prevSeen.updatedAtMs = now;
      }
      events.push({ item: previous, status: 'superseded' });
    }
    const item = { ...input, createdAtMs: now, expiresAtMs: now + input.ttlMs };
    const digest = canvasMessageDigest(item.canvasId!, item.message);
    next.spool.push(item);
    if (Array.isArray(next.canvasExpiredIds)) {
      next.canvasExpiredIds = next.canvasExpiredIds.filter(entry => entry.actionId !== item.actionId);
      if (next.canvasExpiredIds.length === 0) delete next.canvasExpiredIds;
    }
    next.canvasSeenIds.push({
      actionId: item.actionId,
      canvasId: item.canvasId,
      status: 'queued',
      digest,
      expiresAtMs: item.expiresAtMs,
      updatedAtMs: now,
    });
    this.commitSaved(next); this.canvasCallbacks(events);
    return { ok: true, actionId: item.actionId, status: 'queued', ...(previous ? { supersededId: previous.actionId } : {}) };
  }
  lookupCanvasAction(actionId: unknown) {
    if (this.saved.canvasReplayStateInvalid) throw new SpoolError(503, 'unavailable');
    if (typeof actionId !== 'string' || !CANVAS_ACTION_ID_RE.test(actionId)) throw new SpoolError(400, 'invalid_request');
    const now = this.now();
    this.expireCanvas();
    const pending = this.saved.spool.find(item => spoolKind(item) === 'canvas_action' && item.actionId === actionId);
    const seen = this.saved.canvasSeenIds.find(entry => entry.actionId === actionId);
    if (pending) {
      const leased = Boolean(pending.leaseUntilMs && pending.leaseUntilMs > now);
      return {
        ok: true,
        found: true,
        actionId: pending.actionId,
        canvasId: pending.canvasId!,
        status: 'queued',
        digest: seen?.digest ?? canvasMessageDigest(pending.canvasId!, pending.message),
        leased,
        ...(leased ? { leaseUntilMs: pending.leaseUntilMs } : {}),
        createdAtMs: pending.createdAtMs,
        expiresAtMs: pending.expiresAtMs,
        updatedAtMs: seen?.updatedAtMs ?? pending.createdAtMs,
      };
    }
    if (seen) {
      return {
        ok: true,
        found: true,
        actionId: seen.actionId,
        ...(seen.canvasId ? { canvasId: seen.canvasId } : {}),
        status: seen.status ?? 'unknown',
        ...(seen.digest ? { digest: seen.digest } : {}),
        leased: false,
        expiresAtMs: seen.expiresAtMs,
        ...(seen.updatedAtMs !== undefined ? { updatedAtMs: seen.updatedAtMs } : {}),
      };
    }
    const expired = Array.isArray(this.saved.canvasExpiredIds)
      ? this.saved.canvasExpiredIds.find(entry => entry.actionId === actionId && entry.retainUntilMs > now)
      : null;
    if (expired) {
      return {
        ok: true,
        found: true,
        actionId: expired.actionId,
        canvasId: expired.canvasId,
        status: 'expired',
        digest: expired.digest,
        leased: false,
        updatedAtMs: expired.expiredAtMs,
      };
    }
    return { ok: true, found: false, actionId };
  }
  claim() {
    const next = structuredClone(this.saved), events = pruneCanvasState(next, this.now());
    const items = next.spool.filter(item => (this.retryMode === 'B' || spoolKind(item) === 'canvas_action')
      && (!item.leaseUntilMs || item.leaseUntilMs <= this.now())).slice(0, 10);
    for (const item of items) item.leaseUntilMs = this.now() + 30_000;
    this.commitSaved(next); this.canvasCallbacks(events);
    return items.map(item => spoolKind(item) === 'canvas_action'
      ? { kind: 'canvas_action', actionId: item.actionId, canvasId: item.canvasId, source: item.source, message: item.message }
      : { kind: 'worker_report', taskId: item.taskId, source: item.source, message: item.message });
  }
  hook(value: unknown) {
    const input = value as { kind?: string; taskIds?: string[]; itemIds?: string[]; path?: string; command?: unknown; terminal?: string };
    if (input.kind === 'telemetry_hook') {
      const record = sanitizeHookRecord(input);
      if (!record) throw new Error('invalid_telemetry_hook');
      this.telemetryStep(() => this.lifecycle.hook(record)); return;
    }
    if (input.kind === 'confirm_claim') {
      if ((input.taskIds !== undefined && !Array.isArray(input.taskIds))
          || (input.itemIds !== undefined && !Array.isArray(input.itemIds))) throw new SpoolError(400, 'invalid_request');
      for (const id of input.taskIds ?? []) {
        if (this.saved.spool.some(item => spoolKind(item) === 'worker_report' && item.taskId === id
            && item.leaseUntilMs! > this.now())) this.ack(id, 'hook_read');
      }
      const now = this.now();
      const next = structuredClone(this.saved), events = pruneCanvasState(next, now);
      const ids = new Set(input.itemIds ?? []);
      next.spool = next.spool.filter(item => {
        if (spoolKind(item) !== 'canvas_action' || !ids.has(item.actionId!) || !(item.leaseUntilMs! > now)) return true;
        if (!next.canvasReplayStateInvalid && Array.isArray(next.canvasSeenIds)) {
          const seenEntry = next.canvasSeenIds.find(entry => entry.actionId === item.actionId);
          if (seenEntry) {
            seenEntry.canvasId ??= item.canvasId;
            seenEntry.digest ??= canvasMessageDigest(item.canvasId!, item.message);
            seenEntry.status = 'delivered';
            seenEntry.updatedAtMs = now;
          }
        }
        events.push({ item: item as CanvasSpoolItem, status: 'delivered' }); return false;
      });
      this.commitSaved(next); this.canvasCallbacks(events);
    } else if (input.kind === 'read_report' && typeof input.path === 'string') {
      for (const task of this.store.list()) if (!task.closed && input.path === task.reportPath) this.ack(task.id, 'hook_read');
    } else if (input.kind === 'bash_access') {
      const tokens = localCommandTokens(input.command);
      if (tokens.length && ['cat', 'head', 'tail', 'sed', 'rg'].includes(path.basename(tokens[0]))) {
        for (const task of this.store.list()) if (!task.closed && tokens.slice(1).includes(task.reportPath)) this.ack(task.id, 'hook_read');
      } else if (tokens.length >= 4 && path.basename(tokens[0]) === 'hc' && tokens[1] === 'send') {
        const terminal = tokens[2];
        for (const task of this.store.list()) if (!task.closed && task.terminal === terminal) this.ack(task.id, 'explicit_or_followup');
      }
    } else if (input.kind === 'followup' && typeof input.terminal === 'string') {
      for (const task of this.store.list()) if (!task.closed && input.terminal === task.terminal) this.ack(task.id, 'explicit_or_followup');
    }
  }
  scanReports() {
    const orch = this.orch();
    for (const original of this.store.list()) {
      if (original.closed) continue;
      const row = this.rows.get(original.terminal);
      if (!row) continue;
      const declared = row.labels?.report;
      const reportPath = typeof declared === 'string' && path.isAbsolute(declared) ? declared : original.reportPath;
      const mtime = reportStat(reportPath);
      this.store.update(original.id, task => {
        task.reportPath = reportPath;
        const fresh = mtime >= task.dispatchStartedAtMs && mtime > 0;
        const rearm = task.ackedAtMs! == null || (mtime > task.ackedReportMtimeMs! && task.lastWorkStartMs > task.ackedAtMs!);
        if (fresh && rearm && task.pendingSinceMs! == null) {
          task.pendingSinceMs! = this.now(); task.orchWasBlockedAtReport = orch?.status?.state === 'blocked';
          task.orchTurnAtReport! = orch?.turn ?? 0;
        }
        task.reportMtimeMs! = Math.max(task.reportMtimeMs! ?? 0, mtime);
      });
      const task = this.store.get(original.id)!;
      if (task.pendingSinceMs! != null && !task.orchWasBlockedAtReport && orch?.state === 'live'
          && ['idle', 'done', 'working'].includes(orch.status?.state!) && orch.turn! > task.orchTurnAtReport!) this.ack(task.id, 'orch_turn_advanced');
    }
  }
  startup(worker: Worker, harness: string) {
    return ['codex', 'claude'].includes(harness) && stateOf(worker.row) === 'unknown'
      && !worker.seenKnownState && this.now() - worker.firstSeenAtMs <= STARTUP_WINDOW_MAX_MS;
  }
  async pollWorker(worker: Worker) {
    const row = worker.row, task = this.taskFor(row), harness = harnessOf(row, task);
    const startup = this.startup(worker, harness), active = task && task.pendingSinceMs! == null
      && (task.ackedAtMs! == null ? !(task.reportMtimeMs! >= task.dispatchStartedAtMs)
        : task.lastWorkStartMs > task.ackedAtMs! && task.reportMtimeMs! <= task.ackedReportMtimeMs!);
    if (!startup && !active && !worker.block) { worker.hash = null; worker.stamp = null; worker.lastChangeMs = this.now(); }
    if ((startup || active || (worker.block && !['unknown', 'blocked'].includes(stateOf(row)))) && this.now() - worker.lastPollMs >= SCREEN_POLL_MS) {
      worker.lastPollMs = this.now();
      try {
        const text = await this.readScreen(row.address);
        const hash = screenHash(text);
        const stamp = `${task?.reportMtimeMs ?? 0}:${worktreeStamp(task?.worktree)}`;
        if (hash !== worker.hash || stamp !== worker.stamp) worker.lastChangeMs = this.now();
        worker.hash = hash; worker.stamp = stamp;
        const matched = startup ? startupDialog(text, harness) : null;
        if (startup) {
          const kind = matched;
          const launch = task?.dispatchStartedAtMs ?? worker.firstSeenAtMs;
          const genericArmed = Boolean(active) || this.startupWithoutTask.includes(harness);
          if (kind || (genericArmed && this.now() - launch > 120_000 && this.now() - worker.lastChangeMs > 120_000)) {
            worker.block ??= { since: this.now(), kind: kind ?? 'unknown', immediate: true, hash };
          }
        }
        if (worker.block?.immediate && ['trust_prompt', 'confirm_prompt'].includes(worker.block.kind)
            && row.status?.state !== 'blocked' && !matched && hash !== worker.block.hash) worker.block = null;
        if (worker.block && !['unknown', 'blocked'].includes(stateOf(row)) && hash !== worker.block.hash) worker.block = null;
      } catch {}
    }
    if (row.status?.state === 'blocked') worker.block ??= { since: this.now(), kind: ['permission', 'question', 'auth'].includes(row.status.kind!)
      ? row.status.kind! : 'permission', immediate: false, hash: worker.hash };
    const alerts: Alert[] = [];
    if (worker.block && (worker.block.immediate || this.now() - worker.block.since >= 180_000)) {
      alerts.push(workerAlert('worker_blocked', row, `worker_blocked:${safeKey(row.address)}:${worker.block.since}`, worker.block.kind));
    }
    const timeout = Number(row.labels?.stall_timeout_s);
    const stallMs = Number.isFinite(timeout) && timeout > 0 ? timeout * 1000 : harness === 'shell' ? 600_000 : 900_000;
    if (active && !worker.block && !quietStates.has(row!.status?.state!) && worker.hash && this.now() - worker.lastChangeMs >= stallMs) {
      alerts.push(workerAlert('stalled_run_no_output', row, `stalled:${safeKey(row.address)}:${worker.lastChangeMs}`));
    }
    return alerts;
  }
  async retry() {
    if (this.retryMode === 'A' && !this.modeAStillValid()) { this.retryMode = 'B'; return; }
    if (this.retryMode !== 'A' || this.idleSince == null || this.now() - this.idleSince < 5000) return;
    for (const item of this.saved.spool.filter((item): item is WorkerSpoolItem => spoolKind(item) === 'worker_report')) {
      if (item.nextAttemptMs > this.now()) continue;
      const status = await this.readOrch!();
      if (this.retryMode !== 'A' || status.state !== 'idle' || status.dialog || status.draft) return;
      if (!this.saved.spool.some(current => spoolKind(current) === 'worker_report' && current.taskId === item.taskId)) continue;
      try { await this.sendIdle!(item.message); this.ack(item.taskId, 'hc_send_delivered'); }
      catch {
        const current = this.saved.spool.find(entry => spoolKind(entry) === 'worker_report' && entry.taskId === item.taskId);
        if (!current) continue;
        current.nextAttemptMs = this.now() + [10_000, 30_000, 60_000][Math.min(current.attempts!++, 2)]; this.save();
      }
    }
  }
  async tick() {
    drainReceipts(this, { log: this.receiptLog });
    this.expireCanvas();
    this.saved.spool = this.saved.spool.filter(item => {
      if (spoolKind(item) === 'canvas_action') return true;
      const task = this.store.get(item.taskId!);
      return task && !task.closed && !(task.ackedAtMs! >= item.createdAtMs && task.pendingSinceMs! == null);
    });
    this.scanReports();
    const desired: Alert[] = [];
    const workers = [...this.workers.values()];
    for (let i = 0; i < workers.length; i += 2) desired.push(...(await Promise.all(workers.slice(i, i + 2).map(worker => this.pollWorker(worker)))).flat());
    const orch = this.orch();
    const tasks = this.store.list().filter(task => !task.closed && task.pendingSinceMs! != null);
    const ids = [...new Set([...tasks.map(task => task.id), ...this.saved.spool.filter((item): item is WorkerSpoolItem => spoolKind(item) === 'worker_report').map(item => item.taskId)])];
    if (ids.length && orch?.status?.state === 'blocked') this.saved.blockedPendingSince ??= this.now();
    else this.saved.blockedPendingSince = null;
    if (!this.saved.activeOrchBlockedIncident && this.saved.blockedPendingSince != null
        && this.now() - this.saved.blockedPendingSince >= 120_000) {
      this.saved.activeOrchBlockedIncident = { key: `orch_blocked_pending:${ids[0]}` }; this.save();
    }
    if (!ids.length) this.saved.activeOrchBlockedIncident = null;
    if (this.saved.activeOrchBlockedIncident) {
      desired.push({ ...this.saved.activeOrchBlockedIncident, kind: 'orch_blocked_with_pending_work',
        title: `alert: orch blocked with ${ids.length} pending reports`, voice: null });
    } else if (orch?.status?.state !== 'blocked') {
      for (const task of tasks) {
        const row = this.rows.get(task.terminal);
        if (MANAGED_ROLES.includes(row?.labels?.role!) && quietStates.has(row!.status?.state!)
            && this.now() - task.pendingSinceMs! >= 300_000) desired.push(workerAlert('unacked_report', row!, `unacked_report:${task.id}`));
      }
      for (const item of this.saved.spool) if (spoolKind(item) === 'worker_report' && this.now() - item.createdAtMs >= 300_000) {
        const row = this.rows.get(item.source);
        if (row && !desired.some(alert => alert.key === `unacked_report:${item.taskId}`)) desired.push(workerAlert('hc_send_refused', row, `send_refused:${item.taskId}`));
      }
    }
    this.saved.episodes = Object.fromEntries([...this.workers].filter(([, worker]) => worker.block).map(([address, worker]) => [address, worker.block]));
    this.save();
    await this.router.reconcile(desired);
    await this.retry();
    this.telemetryStep(() => { this.lifecycle.observeActors(this, { periodic: true }); this.lifecycle.syncTasks(this); this.lifecycle.spool(this); });
    if (this.connected && this.lastHcHeartbeatMs != null && this.now() - this.lastHcHeartbeatMs <= 30_000
        && this.now() - this.lastHeartbeatWriteMs >= 60_000) {
      writePrivateJson(path.join(this.store.dir, 'watcher-heartbeat.json'), { updated_at_ms: this.now(), pid: process.pid,
        hc_connected: true, last_hc_heartbeat_ms: this.lastHcHeartbeatMs });
      this.lastHeartbeatWriteMs = this.now();
      this.safeLog('watcher.heartbeat');
    }
    if (this.now() - this.lastPruneMs >= 3_600_000) {
      this.store.prune(); this.lastPruneMs = this.now();
    }
    return desired;
  }
}
