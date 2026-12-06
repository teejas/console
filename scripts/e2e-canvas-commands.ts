#!/usr/bin/env node
import type { AddressInfo } from 'node:net';
import type { PttMicState } from '../desktop/src/types.d.ts';
import type { CanvasClientFactory, CdpConnection, CdpTarget, CommandEvidence, CommandLog, PipedProcess, ProviderEvent, ResponseStream, WireEvent } from './e2e-types.d.ts';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { buildM4bInstructions } from '../voice/src/prompts.ts';
import { parseCanvasCommand } from '../voice/src/canvas-context.ts';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { loadApiKey, loadConfig } from '../voice/src/config.ts';
import { createAppServer } from '../voice/src/server.mjs';
import { CanvasStore } from '../voice/src/canvas.mjs';
import { createPttController } from '../desktop/src/ptt-controller.ts';
import { createCanvasClient } from '../desktop/src/canvas-view.ts';
import { wrapCanvasFrameHtml } from '../desktop/src/canvas-security.ts';
import { connectCdp, makeHarnessController, waitFor } from './e2e-canvas-on-demand.ts';

type PttFactory = (options: { settings: { holdDelayMs: number; doubleTapMs: number; maxHoldMs: number }; isConnected: () => boolean; applyMicState: (target: PttMicState) => void }) => ReturnType<typeof createPttController>;

const live = process.argv.includes('--live');
const phraseFilter = process.argv.find(a => a.startsWith('--phrase='))?.slice(9);
const waitMs = Number(process.argv.find(a => a.startsWith('--wait-ms='))?.slice(10) || 6000);
if (!Number.isFinite(waitMs) || waitMs < 1000 || waitMs > 30_000) throw new Error('wait-ms must be 1000..30000');
const origin = 'http://127.0.0.1:4799';
const hookToken = 'e2e-canvas-hook-token';
const output = process.argv.find(a => a.startsWith('--output='))?.slice(9);
const chrome = process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const run = promisify(execFile);
const dir = mkdtempSync(path.join(tmpdir(), 'canvas-command-e2e-'));
const evidence: CommandEvidence = {
  live,
  freshSessionPerTrial: true,
  harnessSha256: createHash('sha256').update(readFileSync(new URL(import.meta.url))).digest('hex'),
  origin,
  scope: phraseFilter || 'full',
  waitMs,
  promptSha256: createHash('sha256').update(buildM4bInstructions()).digest('hex'),
  trials: [],
  negativeTrials: [],
  longSession: null,
  latency: null,
  cost: null,
  errors: [],
  orchRequests: 0,
  positiveOrchRequests: 0,
  negativeOrchRequests: 0,
  longSessionCommandOrchRequests: 0,
  longSessionQuestionOrchRequests: 0,
  chirps: 0,
  passed: false,
};
const logs: CommandLog[] = [], upstream: ProviderEvent[] = [], sideband: ProviderEvent[] = [], wire: WireEvent[] = [];
let firstOutputSeen = false;
let currentPhase = 'positive';
let autoReplyHook = false;
let pendingHookReplies: Promise<unknown>[] = [];
const timestamp = (direction: string, event: ProviderEvent) => ({ at: new Date().toISOString(), atMs: Date.now(), direction, ...event });
const streams = new Set<ResponseStream>();
let server: ReturnType<typeof createAppServer> | undefined,
  harnessServer: http.Server | undefined,
  client: ReturnType<typeof createCanvasClient> | undefined,
  controller!: ReturnType<typeof makeHarnessController>['controller'],
  cdp!: CdpConnection, voiceCdp!: CdpConnection, browserVoiceCdp!: CdpConnection,
  chromeProc: PipedProcess | undefined;
let activeSocket!: FakeSocket, sessionNumber = 0;

class FakeSocket extends EventTarget {
  readyState = 1;
  constructor() { super(); activeSocket = this; queueMicrotask(() => this.dispatchEvent(new Event('open'))); }
  receive(event: ProviderEvent) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(event) })); }
  send(text: string) {
    const event = JSON.parse(text); sideband.push(event); wire.push(timestamp('sideband_send', event));
    if (event.type === 'session.close') queueMicrotask(() => this.receive({ type: 'session.closed', reason: 'close_requested' }));
  }
  close() { this.readyState = 3; }
}

class ObservedSocket extends WebSocket {
  constructor(...args: ConstructorParameters<typeof WebSocket>) {
    super(...args);
    this.addEventListener('message', event => {
      const value = JSON.parse(event.data);
      if (/transcript|delegation|session\.(started|closed)|error/.test(value.type)) upstream.push(value);
      const context = ['session.started', 'session.closed'].includes(value.type) ? {
        type: value.type, event_id: value.event_id, sessionId: value.session?.id, reason: value.reason,
        ...(value.session?.instructions ? { promptSha256: createHash('sha256').update(value.session.instructions).digest('hex') } : {}),
      } : value;
      if (/transcript|delegation|session\.(started|closed)|session\.input_audio\.(muted|unmuted)|session\.(thinking|commentary)\.appended|error/.test(value.type)) wire.push(timestamp('received', context));
      if (!firstOutputSeen && /^session\.output_(audio|transcript)\.delta$/.test(value.type)) {
        firstOutputSeen = true; wire.push(timestamp('first_output', { type: value.type }));
      }
    });
  }
  send(text: string) { const event = JSON.parse(text); sideband.push(event); wire.push(timestamp('sideband_send', event)); super.send(text); }
}

const post = async (route: string, body: unknown, headers: Record<string, string> = {}) => {
  const response = await fetch(origin + route, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const value = await response.json() as { session: { id: string } };
  assert.ok(response.ok, `${route}: HTTP ${response.status}`);
  return value;
};
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const source = (file: string) => readFileSync(new URL(file, import.meta.url), 'utf8');
const pages = Array.from({ length: 4 }, (_, i) => ({ index: i + 1, slug: `p-${i + 1}`, title: `Page ${i + 1}`, narration: '', facts: [] }));
const html = `<html><body>${pages.map(p => `<input class="pg-r" type="radio" name="page" ${p.index === 1 ? 'checked' : ''}><label>Page ${p.index}</label>`).join('')}</body></html>`;
let store: CanvasStore;

function percentile(values: number[], p: number) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index];
}

function summarizeLatency(values: number[]) {
  if (!values.length) return { count: 0, min: null, p50: null, p95: null, max: null };
  const sorted = [...values].sort((a, b) => a - b);
  return { count: sorted.length, min: sorted[0], p50: percentile(sorted, 50), p95: percentile(sorted, 95), max: sorted.at(-1) };
}

async function render() {
  const result = store.render({ id: 'deck', html, manifest: { version: 1, kind: 'walkthrough', pages } });
  await waitFor(() => store.isCanvasOpen('deck', result.canvas.htmlRevision) && store.getUiState().htmlRevision === result.canvas.htmlRevision, { label: 'open manifest canvas' });
}

async function iframePage() {
  const expression = '[...document.querySelectorAll("input.pg-r")].findIndex(r => r.checked) + 1';
  const { targetInfos } = await cdp.send('Target.getTargets');
  const target = (targetInfos as CdpTarget[]).find(t => t.type === 'iframe' && t.url.includes('/frame/deck'));
  if (target) {
    const frame = await connectCdp(`ws://127.0.0.1:${debugPort}/devtools/page/${target.targetId}`);
    try { return await frame.evalJs(expression); } finally { frame.close(); }
  }
  const { frameTree } = await cdp.send('Page.getFrameTree');
  const frameId = frameTree.childFrames?.[0]?.frame.id;
  if (!frameId) return null;
  const { executionContextId } = await cdp.send('Page.createIsolatedWorld', { frameId });
  const result = await cdp.send('Runtime.evaluate', { contextId: executionContextId, expression, returnByValue: true });
  return result.result.value;
}

async function resetPage() {
  if (!controller.getOpenCanvases().length) await render();
  const navigation = store.navigate({ id: 'deck', page: 2 }).navigation;
  await waitFor(() => store.getUiState().page === 2 && store.getUiState().navSeq === navigation.navSeq, { label: 'reset page acknowledgment' });
  assert.equal(await iframePage(), 2);
}

async function newTab() {
  const tab = await (await fetch('http://127.0.0.1:' + debugPort + '/json/new', { method: 'PUT' })).json() as CdpTarget;
  const connection = await connectCdp(tab.webSocketDebuggerUrl);
  await connection.send('Page.enable');
  await connection.send('Runtime.enable');
  return connection;
}

function pageInitScript(withDesktop: boolean) {
  return `
    ${withDesktop ? 'window.consoleVoiceDesktop = { onCommand(fn) { window.__command = fn; }, reportState() {}, getCapabilities: async () => ({}) };' : ''}
    window.__tones = []; window.__wireEvents = [];
    window.__stamp = (direction, event) => __wireEvents.push({ at: new Date().toISOString(), atMs: Date.now(), direction, ...event });
    const channelSend = RTCDataChannel.prototype.send;
    RTCDataChannel.prototype.send = function(text) {
      try {
        const event = JSON.parse(text);
        if (['session.input_audio.mute', 'session.input_audio.unmute'].includes(event.type)) {
          __stamp('data_channel_send', event);
        }
      } catch {}
      return channelSend.call(this, text);
    };
    const create = AudioContext.prototype.createOscillator;
    AudioContext.prototype.createOscillator = function() { const node = create.call(this), start = node.start; node.start = function(...args) { window.__tones.push(node.frequency.value); return start.apply(this, args); }; return node; };
  `;
}

function nextExpectedPage(current: number, phrase: string) {
  const cmd = parseCanvasCommand(phrase);
  if (!cmd) return current;
  if (cmd.kind === 'dismiss') return null;
  if (cmd.kind === 'page') return Math.max(1, Math.min(4, cmd.page));
  if (cmd.kind === 'first') return 1;
  if (cmd.kind === 'last') return 4;
  return Math.max(1, Math.min(4, current + (cmd.kind === 'next' ? 1 : -1)));
}

let debugPort: string;
try {
  evidence.startedAt = new Date().toISOString();
  evidence.revision = (await run('git', ['rev-parse', 'HEAD'])).stdout.trim();
  console.log('Preparing isolated server');
  const baseConfig = loadConfig({ PORT: '4799', VOICE_MODE: 'client', VOICE_STATE_DIR: dir,
    VOICE_SETTINGS_PATH: path.join(dir, 'settings.json'), VOICE_ORCH_TERMINAL: 'isolated-e2e', VOICE_TAILNET_TLS: '0' });
  const config = live ? baseConfig : { ...baseConfig, localCommandQuietMs: 40, localCommandPttSettleMs: 20, localCommandPttMinQuietMs: 20 };
  const apiKey = live ? loadApiKey(loadConfig().keyPath) : 'synthetic-e2e-api-key';
  store = new CanvasStore({ stateDir: dir, rateLimit: { burst: 1000 }, stateRateLimit: { burst: 1000 } });
  server = createAppServer({ config, apiKey, hookToken, canvasStore: store, log: event => logs.push(event),
    readManagedTerminalsImpl: async () => [],
    readOrchestratorStatus: async () => ({ state: 'idle' }),
    readTargetImpl: async () => ({ state: 'live', address: 'isolated-e2e', status: { app: 'claude-code', state: 'idle' } }),
    transport: {
      send: async (request: { requestId?: string }) => {
        evidence.orchRequests++;
        if (currentPhase === 'positive') evidence.positiveOrchRequests++;
        else if (currentPhase === 'negative') evidence.negativeOrchRequests++;
        else if (currentPhase === 'long_command') evidence.longSessionCommandOrchRequests++;
        else if (currentPhase === 'long_question') evidence.longSessionQuestionOrchRequests++;
        if (autoReplyHook && request?.requestId) {
          const replyPromise = delay(250).then(() => post('/internal/hook/stop', {
            id: request.requestId,
            message: 'Page two covers retry caps and backoff limits.',
            hookEvent: 'Stop',
            terminalId: 'isolated-e2e',
          }, { Authorization: `Bearer ${hookToken}` }).catch(() => {}));
          pendingHookReplies.push(replyPromise);
        }
        return { status: 'sent' };
      },
      close() {},
    },
    ...(live ? { WebSocketImpl: ObservedSocket } : {
      WebSocketImpl: FakeSocket as unknown as typeof WebSocket,
      fetchImpl: async () => new Response(JSON.stringify({ session: { id: `live_e2e_${++sessionNumber}` }, transport: { sdp: 'v=0\r\ns=synthetic\r\n' } }), { status: 200 }),
    }),
  });
  console.log('Binding 4799');
  server.listen(4799, '127.0.0.1'); await once(server, 'listening');
  console.log('Server listening; preparing canvas host');
  const harness = makeHarnessController(update => {
    for (const stream of streams) stream.write(`data: ${JSON.stringify(update)}\n\n`);
  }, {
    onStateChange: state => client ? client.reportState(state) : true,
    onOpenChange: () => { if (client) void client.reportOpenCanvases(controller.getOpenCanvases()); },
  });
  controller = harness.controller; await controller.init();
  const host = source('../desktop/src/canvas-host.html').replace('<script src="canvas-host.js" defer></script>', `<script>
    window.consoleCanvasHost = {
      getSnapshot: () => fetch('/snapshot').then(r => r.json()),
      onCanvasUpdate(cb) { const e = new EventSource('/updates'); e.onmessage = m => cb(JSON.parse(m.data)); return () => e.close(); },
      reportState: state => fetch('/state', { method: 'POST', body: JSON.stringify(state) }),
      setCollapsed() {}, setPanelWidth() {}, togglePin() {}, closeCanvas() {},
    };
    </script><script src="canvas-host.js" defer></script>`);
  harnessServer = http.createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://localhost');
    if (url.pathname === '/updates') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.flushHeaders();
      streams.add(res); req.once('close', () => streams.delete(res)); return;
    }
    if (url.pathname === '/state') {
      let data = ''; for await (const chunk of req) data += chunk;
      const wc = harness.getView()!.webContents;
      harness.ipcMain.emit('canvas:state', { sender: wc, senderFrame: wc.mainFrame }, JSON.parse(data));
      res.end('{}'); return;
    }
    let body, type = 'text/html';
    if (url.pathname === '/') body = host;
    else if (url.pathname === '/snapshot') { body = JSON.stringify(controller.getSnapshot()); type = 'application/json'; }
    else if (url.pathname === '/canvas-host.js') { body = source('../desktop/dist/canvas-host.js').replace('app://canvas-frame/', '/frame/'); type = 'text/javascript'; }
    else if (url.pathname === '/canvas-host.css') { body = source('../desktop/src/canvas-host.css'); type = 'text/css'; }
    else if (url.pathname === '/frame/deck') body = wrapCanvasFrameHtml(store.get('deck')!.html);
    else { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': type }); res.end(body);
  });
  harnessServer.listen(0, '127.0.0.1'); await once(harnessServer, 'listening');
  console.log('Starting headless Chrome');
  chromeProc = spawn(chrome, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--remote-debugging-port=0', `--user-data-dir=${path.join(dir, 'chrome')}`, '--autoplay-policy=no-user-gesture-required',
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  let chromeError = '';
  chromeProc.stderr.on('data', chunk => { chromeError += chunk; });
  try {
    await waitFor(() => /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/.exec(chromeError), { label: 'headless Chrome CDP', timeoutMs: 30_000 });
  } catch (error) {
    throw new Error(`${(error as Error).message}; Chrome exit ${chromeProc.exitCode}; ${chromeError.slice(-2000)}`);
  }
  debugPort = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/.exec(chromeError)![1];
  cdp = await newTab();
  voiceCdp = await newTab();
  browserVoiceCdp = await newTab();
  await cdp.send('Page.navigate', { url: `http://127.0.0.1:${(harnessServer.address() as AddressInfo).port}/` });
  await waitFor(() => streams.size, { label: 'canvas-host subscription' });
  await voiceCdp.send('Page.addScriptToEvaluateOnNewDocument', { source: pageInitScript(true) });
  await voiceCdp.send('Page.navigate', { url: origin });
  await waitFor(() => voiceCdp.evalJs('typeof window.__command === "function" && !document.getElementById("connect").disabled'), { label: 'desktop dashboard ready' });
  await browserVoiceCdp.send('Page.addScriptToEvaluateOnNewDocument', { source: pageInitScript(false) });
  await browserVoiceCdp.send('Page.navigate', { url: origin });
  await waitFor(() => browserVoiceCdp.evalJs('typeof window.consoleVoiceDesktop === "undefined" && !document.getElementById("connect").disabled'), { label: 'browser hands-free dashboard ready' });
  const canvasClient = (createCanvasClient as CanvasClientFactory)({ origin,
    onSnapshot: list => controller.applySnapshot(list), getOpenCanvases: () => controller.getOpenCanvases(),
    onRender: (record, evicted) => controller.applyRender(record, evicted),
    onNavigate: payload => controller.applyNavigate(payload), onDismiss: payload => controller.applyDismiss(payload),
    onChirp: () => { evidence.chirps++; void voiceCdp.evalJs('window.__command("chirp")'); },
    onClose: id => controller.applyClose(id),
  });
  client = canvasClient;
  canvasClient.start(); await delay(150); await render();

  if (!live) {
    await voiceCdp.evalJs('phase = "connected"; call = { context: new AudioContext(), muted: true }; call.context.resume()');
    const phrases: [string, number | null][] = [
      ['next', 3], ['okay, next please', 3], ['next page', 3], ['next slide', 3], ['back', 1], ['prev', 1], ['prev page', 1],
      ['previous', 1], ['previous page', 1], ['go back', 1], ['back a page', 1], ['first', 1], ['first page', 1],
      ['beginning', 1], ['last', 4], ['last page', 4], ['end', 4], ['go to page 3', 3],
      ...'one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty'.split(' ').map((word, i): [string, number] => [`page ${word}`, Math.min(i + 1, 4)]),
      ['page 2', 2], ['page 200', 4], ['close canvas', null], ['close the canvas', null], ['close walkthrough', null],
    ];
    for (const mode of ['ptt', 'latched', 'hands_free']) {
      console.log(`Testing ${mode}`);
      const session = await post('/api/session', { sdp: 'v=0\r\ns=synthetic\r\n', inputMode: mode === 'hands_free' ? 'hands_free' : 'ptt' });
      const started = Date.now(); activeSocket.receive({ type: 'session.started' });
      activeSocket.receive({ type: mode === 'ptt' ? 'session.input_audio.muted' : 'session.input_audio.unmuted' });
      await voiceCdp.evalJs(`call.muted = ${mode === 'ptt'}`);
      for (const [phrase, expected] of phrases) {
        await resetPage();
        const offset = Date.now() - started;
        const before = evidence.chirps;
        activeSocket.receive({ type: 'session.input_transcript.delta', delta: phrase + '.', start_ms: offset, end_ms: offset });
        await waitFor(() => evidence.chirps === before + 1 && (expected === null ? !controller.getOpenCanvases().length : store.getUiState().page === expected), { label: `${mode} ${phrase}` });
        if (expected !== null) assert.equal(await iframePage(), expected);
        evidence.trials.push({ mode, phrase, expected, applied: true, delegated: false });
      }
      await resetPage();
      const earlyOffset = Date.now() - started;
      const beforeEarly = evidence.chirps;
      activeSocket.receive({ type: 'session.input_transcript.delta', delta: 'next', start_ms: earlyOffset, end_ms: earlyOffset });
      activeSocket.receive({ type: 'session.delegation.created', offset_ms: earlyOffset, delegation: { id: `early-${mode}`, target: 'client' } });
      await waitFor(() => evidence.chirps === beforeEarly + 1 && store.getUiState().page === 3, { label: `${mode} early collision` });
      await delay(80);
      assert.equal(evidence.chirps, beforeEarly + 1);
      assert.equal(await iframePage(), 3);
      await resetPage();
      const lateOffset = Date.now() - started;
      const beforeLate = evidence.chirps;
      activeSocket.receive({ type: 'session.input_transcript.delta', delta: 'back', start_ms: lateOffset, end_ms: lateOffset });
      await waitFor(() => evidence.chirps === beforeLate + 1 && store.getUiState().page === 1, { label: `${mode} late collision apply` });
      activeSocket.receive({ type: 'session.delegation.created', offset_ms: lateOffset + 200, delegation: { id: `late-${mode}`, target: 'client' } });
      await delay(100);
      assert.equal(evidence.chirps, beforeLate + 1);
      assert.equal(await iframePage(), 1);
      await resetPage();
      const negOffset = Date.now() - started;
      const beforeNeg = evidence.chirps;
      activeSocket.receive({ type: 'session.input_transcript.delta', delta: "What's on this page?", start_ms: negOffset, end_ms: negOffset + 200 });
      activeSocket.receive({ type: 'session.input_transcript.delta', delta: ' Next.', start_ms: negOffset + 400, end_ms: negOffset + 600 });
      await delay(100);
      assert.equal(evidence.chirps, beforeNeg);
      assert.equal(store.getUiState().page, 2);
      assert.equal(await iframePage(), 2);
      await post(`/api/session/${session.session.id}/close`, {});
    }
    await waitFor(async () => (await voiceCdp.evalJs('window.__tones.filter(f => f === 880).length')) === evidence.chirps, { label: 'audible chirps' });
    assert.equal(evidence.orchRequests, 0);
  } else {
    const allPositivePhrases = ['next', 'back', 'page 2', 'first', 'last', 'close canvas'];
    if (phraseFilter && !allPositivePhrases.includes(phraseFilter)) throw new Error('Unknown live phrase filter');
    const positivePhrases = phraseFilter ? [phraseFilter] : allPositivePhrases;
    const negativePhrases = [
      'What is on this page?',
      'Next task.',
      'Go to the next one and explain.',
      'What were last weeks numbers?',
      'Close.',
      'What is on this page? Next.',
      'Next. Actually no, stay.',
      'Check the first item in the queue.',
      'Go back and explain the retry cap.',
      'Page two looks wrong, why is it capped?',
    ];
    const longQuestionPhrase = 'What is on the queue right now?';
    const longSequence = [
      'next', 'next', 'first', 'page 2', 'last', 'back', 'back', 'next', 'last', 'first',
      'next', 'next', 'next', 'back', 'first', 'last', 'page 2', 'next', 'back', 'first',
      'last', 'back', 'back', 'back', 'next', 'next', 'next', 'first', 'page 2', 'next',
    ];
    const uniquePhrases = [...new Set([...positivePhrases, ...negativePhrases, longQuestionPhrase, ...longSequence])];
    const audio = new Map();
    for (const [i, phrase] of uniquePhrases.entries()) {
      const wav = path.join(dir, `utt-${i}.wav`);
      await run('/usr/bin/say', ['-o', wav, '--data-format=LEI16@24000', phrase]);
      audio.set(phrase, readFileSync(wav).toString('base64'));
    }

    async function connectSession(mode: string) {
      const tab = mode === 'hands_free' ? browserVoiceCdp : voiceCdp;
      await tab.evalJs(`
        window.__audio = new AudioContext(); window.__input = __audio.createMediaStreamDestination();
        navigator.mediaDevices.getUserMedia = async () => __input.stream;
        connect();
      `);
      await waitFor(() => tab.evalJs('phase === "connected"'), { label: `fresh live session (${mode})`, timeoutMs: 45_000 });
      const sessionId = await tab.evalJs('call.sessionId');
      return { tab, sessionId };
    }

    async function disconnectSession(tab: CdpConnection) {
      const closed = await tab.evalJs('disconnect()');
      await waitFor(() => tab.evalJs('phase === "idle"'), { label: 'fresh trial session close' });
      assert.equal(closed.closed, true, 'Live trial session closure must be confirmed');
      await tab.evalJs('__audio.close()');
      return closed;
    }

    async function speakPhrase({ tab, mode, releasePath, phrase, ptt, micSyncRef, unmuteFirst }: { tab: CdpConnection; mode: string; releasePath: string; phrase: string; ptt: ReturnType<typeof createPttController>; micSyncRef: { promise: Promise<unknown> }; unmuteFirst: boolean }) {
      const unmuteWireStart = wire.length;
      const browserUnmuteStart = await tab.evalJs('window.__wireEvents.length');
      let unmuteAckAt = null;
      if (unmuteFirst && mode !== 'hands_free') {
        if (releasePath === 'desktop') { ptt.handle('down'); await micSyncRef.promise; }
        else await tab.evalJs(`setMicMuted(false, ${mode === 'ptt'}, ${mode === 'latched'})`);
        await tab.evalJs('__stamp("input", { type: "local_unmute", enabled: call.mic.getAudioTracks()[0].enabled })');
        const unmuteSent = await tab.evalJs(`window.__wireEvents.slice(${browserUnmuteStart}).some(e => e.direction === 'data_channel_send' && e.type === 'session.input_audio.unmute')`);
        if (unmuteSent) {
          const ack = await waitFor(() => wire.slice(unmuteWireStart).find(e => e.direction === 'received' && e.type === 'session.input_audio.unmuted'), { label: 'provider unmuted acknowledgment' });
          unmuteAckAt = ack.at;
        }
      } else if (unmuteFirst && mode === 'hands_free') {
        await delay(500);
      }
      await delay(300);
      const duration = await tab.evalJs(`(async () => {
        const data = Uint8Array.from(atob('${audio.get(phrase)}'), c => c.charCodeAt(0));
        const buffer = await __audio.decodeAudioData(data.buffer);
        await __audio.resume();
        const node = __audio.createBufferSource(); node.buffer = buffer; node.connect(__input);
        node.onended = () => __stamp('audio', { type: 'audio_end' });
        __stamp('audio', { type: 'audio_start', durationMs: buffer.duration * 1000 }); node.start();
        return buffer.duration;
      })()`);
      await delay(duration * 1000 + 300);
      if (mode === 'ptt') {
        await tab.evalJs('__stamp("input", { type: "ptt_release" })');
        if (releasePath === 'desktop') { ptt.handle('up'); await micSyncRef.promise; }
        else await tab.evalJs('setMicMuted(true)');
        await tab.evalJs('__stamp("input", { type: "local_mute", enabled: call.mic.getAudioTracks()[0].enabled })');
      }
      return { unmuteAckAt, duration };
    }

    const positiveConditions = phraseFilter
      ? [{ mode: 'ptt', count: 2 }, { mode: 'latched', count: 2 }, { mode: 'hands_free', count: 1 }]
      : [{ mode: 'ptt', count: 4 }, { mode: 'latched', count: 4 }, { mode: 'hands_free', count: 1 }];

    currentPhase = 'positive';
    for (const condition of positiveConditions) {
      for (const phrase of positivePhrases) {
        for (let trial = 0; trial < condition.count; trial++) {
          const { mode } = condition;
          await resetPage();
          firstOutputSeen = false;
          const startedAt = new Date().toISOString();
          const wireStart = wire.length, upstreamStart = upstream.length, logStart = logs.length;
          const chirpsBefore = evidence.chirps, orchBefore = evidence.positiveOrchRequests;
          const { tab, sessionId } = await connectSession(mode);
          const browserWireStart = await tab.evalJs('window.__wireEvents.length');
          const micSyncRef: { promise: Promise<unknown> } = { promise: Promise.resolve() };
          const ptt = (createPttController as PttFactory)({
            settings: { holdDelayMs: 0, doubleTapMs: 300, maxHoldMs: 60_000 },
            isConnected: () => true,
            applyMicState: target => {
              micSyncRef.promise = micSyncRef.promise.then(() => tab.evalJs(`window.__command('set-mic', ${JSON.stringify(target)})`));
            },
          });
          const releasePath = mode === 'ptt' ? (trial % 2 === 0 ? 'browser' : 'desktop') : mode;
          const { unmuteAckAt } = await speakPhrase({ tab, mode, releasePath, phrase, ptt, micSyncRef, unmuteFirst: true });
          const expected = ({ next: 3, back: 1, 'page 2': 2, first: 1, last: 4, 'close canvas': null } as Record<string, number | null>)[phrase];
          const isNoOp = expected === 2;
          let ackAtMs = null;
          const deadline = Date.now() + waitMs;
          while (Date.now() < deadline) {
            const appliedLogs = logs.slice(logStart).filter(e => e.event === 'canvas_command' && e.decision === 'applied');
            const stateMatched = expected === null ? !controller.getOpenCanvases().length : store.getUiState().page === expected;
            if (appliedLogs.length > 0 && stateMatched && evidence.chirps > chirpsBefore) {
              if (expected === null || (await iframePage()) === expected) {
                ackAtMs = Date.now();
                break;
              }
            }
            await delay(25);
          }
          await delay(500);
          const trialLogs = logs.slice(logStart);
          const appliedLogs = trialLogs.filter(e => e.event === 'canvas_command' && e.decision === 'applied');
          const events = upstream.slice(upstreamStart);
          const delegations = events.filter(e => e.type === 'session.delegation.created');
          const outputText = events.filter(e => e.type === 'session.output_transcript.delta').map(e => e.delta).join('');
          const inputText = events.filter(e => e.type === 'session.input_transcript.delta').map(e => e.delta).join('');
          const parsedCommand = parseCanvasCommand(inputText);
          const actual = controller.getOpenCanvases().length ? store.getUiState().page : null;
          const actualIframe = expected !== null && controller.getOpenCanvases().length ? await iframePage() : null;
          const chirpsDelta = evidence.chirps - chirpsBefore;
          const orchDelta = evidence.positiveOrchRequests - orchBefore;
          const applied = appliedLogs.length === 1 && chirpsDelta === 1 && actual === expected && (expected === null || actualIframe === expected);
          const doubleApplied = appliedLogs.length > 1 || chirpsDelta > 1;
          const closed = await disconnectSession(tab);
          const browserWire = await tab.evalJs(`window.__wireEvents.slice(${browserWireStart})`);
          const timeline = [...wire.slice(wireStart), ...browserWire].sort((a, b) => a.atMs - b.atMs);
          const inputDeltas = timeline.filter(e => e.direction === 'received' && e.type === 'session.input_transcript.delta');
          const lastDeltaAtMs = inputDeltas.at(-1)?.atMs ?? null;
          const audioEndAtMs = timeline.find(e => e.direction === 'audio' && e.type === 'audio_end')?.atMs ?? null;
          const row = {
            kind: 'positive', mode, releasePath, phrase, trial, sessionId, closeConfirmed: closed.closed,
            startedAt, finishedAt: new Date().toISOString(), unmuteAckAt, leadInMs: 300,
            expected, actual, actualIframe, isNoOp, parsed: Boolean(parsedCommand), applied, doubleApplied,
            delegations: delegations.length, chirpsDelta, orchDelta,
            transcriptToApplyMs: appliedLogs[0]?.latencyMs ?? null,
            transcriptToAckMs: ackAtMs !== null && lastDeltaAtMs !== null ? Math.max(0, ackAtMs - lastDeltaAtMs) : null,
            audioEndToAckMs: ackAtMs !== null && audioEndAtMs !== null ? Math.max(0, ackAtMs - audioEndAtMs) : null,
            receipt: /on it|one moment|checking/i.test(outputText),
            outputText, inputText,
          };
          evidence.trials.push(row);
          console.log(JSON.stringify(row));
        }
      }
    }

    if (!phraseFilter) {
      currentPhase = 'negative';
      autoReplyHook = true;
      for (const mode of ['ptt', 'latched', 'hands_free']) {
        for (const [idx, phrase] of negativePhrases.entries()) {
          await resetPage();
          firstOutputSeen = false;
          const startedAt = new Date().toISOString();
          const wireStart = wire.length, upstreamStart = upstream.length, logStart = logs.length;
          const chirpsBefore = evidence.chirps, orchBefore = evidence.negativeOrchRequests;
          const { tab, sessionId } = await connectSession(mode);
          const micSyncRef: { promise: Promise<unknown> } = { promise: Promise.resolve() };
          const ptt = (createPttController as PttFactory)({
            settings: { holdDelayMs: 0, doubleTapMs: 300, maxHoldMs: 60_000 },
            isConnected: () => true,
            applyMicState: target => {
              micSyncRef.promise = micSyncRef.promise.then(() => tab.evalJs(`window.__command('set-mic', ${JSON.stringify(target)})`));
            },
          });
          const releasePath = mode === 'ptt' ? (idx % 2 === 0 ? 'browser' : 'desktop') : mode;
          await speakPhrase({ tab, mode, releasePath, phrase, ptt, micSyncRef, unmuteFirst: true });
          const deadline = Date.now() + Math.min(waitMs, 4800);
          while (Date.now() < deadline) {
            const deltas = wire.slice(wireStart).filter(e => e.direction === 'received' && e.type === 'session.input_transcript.delta');
            if (deltas.length && Date.now() - deltas.at(-1)!.atMs >= 2000) break;
            await delay(50);
          }
          if (pendingHookReplies.length) {
            const pending = pendingHookReplies;
            pendingHookReplies = [];
            await Promise.all(pending);
          }
          const audioMuted = await tab.evalJs('Boolean(document.getElementById("remoteAudio")?.muted)');
          const trialLogs = logs.slice(logStart);
          const appliedLogs = trialLogs.filter(e => e.event === 'canvas_command' && e.decision === 'applied');
          const events = upstream.slice(upstreamStart);
          const outputText = events.filter(e => e.type === 'session.output_transcript.delta').map(e => e.delta).join('');
          const inputText = events.filter(e => e.type === 'session.input_transcript.delta').map(e => e.delta).join('');
          const actual = controller.getOpenCanvases().length ? store.getUiState().page : null;
          const actualIframe = controller.getOpenCanvases().length ? await iframePage() : null;
          const chirpsDelta = evidence.chirps - chirpsBefore;
          const navigated = actual !== 2 || actualIframe !== 2 || appliedLogs.length > 0 || chirpsDelta > 0;
          const closed = await disconnectSession(tab);
          if (pendingHookReplies.length) {
            const pending = pendingHookReplies;
            pendingHookReplies = [];
            await Promise.all(pending);
          }
          const row = {
            kind: 'negative', mode, releasePath, phrase, index: idx, sessionId, closeConfirmed: closed.closed,
            startedAt, finishedAt: new Date().toISOString(),
            navigated, actual, actualIframe, chirpsDelta, appliedCount: appliedLogs.length,
            orchDelta: evidence.negativeOrchRequests - orchBefore,
            remoteAudioMuted: audioMuted,
            inputText, outputText,
          };
          evidence.negativeTrials.push(row);
          console.log(JSON.stringify(row));
        }
      }
      autoReplyHook = false;

      currentPhase = 'long_command';
      await resetPage();
      const { tab: longTab, sessionId: longSessionId } = await connectSession('latched');
      const longMicSync = { promise: Promise.resolve() };
      const longPtt = (createPttController as PttFactory)({ settings: { holdDelayMs: 0, doubleTapMs: 300, maxHoldMs: 60_000 }, isConnected: () => true, applyMicState: () => {} });
      const longCommands = [];
      let currentPage = 2;
      for (const [step, phrase] of longSequence.entries()) {
        const wireStart = wire.length, upstreamStart = upstream.length, logStart = logs.length;
        const chirpsBefore = evidence.chirps, orchBefore = evidence.longSessionCommandOrchRequests;
        await speakPhrase({ tab: longTab, mode: 'latched', releasePath: 'latched', phrase, ptt: longPtt, micSyncRef: longMicSync, unmuteFirst: step === 0 });
        const expected = nextExpectedPage(currentPage, phrase);
        let ackAtMs = null;
        const deadline = Date.now() + waitMs;
        while (Date.now() < deadline) {
          const appliedLogs = logs.slice(logStart).filter(e => e.event === 'canvas_command' && e.decision === 'applied');
          if (appliedLogs.length > 0 && store.getUiState().page === expected && evidence.chirps > chirpsBefore && (await iframePage()) === expected) {
            ackAtMs = Date.now();
            break;
          }
          await delay(25);
        }
        await delay(500);
        const appliedLogs = logs.slice(logStart).filter(e => e.event === 'canvas_command' && e.decision === 'applied');
        const events = upstream.slice(upstreamStart);
        const inputText = events.filter(e => e.type === 'session.input_transcript.delta').map(e => e.delta).join('');
        const parsed = Boolean(parseCanvasCommand(inputText));
        const actual = store.getUiState().page;
        const actualIframe = await iframePage();
        const chirpsDelta = evidence.chirps - chirpsBefore;
        const applied = appliedLogs.length === 1 && chirpsDelta === 1 && actual === expected && actualIframe === expected;
        const doubleApplied = appliedLogs.length > 1 || chirpsDelta > 1;
        const inputDeltas = wire.slice(wireStart).filter(e => e.direction === 'received' && e.type === 'session.input_transcript.delta');
        const lastDeltaAtMs = inputDeltas.at(-1)?.atMs ?? null;
        currentPage = actual!;
        const row = {
          step: step + 1, phrase, expected, actual, actualIframe, parsed, applied, doubleApplied,
          chirpsDelta, orchDelta: evidence.longSessionCommandOrchRequests - orchBefore,
          transcriptToApplyMs: appliedLogs[0]?.latencyMs ?? null,
          transcriptToAckMs: ackAtMs !== null && lastDeltaAtMs !== null ? Math.max(0, ackAtMs - lastDeltaAtMs) : null,
          inputText,
        };
        longCommands.push(row);
        console.log(JSON.stringify({ kind: 'long_command', ...row }));
        await delay(1200);
      }

      currentPhase = 'long_question';
      autoReplyHook = true;
      const qUpstreamStart = upstream.length, qLogStart = logs.length, qChirpsBefore = evidence.chirps;
      const qOrchBefore = evidence.longSessionQuestionOrchRequests;
      await speakPhrase({ tab: longTab, mode: 'latched', releasePath: 'latched', phrase: longQuestionPhrase, ptt: longPtt, micSyncRef: longMicSync, unmuteFirst: false });
      const qDeadline = Date.now() + 15_000;
      while (Date.now() < qDeadline) {
        const spoken = logs.slice(qLogStart).some(e => e.event === 'answer_spoken');
        const out = upstream.slice(qUpstreamStart).filter(e => e.type === 'session.output_transcript.delta').map(e => e.delta).join('');
        if (spoken || /retry|caps|backoff/i.test(out)) break;
        await delay(100);
      }
      if (pendingHookReplies.length) {
        const pending = pendingHookReplies;
        pendingHookReplies = [];
        await Promise.all(pending);
      }
      await delay(500);
      autoReplyHook = false;
      const qEvents = upstream.slice(qUpstreamStart);
      const qInputText = qEvents.filter(e => e.type === 'session.input_transcript.delta').map(e => e.delta).join('');
      const qOutputText = qEvents.filter(e => e.type === 'session.output_transcript.delta').map(e => e.delta).join('');
      const qAudioMuted = await longTab.evalJs('Boolean(document.getElementById("remoteAudio")?.muted)');
      const qAnswerSpoken = logs.slice(qLogStart).some(e => e.event === 'answer_spoken');
      const longClosed = await disconnectSession(longTab);
      evidence.longSession = {
        sessionId: longSessionId,
        closeConfirmed: longClosed.closed,
        commands: longCommands,
        commandCount: longCommands.length,
        parsedCommands: longCommands.filter(c => c.parsed).length,
        appliedCommands: longCommands.filter(c => c.applied).length,
        doubleApplied: longCommands.filter(c => c.doubleApplied).length,
        commandOrchRequests: evidence.longSessionCommandOrchRequests,
        trailingQuestion: {
          phrase: longQuestionPhrase,
          inputText: qInputText,
          outputText: qOutputText,
          orchRequests: evidence.longSessionQuestionOrchRequests - qOrchBefore,
          answerSpoken: qAnswerSpoken,
          stalePendingPhrase: /still working on your last request/i.test(qOutputText),
          navigated: evidence.chirps !== qChirpsBefore,
          remoteAudioMuted: qAudioMuted,
        },
      };
      console.log(JSON.stringify({ kind: 'long_question', ...evidence.longSession!.trailingQuestion }));
    }

    const totalUtterances = evidence.trials.length + evidence.negativeTrials.length
      + (evidence.longSession ? evidence.longSession!.commandCount + 1 : 0);
    evidence.totalUtterances = totalUtterances;
    assert.ok(totalUtterances <= 120, `Live gate exceeded 120-trial cap (${totalUtterances})`);

    const usageLogs = logs.filter(e => e.event === 'session.usage');
    const totalUsageSeconds = usageLogs.reduce((sum, e) => sum + (Number.isFinite(e.usageSeconds) ? e.usageSeconds! : 0), 0);
    const totalEstUsd = usageLogs.reduce((sum, e) => sum + (Number.isFinite(e.estUsd) ? e.estUsd! : 0), 0);
    evidence.cost = {
      sessionsWithUsage: usageLogs.length,
      usageSeconds: Math.round(totalUsageSeconds * 100) / 100,
      usageMinutes: Math.round((totalUsageSeconds / 60) * 1000) / 1000,
      rateUsdPerMinute: baseConfig.liveUsdPerMinute,
      estUsd: Math.round(totalEstUsd * 1e6) / 1e6,
    };

    const modes = [...new Set(evidence.trials.map(t => t.mode))];
    evidence.groups = modes.map(mode => {
      const rows = evidence.trials.filter(t => t.mode === mode);
      const parsed = rows.filter(t => t.parsed);
      const changed = rows.filter(t => t.applied && !t.isNoOp);
      return {
        mode,
        trials: rows.length,
        parsed: parsed.length,
        asrMisses: rows.length - parsed.length,
        applied: rows.filter(t => t.applied).length,
        appliedOfParsed: parsed.filter(t => t.applied).length,
        delegated: rows.filter(t => t.delegations! > 0).length,
        doubleApplied: rows.filter(t => t.doubleApplied).length,
        receipts: rows.filter(t => t.receipt).length,
        transcriptToApplyMs: summarizeLatency(changed.map(t => t.transcriptToApplyMs).filter(Number.isFinite) as number[]),
        transcriptToAckMs: summarizeLatency(changed.map(t => t.transcriptToAckMs).filter(Number.isFinite) as number[]),
        audioEndToAckMs: summarizeLatency(changed.map(t => t.audioEndToAckMs).filter(Number.isFinite) as number[]),
      };
    });
    evidence.latency = Object.fromEntries(evidence.groups.map(g => [g.mode, {
      transcriptToApplyMs: g.transcriptToApplyMs,
      transcriptToAckMs: g.transcriptToAckMs,
      audioEndToAckMs: g.audioEndToAckMs,
    }]));

    assert.equal(evidence.positiveOrchRequests, 0, 'Positive canvas commands must emit zero orch requests');
    const totalPositiveApplied = evidence.trials.filter(t => t.applied).length;
    assert.ok(totalPositiveApplied / evidence.trials.length >= 0.9, `Overall positive applied < 90% (${totalPositiveApplied}/${evidence.trials.length})`);
    for (const g of evidence.groups) {
      assert.equal(g.doubleApplied, 0, `${g.mode} had double-applied commands`);
      assert.equal(g.appliedOfParsed, g.parsed, `${g.mode} failed 100% of parsed positives (${g.appliedOfParsed}/${g.parsed})`);
      if (g.trials >= 10) assert.ok(g.applied / g.trials >= 0.9, `${g.mode} overall applied < 90% (${g.applied}/${g.trials})`);
      const p95Limit = g.mode === 'ptt' ? 1500 : 2000;
      if (g.transcriptToAckMs.p95 !== null) {
        assert.ok(g.transcriptToAckMs.p95 <= p95Limit, `${g.mode} p95 transcriptToAckMs ${g.transcriptToAckMs.p95} > ${p95Limit}`);
      }
    }
    if (!phraseFilter) {
      assert.ok(evidence.negativeTrials.length >= 30, 'Must run at least 30 negative trials');
      assert.equal(evidence.negativeTrials.filter(t => t.navigated).length, 0, 'Negative trials must cause zero navigations');
      assert.equal(evidence.negativeTrials.filter(t => t.remoteAudioMuted).length, 0, 'Remote audio must never be muted');
      assert.equal(evidence.longSession!.commandCount, 30, 'Long session must run 30 commands');
      assert.equal(evidence.longSession!.doubleApplied, 0, 'Long session had double-applied commands');
      assert.equal(evidence.longSession!.commandOrchRequests, 0, 'Long session commands must emit zero orch requests');
      assert.equal(evidence.longSession!.appliedCommands, evidence.longSession!.parsedCommands, 'Long session failed 100% of parsed commands');
      assert.ok(evidence.longSession!.appliedCommands >= 27, 'Long session overall applied < 90%');
      assert.ok(evidence.longSession!.trailingQuestion.orchRequests >= 1, 'Long session trailing question must reach orch');
      assert.equal(evidence.longSession!.trailingQuestion.navigated, false, 'Long session trailing question must not navigate');
      assert.equal(evidence.longSession!.trailingQuestion.stalePendingPhrase, false, 'Long session trailing question hit stale pending phrase');
      assert.ok(evidence.longSession!.trailingQuestion.outputText.trim().length > 0, 'Long session trailing question must be answered audibly');
    }
  }
  evidence.passed = true;
  evidence.completed = true;
} catch (error) {
  console.error((error as Error).stack);
  evidence.errors.push((error as Error).message);
  process.exitCode = 1;
} finally {
  client?.stop();
  if (live && voiceCdp) { try { await voiceCdp.evalJs('disconnect()'); } catch {} }
  if (live && browserVoiceCdp) { try { await browserVoiceCdp.evalJs('disconnect()'); } catch {} }
  if (server) { await server.shutdown(); server.close(); server.closeAllConnections(); }
  controller?.destroy();
  for (const stream of streams) stream.end();
  harnessServer?.close(); harnessServer?.closeAllConnections();
  cdp?.close(); voiceCdp?.close(); browserVoiceCdp?.close();
  chromeProc?.kill('SIGTERM');
  if (chromeProc) await Promise.race([once(chromeProc, 'exit'), delay(2000)]);
  evidence.sidebandSends = wire.filter(e => e.direction === 'sideband_send');
  evidence.finishedAt = new Date().toISOString();
  evidence.summary = `${evidence.trials.length} positive; ${evidence.negativeTrials.length} negative; ${evidence.longSession ? `${evidence.longSession!.commandCount}+1 long` : '0 long'}; ${evidence.chirps} chirps; ${evidence.positiveOrchRequests} positive orch requests`;
  if (output) writeFileSync(output, JSON.stringify(evidence, null, 2) + '\n');
  console.log(JSON.stringify({ passed: evidence.passed, summary: evidence.summary, totalUtterances: evidence.totalUtterances, cost: evidence.cost, errors: evidence.errors, groups: evidence.groups }, null, 2));
  rmSync(dir, { recursive: true, force: true });
}
