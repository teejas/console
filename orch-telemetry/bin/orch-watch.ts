#!/usr/bin/env node
import type { Server } from 'node:http';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { ensureHookToken } from '../../voice/src/config.mjs';
import { TaskStore, stateDirectory, readPrivateJson } from '../src/task-store.ts';
import { acquireProcessLock } from '../src/process-lock.ts';
import { createWatcherTelemetry } from '../src/telemetry.ts';
import { HcWatcher } from '../src/hc-watcher.ts';
import { HcClient } from '../src/hc-client.ts';
import { AlertRouter } from '../src/alert-router.ts';
import { todoitSink, voiceSink } from '../src/sinks.ts';
import { createWatcherServer } from '../src/http-server.ts';
import { createCanvasStatusNotifier } from '../src/canvas-callback.ts';

export function modeAProofValid(value: unknown, hcBin: string, now = Date.now()) {
  const proof = value as { version?: number; passed?: boolean; hookVerified?: boolean; waitRacePassed?: boolean; enterRacePassed?: boolean; checkedAtMs: number; hcSha256?: string } | null;
  try {
    return proof?.version === 1 && proof.passed === true && proof.hookVerified === true
      && proof.waitRacePassed === true && proof.enterRacePassed === true
      && now >= proof.checkedAtMs && now - proof.checkedAtMs < 86_400_000
      && proof.hcSha256 === createHash('sha256').update(readFileSync(hcBin)).digest('hex');
  } catch { return false; }
}

export async function startWatcher({ env = process.env } = {}) {
  const dir = stateDirectory(env), store = new TaskStore(dir), token = ensureHookToken(dir);
  const hcBin = env.ORCH_HC_BIN || 'hc';
  const retryMode = env.ORCH_WATCH_RETRY_MODE || 'B';
  if (!['A', 'B'].includes(retryMode)) throw new Error('invalid_retry_mode');
  const modeAValidated = retryMode === 'A' && modeAProofValid(readPrivateJson(path.join(dir, 'mode-a-probe.json')), hcBin);
  if (retryMode === 'A' && !modeAValidated) throw new Error('mode_a_requires_probe');
  const startupWithoutTask = (env.ORCH_STARTUP_KNOWN_IDLE || '').split(',').filter(Boolean);
  if (startupWithoutTask.some(value => !['codex', 'claude'].includes(value))) throw new Error('invalid_startup_harness');
  const port = Number(env.ORCH_WATCH_PORT || 4792);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('invalid_port');
  const release = acquireProcessLock(dir, 'watcher.lock');
  let client: HcClient | undefined, server: Server | undefined, timer: NodeJS.Timeout | undefined, telemetry: ReturnType<typeof createWatcherTelemetry> | undefined, watcher: HcWatcher | undefined, closed = false;
  const close = async () => {
    if (closed) return;
    closed = true; watcher?.telemetryStep(() => watcher!.lifecycle.flushState()); clearInterval(timer); client?.close(); server?.closeAllConnections(); server?.close(); release(); await telemetry?.close();
  };
  try {
    telemetry = createWatcherTelemetry({ env });
    const router = new AlertRouter({ telemetry, dir, todoit: todoitSink({ hcBin }), osc: text => process.stdout.write(text), notify: voiceSink });
    const canvasCallbackPort = Number(env.ORCH_CANVAS_CALLBACK_PORT);
    watcher = new HcWatcher({ store, router, telemetry, retryMode, modeAValidated, startupWithoutTask,
      canvasCallbackPort,
      notifyCanvasStatus: createCanvasStatusNotifier({ tokenFile: env.ORCH_CANVAS_CALLBACK_TOKEN_FILE, callbackPort: canvasCallbackPort }),
      modeAStillValid: () => modeAProofValid(readPrivateJson(path.join(dir, 'mode-a-probe.json')), hcBin),
      readScreen: terminal => client!.readScreen(terminal), readOrch: () => client!.readOrch(), sendIdle: message => client!.sendIdle(message) });
    client = new HcClient({ watcher, hcBin });
    server = createWatcherServer({ watcher, token });
    await new Promise<void>((resolve, reject) => { server!.once('error', reject); server!.listen(port, '127.0.0.1', () => { server!.off('error', reject); resolve(); }); });
    let busy = false;
    const tick = async () => {
      if (busy || !watcher!.connected) return;
      busy = true;
      try { await watcher!.tick(); } catch { process.stderr.write('watcher_tick_failed\n'); }
      finally { busy = false; }
    };
    timer = setInterval(() => { void tick(); }, 1000);
    client.start();
    return { watcher, close };
  } catch (error) { await close(); throw error; }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const app = await startWatcher();
    for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => app.close());
  } catch { process.stderr.write('watcher_start_failed\n'); process.exitCode = 1; }
}
