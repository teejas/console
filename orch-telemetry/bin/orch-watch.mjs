#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { readFileSync, mkdirSync, rmdirSync } from 'node:fs';
import path from 'node:path';
import { ensureHookToken } from '../../voice/src/config.mjs';
import { TaskStore, stateDirectory, readPrivateJson } from '../src/task-store.mjs';
import { HcWatcher } from '../src/hc-watcher.mjs';
import { HcClient } from '../src/hc-client.mjs';
import { AlertRouter } from '../src/alert-router.mjs';
import { todoitSink, voiceSink } from '../src/sinks.mjs';
import { createWatcherServer } from '../src/http-server.mjs';

export function modeAProofValid(proof, hcBin, now = Date.now()) {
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
  const router = new AlertRouter({ dir, todoit: todoitSink({ hcBin }), osc: text => process.stdout.write(text), notify: voiceSink });
  let client;
  const watcher = new HcWatcher({ store, router, retryMode, modeAValidated, startupWithoutTask,
    modeAStillValid: () => modeAProofValid(readPrivateJson(path.join(dir, 'mode-a-probe.json')), hcBin),
    readScreen: terminal => client.readScreen(terminal), readOrch: () => client.readOrch(), sendIdle: message => client.sendIdle(message) });
  client = new HcClient({ watcher, hcBin });
  const port = Number(env.ORCH_WATCH_PORT || 4792);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('invalid_port');
  const lock = path.join(dir, 'watcher.lock'); mkdirSync(lock, { mode: 0o700 });
  const server = createWatcherServer({ watcher, token });
  try { await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve(); }); }); } catch (error) { rmdirSync(lock); throw error; }
  let busy = false;
  const tick = async () => {
    if (busy || !watcher.connected) return;
    busy = true;
    try { await watcher.tick(); } catch { process.stderr.write('watcher_tick_failed\n'); }
    finally { busy = false; }
  };
  const timer = setInterval(() => { void tick(); }, 1000);
  client.start();
  let closed = false;
  const close = () => { if (closed) return; closed = true; clearInterval(timer); client.close(); server.closeAllConnections(); server.close(); rmdirSync(lock); };
  return { watcher, close };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const app = await startWatcher();
    for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => app.close());
  } catch { process.stderr.write('watcher_start_failed\n'); process.exitCode = 1; }
}
