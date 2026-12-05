import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createInterface } from 'node:readline';
import { parseScreen } from '../../voice/src/orchestrator-transport.mjs';

export const exec = promisify(execFile);
export function rpcOnce(method, params = {}, { hcBin = 'hc', spawnImpl = spawn } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawnImpl(hcBin, ['connect'], { stdio: ['pipe', 'pipe', 'ignore'] });
    let buffer = '', settled = false;
    const done = (error, value) => {
      if (settled) return; settled = true; clearTimeout(timer); child.kill();
      if (error) reject(new Error('hc_unavailable')); else resolve(value);
    };
    const timer = setTimeout(() => done(true), 3000);
    child.on('error', () => done(true)); child.on('exit', () => done(true));
    child.stdin.on('error', () => done(true));
    child.stdout.on('data', chunk => {
      buffer += chunk;
      if (buffer.length > 2 * 1024 * 1024) { done(true); return; }
      const end = buffer.indexOf('\n');
      if (end < 0) return;
      try { const message = JSON.parse(buffer.slice(0, end)); done(message.error || !message.result, message.result); }
      catch { done(true); }
    });
    child.stdin.end(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })}\n`);
  });
}

export class HcClient {
  constructor({ watcher, hcBin = 'hc', spawnImpl = spawn, rpc = rpcOnce, execImpl = exec, refreshDebounceMs = 250, reconnectMs = 3000 }) {
    this.watcher = watcher; this.hcBin = hcBin; this.spawnImpl = spawnImpl; this.rpc = rpc; this.execImpl = execImpl;
    this.refreshDebounceMs = refreshDebounceMs; this.reconnectMs = reconnectMs; this.closed = false; this.refreshing = false;
  }
  start() {
    if (this.closed) return;
    const child = this.child = this.spawnImpl(this.hcBin, ['connect'], { stdio: ['pipe', 'pipe', 'ignore'] });
    let size = 0;
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    child.stdout.on('data', data => { size += data.length; if (size > 2 * 1024 * 1024) child.kill(); });
    lines.on('line', line => {
      size = 0;
      try {
        const message = JSON.parse(line);
        if (message.error) { child.kill(); return; }
        if (message.result?.terminals) {
          this.watcher.snapshot(message.result.terminals); this.watcher.observeLiveness();
        } else if (['event', 'heartbeat', 'missed'].includes(message.method)) {
          this.watcher.observeLiveness();
          if (message.method === 'event' && message.params?.type === 'removed') {
            const address = message.params.terminal;
            for (const task of this.watcher.store.list()) if (!task.closed && task.terminal === address) this.watcher.ack(task.id, 'terminal_closed', true);
          }
          if (message.method !== 'heartbeat') this.scheduleRefresh();
        }
      } catch { child.kill(); }
    });
    let ended = false;
    const disconnect = () => {
      if (ended) return; ended = true; lines.close(); this.watcher.disconnect();
      clearInterval(this.healthTimer); clearTimeout(this.refreshTimer);
      if (!this.closed) { this.reconnectTimer = setTimeout(() => this.start(), this.reconnectMs); this.reconnectTimer.unref?.(); }
    };
    child.on('error', disconnect); child.on('exit', disconnect); child.stdin.on('error', () => child.kill());
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'events.subscribe', params: {} })}\n`);
    this.healthTimer = setInterval(() => {
      if (this.watcher.lastHcHeartbeatMs == null || this.watcher.now() - this.watcher.lastHcHeartbeatMs > 45_000) child.kill();
    }, 15_000);
    this.healthTimer.unref?.();
  }
  scheduleRefresh() {
    if (this.refreshing) { this.refreshPending = true; return; }
    if (this.refreshTimer) return;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null; void this.refresh();
    }, this.refreshDebounceMs);
  }
  async refresh() {
    if (this.refreshing || this.closed) return;
    this.refreshing = true;
    try {
      const result = await this.rpc('terminal.list', {}, { hcBin: this.hcBin });
      if (!Array.isArray(result.terminals)) throw new Error('invalid_snapshot');
      this.watcher.snapshot(result.terminals);
    } catch { this.child?.kill(); }
    finally { this.refreshing = false; if (this.refreshPending) { this.refreshPending = false; this.scheduleRefresh(); } }
  }
  async readScreen(terminal) {
    const { stdout } = await this.execImpl(this.hcBin, ['read', '--lines', '60', terminal],
      { encoding: 'utf8', timeout: 3000, maxBuffer: 128 * 1024, shell: false });
    return stdout;
  }
  async readOrch() {
    const row = await this.rpc('terminal.get', { terminal: 'orch' }, { hcBin: this.hcBin });
    const screen = parseScreen(await this.readScreen('orch'));
    return { state: row.state === 'live' ? row.status?.state : 'unavailable', dialog: screen.dialog, draft: screen.draft };
  }
  async sendIdle(message) {
    await this.execImpl(this.hcBin, ['send', '--if', 'idle', 'orch', message],
      { encoding: 'utf8', timeout: 5000, maxBuffer: 64 * 1024, shell: false });
  }
  close() {
    this.closed = true; clearTimeout(this.reconnectTimer); clearTimeout(this.refreshTimer);
    clearInterval(this.healthTimer); this.child?.kill();
  }
}
