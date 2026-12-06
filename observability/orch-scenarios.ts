import type { AddressInfo } from 'node:net';
import type { HookInput, TerminalRow } from '../orch-telemetry/src/types.ts';
import { mkdtempSync, writeFileSync, utimesSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { TaskStore } from '../orch-telemetry/src/task-store.ts';
import { HcWatcher } from '../orch-telemetry/src/hc-watcher.ts';
import { AlertRouter } from '../orch-telemetry/src/alert-router.ts';
import { createWatcherTelemetry, taskParent } from '../orch-telemetry/src/telemetry.ts';
import { createWatcherServer } from '../orch-telemetry/src/http-server.ts';
import { emitHook } from '../orch-telemetry/src/hook-emit.ts';
import { ensureHookToken } from '../voice/src/config.mjs';
import { createTelemetry as createVoiceTelemetry } from '../voice/src/telemetry.ts';
import { WatcherLiveness } from '../voice/src/orch-watch.mjs';

export async function orchLifecycleScenario(env: NodeJS.ProcessEnv) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'orch-otlp-scenario-'));
  const epoch = 1_700_000_000_000; let clock = epoch;
  const now = () => clock, store = new TaskStore(dir, { now }), telemetry = createWatcherTelemetry({ env });
  const task = store.create({ terminal: 't1', role: 'implementation', harness: 'codex', branch: 'PRIVATE_BRANCH', reportPath: path.join(dir, 'report.md') });
  const todoit = { open: async () => ({ id: 'fixture-row', owned: true }), find: async () => null, update: async () => {}, complete: async () => {} };
  const router = new AlertRouter({ dir, telemetry, todoit });
  let screen = 'PRIVATE_SCREEN_INITIAL';
  const watcher = new HcWatcher({ store, router, now, telemetry, readScreen: async () => screen });
  const worker = { address: 't1', name: 'worker', state: 'live', turn: 0, labels: { role: 'implementation' }, status: { app: 'codex', state: 'working' } as NonNullable<TerminalRow['status']>, foreground: { argv: ['codex'] } };
  const orch = { address: 't9', name: 'orch', state: 'live', turn: 0, labels: { role: 'orchestrator' }, status: { app: 'claude-code', state: 'idle' }, foreground: { argv: ['claude'] } };
  const planner = { address: 't2', state: 'live', turn: 0, labels: { role: 'planning' }, status: null, foreground: { argv: ['opencode'] } };
  const snapshot = () => { watcher.snapshot(structuredClone([worker, orch, planner])); watcher.observeLiveness(); };
  const step = async (ms: number) => { clock = epoch + ms; snapshot(); await watcher.tick(); };
  const token = ensureHookToken(dir), server = createWatcherServer({ watcher, token });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const hookEnv = { ...env, ORCH_WATCH_STATE_DIR: dir, ORCH_WATCH_PORT: String((server.address() as AddressInfo).port),
    HC_TERMINAL_ID: 't9', ORCH_PROCESS_INSTANCE_ID: 'process-probe', TRACEPARENT: taskParent(task) };
  const hook = async (event: string, ms: number, extra: HookInput = {}) => {
    clock = epoch + ms;
    const ok = await emitHook({ session_id: 'session-probe', hook_event_name: event, ...extra }, { env: hookEnv });
    if (!ok) throw new Error('fixture_hook_delivery_failed');
  };
  const cleanup = async () => {
    server.closeAllConnections(); server.close();
    watcher.telemetryStep(() => watcher.lifecycle.flushState()); await telemetry.close(); rmSync(dir, { recursive: true, force: true });
  };
  try {
    await step(0);
    await hook('ProcessStart', 0); await hook('SessionStart', 0);
    await hook('PermissionDenied', 1000, { tool_name: 'mcp__custom__foo', tool_use_id: 'toolu-probe', reason: 'Data exfiltration blocked PRIVATE_REASON', tool_input: { path: '/tmp/PRIVATE_TOOL_PATH' } });
    await hook('PreCompact', 2000, { trigger: 'manual' });
    await hook('PostCompact', 4000, { trigger: 'manual', compact_summary: 'PRIVATE_SUMMARY' });
    await hook('SubagentStart', 5000, { agent_id: 'agent-probe', agent_type: 'PRIVATE_AGENT_TYPE' });
    await hook('SubagentStop', 15000, { agent_id: 'agent-probe', agent_type: 'PRIVATE_AGENT_TYPE', last_assistant_message: 'PRIVATE_REPLY' });
    await hook('PostToolUseFailure', 16000, { tool_name: 'Bash', tool_input: { command: 'hc send orch "PRIVATE_SEND_BODY"' }, error: 'PRIVATE_ERROR' });
    await hook('PostToolUseFailure', 17000, { tool_name: 'Read', tool_input: { path: '/tmp/PRIVATE_PATH' }, error: 'PRIVATE_ERROR' });
    worker.status.state = 'blocked'; worker.status.kind = 'question'; worker.turn = 1; screen = 'PRIVATE_QUESTION'; await step(20_000);
    await step(80_000);
    worker.status.state = 'working'; screen = 'PRIVATE_RESUMED'; await step(100_000);
    clock = epoch + 120_000; writeFileSync(task.reportPath, 'PRIVATE_REPORT'); utimesSync(task.reportPath, new Date(clock), new Date(clock));
    worker.status.state = 'done'; worker.turn = 2; orch.status.state = 'blocked'; await step(120_000);
    watcher.enqueue({ taskId: task.id, source: 't1', message: 'PRIVATE_WORKER_MESSAGE' });
    await step(180_000); await step(240_000);
    clock = epoch + 260_000; const claims = watcher.claim();
    watcher.hook({ kind: 'confirm_claim', taskIds: claims.filter(item => item.kind === 'worker_report').map(item => item.taskId) });
    orch.status.state = 'idle'; await step(260_000);
    clock = epoch + 270_000; store.update(task.id, value => { value.closed = true; value.outcome = 'shipped'; }); await step(270_000);
    await hook('SessionEnd', 280_000); await hook('ProcessExit', 290_000, { exit_code: 0 });
    watcher.telemetryStep(() => watcher.lifecycle.flushState()); await telemetry.flush();
    return { cleanup, watcher, store, task, epoch, telemetry, setClock: (ms: number) => { clock = epoch + ms; }, worker, orch, snapshot };
  } catch (error) { await cleanup(); throw error; }
}

export async function watcherStaleScenario(env: NodeJS.ProcessEnv) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'watcher-stale-scenario-')), telemetry = createVoiceTelemetry({ env });
  const check = new WatcherLiveness({ file: path.join(dir, 'missing.json'), telemetry,
    todoit: { open: async () => ({ id: 'row', owned: true }) } });
  await check.tick(); await check.tick(); await telemetry.flush();
  return async () => { await telemetry.close(); rmSync(dir, { recursive: true, force: true }); };
}

export async function orchFaultScenario(env: NodeJS.ProcessEnv) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'orch-fault-scenario-')), telemetry = createWatcherTelemetry({ env });
  const store = new TaskStore(dir), now = Date.now();
  const options = { store, telemetry, canvasStateLog: () => {}, router: { reconcile: async () => {} } };
  const cleanup = async () => { await telemetry.close(); rmSync(dir, { recursive: true, force: true }); };
  try {
    const watcher = new HcWatcher({ ...options, canvasCallbackPort: 4791, notifyCanvasStatus: async () => { throw new Error('PRIVATE_CALLBACK_FAILURE'); } });
    watcher.telemetryStep(() => { throw new Error('PRIVATE_TELEMETRY_FAILURE'); });
    const originalFlag = watcher.syncFlag;
    watcher.syncFlag = () => { throw new Error('PRIVATE_FLAG_FAILURE'); };
    watcher.commitSaved(structuredClone(watcher.saved)); watcher.syncFlag = originalFlag;
    const action = (number: number) => {
      const actionId = `ca_00000000-0000-4000-8000-${String(number).padStart(12, '0')}`;
      return { kind: 'canvas_action', actionId, canvasId: 'fixture', source: 'console-canvas', target: 'orch',
        dedupeKey: 'canvas:fixture:send_to_orch', ttlMs: 1_800_000, statusCallbackUrl: 'http://127.0.0.1:4791/internal/canvas/action-status',
        message: `[canvas:fixture] action=send_to_orch rev=1 actionId=${actionId} payload={"selection":"one"}` };
    };
    watcher.enqueue(action(1)); watcher.enqueue(action(2)); await new Promise(resolve => setImmediate(resolve));
    const { writePrivateJson } = await import('../voice/src/private-state.ts');
    writePrivateJson(path.join(dir, 'watcher-state.json'), { spool: [], canvasSeenIds: [{ actionId: 'invalid', expiresAtMs: now + 1_800_000 }] });
    new HcWatcher(options);
    const item = { ...action(3), message: 'PRIVATE_INVALID_CANVAS', createdAtMs: now, expiresAtMs: now + 1_800_000 };
    writePrivateJson(path.join(dir, 'watcher-state.json'), { spool: [item], canvasSeenIds: [{ actionId: item.actionId, expiresAtMs: item.expiresAtMs }] });
    new HcWatcher(options);
    await telemetry.flush(); return cleanup;
  } catch (error) { await cleanup(); throw error; }
}
