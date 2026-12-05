#!/usr/bin/env node
// Real Chrome/CDP probe. Run against an isolated voice server, never the live port:
// node scripts/e2e-connect.mjs --url http://127.0.0.1:4799 --output /tmp/connect.json
// --port defaults to 4799; use --port 4797 for another isolated loopback instance.
// Add --device non-default to exercise a named fake microphone on picker clients.
// --trace off keeps only error/rejection listeners; --bind-timers yes is a diagnostic runtime repair.
// Exit 0 requires exactly one POST, observed for three more seconds, and no page errors/rejections.
// A session POST does not prove that a voice session opened.
// Use a separate VOICE_STATE_DIR/settings file and a synthetic broker key on the test server.
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

const args = new Map();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i], process.argv[i + 1]);
const serverPort = Number(args.get('--port') ?? 4799);
if (!Number.isInteger(serverPort) || serverPort < 1 || serverPort > 65535 || serverPort === 4791) throw new Error('Use an isolated port from 1..65535, excluding live port 4791');
const url = new URL(args.get('--url') || `http://127.0.0.1:${serverPort}/`);
if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || Number(url.port || 80) !== serverPort || url.username || url.password) throw new Error('Use a loopback URL matching --port (default 4799)');
const chromePath = args.get('--chrome') || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const duration = Number(args.get('--duration') || 15000);
if (!Number.isFinite(duration) || duration < 1 || duration > 60000) throw new Error('Duration must be 1..60000 ms');
const profile = await mkdtemp(path.join(tmpdir(), 'voice-connect-chrome-'));
const evidence = { url: url.href, device: args.get('--device') || 'default', browser: [], requests: [], responses: [], errors: [] };
class CDP {
  next = 0; pending = new Map(); listeners = new Map();
  constructor(socket) {
    this.socket = socket;
    socket.addEventListener('message', event => {
      const message = JSON.parse(event.data);
      if (message.id) {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        clearTimeout(pending.timer); this.pending.delete(message.id);
        if (message.error) pending.reject(new Error(JSON.stringify(message.error)));
        else pending.resolve(message.result);
      } else for (const listener of this.listeners.get(message.method) || []) listener(message.params);
    });
  }
  on(method, listener) { if (!this.listeners.has(method)) this.listeners.set(method, []); this.listeners.get(method).push(listener); }
  send(method, params = {}, timeout = 10000) {
    return new Promise((resolve, reject) => {
      const id = ++this.next;
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }
  async evaluate(expression) {
    const result = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true });
    if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
    return result.result.value;
  }
  close() { this.socket.close(); for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(new Error('CDP closed')); } this.pending.clear(); }
}
const preload = `(() => {
  const state = window.__connectEvidence = { timeline: [], errors: [], rejections: [] };
  const record = (name, details = {}) => state.timeline.push({ ms: Math.round(performance.now()), name, ...details });
  window.addEventListener('error', event => state.errors.push({ message: event.message, file: event.filename, line: event.lineno, column: event.colno, stack: event.error?.stack }));
  window.addEventListener('unhandledrejection', event => state.rejections.push(String(event.reason?.stack || event.reason)));
  window.__traceConnectMethod = (owner, name, label = name) => {
    const original = owner[name];
    if (typeof original !== 'function') return;
    owner[name] = function (...values) {
      record(label + '.start');
      try {
        const result = original.apply(this, values);
        if (result?.then) result.then(() => record(label + '.resolved'), error => record(label + '.rejected', { error: String(error?.stack || error) }));
        else record(label + '.returned');
        return result;
      } catch (error) { record(label + '.threw', { error: String(error?.stack || error) }); throw error; }
    };
  };
  if (${args.get('--trace') !== 'off'} && navigator.mediaDevices) for (const name of ['getUserMedia', 'enumerateDevices']) window.__traceConnectMethod(navigator.mediaDevices, name);
})();`;
let cdp;
let chrome;
try {
  chrome = spawn(chromePath, ['--headless=new', '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
    `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--disable-extensions',
    '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = ''; chrome.stderr.on('data', value => { stderr = (stderr + value).slice(-12000); });
  chrome.on('error', error => evidence.errors.push(error.message));
  let port;
  const launchDeadline = Date.now() + 15000;
  while (!port && Date.now() < launchDeadline) {
    if (chrome.exitCode !== null) throw new Error(`Chrome exited ${chrome.exitCode}: ${stderr}`);
    try { port = (await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]; } catch { await delay(100); }
  }
  if (!port) throw new Error(`Chrome CDP did not start: ${stderr}`);
  const target = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })).json();
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await once(socket, 'open', { signal: AbortSignal.timeout(10000) }); cdp = new CDP(socket);
  cdp.on('Runtime.exceptionThrown', value => evidence.browser.push({ event: 'exception', ...value }));
  cdp.on('Runtime.consoleAPICalled', value => evidence.browser.push({ event: 'console', type: value.type,
    args: value.args.map(arg => arg.value ?? arg.description), stackTrace: value.stackTrace }));
  cdp.on('Log.entryAdded', value => evidence.browser.push({ event: 'log', ...value }));
  cdp.on('Network.requestWillBeSent', value => {
    const request = new URL(value.request.url);
    if (request.origin === url.origin) evidence.requests.push({ method: value.request.method, path: request.pathname, at: value.timestamp, initiator: value.initiator });
  });
  cdp.on('Network.responseReceived', value => {
    const response = new URL(value.response.url);
    if (response.origin === url.origin) evidence.responses.push({ path: response.pathname, status: value.response.status });
  });
  await Promise.all(['Runtime.enable', 'Page.enable', 'Network.enable', 'Log.enable'].map(method => cdp.send(method)));
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: preload });
  await cdp.send('Page.navigate', { url: url.href });
  const pageDeadline = Date.now() + 10000;
  while (Date.now() < pageDeadline) {
    if (await cdp.evaluate(`!!document.querySelector('#connect') && !document.querySelector('#connect').disabled`)) break;
    await delay(100);
  }
  evidence.before = await cdp.evaluate(`({ ready: document.readyState, connectDisabled: document.querySelector('#connect')?.disabled, status: document.querySelector('#status')?.textContent })`);
  evidence.picker = await cdp.evaluate(`typeof microphoneCapture !== 'undefined'`);
  if (evidence.picker && args.get('--trace') !== 'off') await cdp.evaluate(`['acquire', 'open', 'adopt', 'refresh'].forEach(name => window.__traceConnectMethod(microphoneCapture, name, 'capture.' + name)); true`);
  if (evidence.picker) evidence.timers = await cdp.evaluate(`(() => {
    const receiver = { setTimer: setTimeout, clearTimer: clearTimeout };
    const result = {};
    for (const name of ['setTimer', 'clearTimer']) {
      try { const id = name === 'setTimer' ? receiver[name](() => {}, 0) : receiver[name](undefined); clearTimeout(id); result[name] = 'ok'; }
      catch (error) { result[name] = String(error); }
    }
    return result;
  })()`);
  if (args.get('--bind-timers') === 'yes') {
    await cdp.evaluate(`microphoneCapture.setTimer = window.setTimeout.bind(window); microphoneCapture.clearTimer = window.clearTimeout.bind(window); true`);
    evidence.timerBinding = 'window';
  }
  if (args.get('--device') === 'non-default') {
    evidence.selection = await cdp.evaluate(`(async () => {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const device = devices.find(d => d.kind === 'audioinput' && d.deviceId && d.deviceId !== 'default' && d.deviceId !== 'communications');
      if (!device) throw new Error('No non-default fake microphone');
      if (typeof microphoneCapture === 'undefined') throw new Error('Client does not support microphone selection');
      await microphoneCapture.select(device.deviceId);
      return { selected: true, kind: device.kind, label: device.label };
    })()`);
  }
  const box = await cdp.evaluate(`(() => { const r = document.querySelector('#connect').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...box, button: 'left', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...box, button: 'left', clickCount: 1 });
  const deadline = Date.now() + duration;
  while (Date.now() < deadline) {
    await delay(250);
    if (evidence.requests.some(r => r.method === 'POST' && r.path === '/api/session')) {
      const observedAt = Date.now();
      await delay(3000);
      evidence.postObservationMs = Date.now() - observedAt;
      break;
    }
  }
  evidence.page = await cdp.evaluate(`({ ...window.__connectEvidence, phase: typeof phase === 'undefined' ? null : phase,
    status: document.querySelector('#status')?.textContent, notice: document.querySelector('#notice')?.textContent,
    mic: typeof call !== 'undefined' && !!call?.mic, pc: typeof call !== 'undefined' && !!call?.pc,
    ice: typeof call !== 'undefined' ? call?.pc?.iceGatheringState : null,
    selectionRevision: typeof microphoneCapture !== 'undefined' ? microphoneCapture.selectionRevision : null,
    refreshRevision: typeof microphoneCapture !== 'undefined' ? microphoneCapture.refreshRevision : null })`);
  evidence.chrome = await cdp.send('Browser.getVersion');
} catch (error) { evidence.errors.push(error.stack || String(error)); process.exitCode = 1; }
finally {
  if (cdp) { await cdp.send('Browser.close', {}, 1000).catch(() => {}); cdp.close(); }
  if (chrome && chrome.exitCode === null) {
    chrome.kill('SIGTERM');
    await Promise.race([once(chrome, 'exit'), delay(3000)]);
    if (chrome.exitCode === null) chrome.kill('SIGKILL');
  }
  await rm(profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}
evidence.sessionPostCount = evidence.requests.filter(r => r.method === 'POST' && r.path === '/api/session').length;
evidence.sessionPost = evidence.sessionPostCount > 0;
if (evidence.sessionPostCount !== 1 || evidence.page?.errors?.length || evidence.page?.rejections?.length) process.exitCode = 1;
const output = JSON.stringify(evidence, null, 2) + '\n';
if (args.get('--output')) await writeFile(args.get('--output'), output, { mode: 0o600 });
process.stdout.write(output);
