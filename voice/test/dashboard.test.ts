import type { FSWatcher } from 'node:fs';
import type { AddressInfo } from 'node:net';
import type { TestContext } from 'node:test';
import type { CreateAppServerOptions, ServerLogEntry } from '../src/server.ts';
import type { NumericSettingKey } from '../src/settings-schema.ts';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { test } from 'node:test';
import { loadConfig } from '../src/config.ts';
import { DashboardAssets } from '../src/dashboard-assets.ts';
import { createAppServer } from '../src/server.ts';
import { DEFAULT_SETTINGS, SETTINGS_RANGES } from '../src/settings-schema.ts';

type TodoitExec = (bin: string, args: readonly string[], options: Record<string, unknown>, callback: (error: NodeJS.ErrnoException | null, stdout: string, stderr: string) => void) => unknown;

interface ApiResponse {
  status: number | undefined;
  headers: http.IncomingHttpHeaders;
  text: string;
  body: Record<string, unknown> & {
    entries?: Record<string, unknown>[];
    rows?: Record<string, unknown>[];
    hash?: string;
    error?: string;
  };
}

interface MockElement {
  tagName: string;
  textContent: string;
  children: MockElement[];
  listeners: Record<string, () => void>;
  style: Record<string, string>;
  disabled: boolean;
  parentNode: MockElement | null;
  replaceCount: number;
  className?: string;
  content?: string;
  open?: boolean;
  hidden?: boolean;
  value?: string;
  min?: string;
  max?: string;
  step?: string;
  type?: string;
  checked?: boolean;
  id?: string;
  [key: string]: unknown;
  append(...children: MockElement[]): void;
  insertBefore(node: MockElement, ref: MockElement | null): MockElement;
  remove(): void;
  replaceChildren(...children: MockElement[]): void;
  addEventListener(type: string, fn: () => void): void;
  setAttribute(name: string, value: string): void;
  readonly childElementCount: number;
  play(): Promise<void>;
  pause(): void;
}

interface DesktopBridgeMock {
  reportState: () => void;
  onCommand: (fn: (cmd: string) => void) => void;
  getCapabilities: () => Promise<Record<string, unknown>>;
  getAppearance?: () => Promise<{ translucency: number }>;
  onAppearance?: (cb: (appearance: unknown) => void) => void;
}

const fakeKey = 'fake-dashboard-api-key', fakeToken = 'fake-dashboard-hook-token';
const secretPath = '/fake/private/configuration';
async function apiFixture(t: TestContext, { entries = [], now = Date.now, env = {}, execImpl, dashboardAssets }: {
  entries?: Record<string, unknown>[];
  now?: () => number;
  env?: NodeJS.ProcessEnv;
  execImpl?: TodoitExec | typeof execFile;
  dashboardAssets?: DashboardAssets;
} = {}) {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'voice-dashboard-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  writeFileSync(path.join(stateDir, 'hook-token'), fakeToken, { mode: 0o600 });
  writeFileSync(path.join(stateDir, 'inbox.jsonl'), entries.map(entry => JSON.stringify({ op: 'create', ...entry }) + '\n').join(''), { mode: 0o600 });
  const calls: { bin: string; args: readonly string[]; options: Record<string, unknown> }[] = [], logs: ServerLogEntry[] = [];
  const config = loadConfig({ VOICE_MODE: 'client', VOICE_SETTINGS_PATH: path.join(stateDir, 'settings.json'), VOICE_STATE_DIR: stateDir, PORT: '0',
    TAILSCALE_HOST: 'voice.example.test', ALLOWED_TAILSCALE_LOGIN: 'owner@example.com',
    VOICE_TODOIT_BIN: secretPath + '/todoit with spaces', ...env });
  const todoitExecFileImpl: TodoitExec = (bin, args, options, callback) => {
    calls.push({ bin, args, options });
    if (execImpl) (execImpl as TodoitExec)(bin, args, options, callback);
    else callback(null, '[]', '');
  };
  const server = createAppServer({ readManagedTerminalsImpl: async () => [], config, apiKey: fakeKey, now, log: entry => logs.push(entry),
    dashboardAssets,
    transport: { send: async () => ({ status: 'busy' }), close: () => {} },
    todoitExecFileImpl,
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { await server.shutdown(); await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const get = (route: string, headers: http.OutgoingHttpHeaders = {}, method = 'GET') => new Promise<ApiResponse>((resolve, reject) => {
    const req = http.request(`${url}${route}`, { method, headers }, res => {
      let text = ''; res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text,
        body: res.headers['content-type']?.includes('json') ? JSON.parse(text) : null }));
    }); req.on('error', reject); req.end();
  });
  return { server, get, calls, logs, config, stateDir, url };
}

test('inbox API returns only 24-hour public entries, all states, newest first, and answered replies', async t => {
  const time = Date.now(), states = ['pending', 'delivered', 'acked', 'answered', 'withdrawn', 'expired'];
  const entries: Record<string, unknown>[] = states.map((state, i) => ({ id: `fake-${i}`, seq: i + 1, createdAtMs: time - (6 - i) * 1000,
    state, transcript: `Request ${i}`, replyText: state === 'answered' ? 'Public answer.' : 'Hidden until answered',
    hookToken: fakeToken, apiKey: fakeKey, internalPath: secretPath, orchSessionId: 'private-session' }));
  entries.unshift({ id: 'old', seq: 0, createdAtMs: time - 86_400_000, state: 'answered', transcript: 'Old private text' });
  const f = await apiFixture(t, { entries, now: () => time });
  const response = await f.get('/api/inbox');
  assert.equal(response.status, 200); assert.equal(response.headers['cache-control'], 'no-store');
  assert.deepEqual(response.body.entries!.map(entry => entry.state), [...states].reverse());
  for (const entry of response.body.entries!) {
    assert.deepEqual(Object.keys(entry).sort(), ['id', 'kind', 'sessionId', 'createdAtMs', 'escalated', 'escalationSentAtMs', 'transcript', 'state', 'replyText', 'replySpoken', 'replyState'].sort());
    assert.equal(entry.kind, 'voice');
    assert.equal(entry.replyText, entry.state === 'answered' ? 'Public answer.' : null);
    assert.equal(entry.replySpoken, entry.state === 'answered' ? false : null);
    assert.equal(entry.sessionId, null); assert.equal(entry.escalated, false); assert.equal(entry.escalationSentAtMs, null);
  }
  for (const hidden of [fakeToken, fakeKey, secretPath, 'private-session', 'Old private text', 'Hidden until answered']) {
    assert.ok(!response.text.includes(hidden)); assert.ok(!JSON.stringify(f.logs).includes(hidden));
  }
});

test('inbox GET derives stale pending expiry without writing to the inbox', async t => {
  let time = 1000;
  const f = await apiFixture(t, { entries: [{ id: 'fake-1', seq: 1, state: 'pending', createdAtMs: time, transcript: 'Public request' }], now: () => time });
  const file = path.join(f.stateDir, 'inbox.jsonl'), before = readFileSync(file, 'utf8');
  time += 900_000;
  assert.equal((await f.get('/api/inbox')).body.entries![0].state, 'expired');
  assert.equal(readFileSync(file, 'utf8'), before);
});

for (const route of ['/api/inbox', '/api/todoit']) {
  test(`${route} shares loopback/Host/Tailscale auth and rejects writes`, async t => {
    const f = await apiFixture(t, { env: { ALLOW_TAILSCALE: '1' } });
    for (const headers of [{ Host: 'untrusted.example.test' }, { 'X-Forwarded-For': '192.0.2.1' },
      { Host: 'voice.example.test', 'Tailscale-User-Login': 'wrong@example.com' },
      { Host: 'untrusted.example.test', Authorization: `Bearer ${fakeToken}` }] as http.OutgoingHttpHeaders[]) {
      assert.equal((await f.get(route, headers)).status, 403);
    }
    assert.equal(f.calls.length, 0);
    assert.equal((await f.get(route, { Host: 'voice.example.test', 'Tailscale-User-Login': 'owner@example.com' })).status, 200);
    const denied = await apiFixture(t);
    assert.equal((await denied.get(route, { Host: 'voice.example.test', 'Tailscale-User-Login': 'owner@example.com' })).status, 403);
    const response = await f.get(route, { Origin: f.url }, 'POST');
    assert.equal(response.status, 405); assert.equal(response.headers.allow, 'GET');
  });
}

test('Todoit API executes exactly the configured Mini CLI query with no shell and projects the top ten rows', async t => {
  const raw = Array.from({ length: 12 }, (_, i) => ({ title: `Task ${i}`, priority: i + 1,
    due: '2026-12-03 12:00', when: 'tomorrow 12:00', urgency: i ? 'later' : 'overdue',
    hookToken: fakeToken, apiKey: fakeKey, internalPath: secretPath, description: 'private details', url: 'https://private.example.test' }));
  const f = await apiFixture(t, { execImpl: ((_bin, _args, _options, callback) => callback(null, JSON.stringify(raw), fakeToken)) as TodoitExec });
  const response = await f.get('/api/todoit?limit=999&command=delete');
  assert.equal(response.status, 200); assert.equal(response.headers['cache-control'], 'no-store');
  assert.equal(response.body.rows!.length, 10); assert.equal(response.body.rows![0].title, 'Task 0');
  assert.deepEqual(Object.keys(response.body.rows![0]), ['title', 'priority', 'due', 'when', 'urgency']);
  const call = f.calls[0]; assert.equal(call.bin, f.config.todoitBin);
  assert.deepEqual(call.args, ['api', 'queue', '{"limit":10}']);
  assert.equal(call.options.shell, false); assert.equal(call.options.timeout, 5000);
  assert.equal(call.options.encoding, 'utf8'); assert.equal(call.options.maxBuffer, 256 * 1024);
  for (const value of [fakeToken, fakeKey, secretPath, 'private details', 'private.example.test']) {
    assert.ok(!response.text.includes(value)); assert.ok(!JSON.stringify(f.logs).includes(value));
  }
});

for (const [name, error, stdout, status] of [
  ['failure', Object.assign(new Error(secretPath + fakeToken), { code: 'ENOENT' }), '', 503],
  ['timeout', Object.assign(new Error(secretPath + fakeToken), { killed: true, code: 'ETIMEDOUT' }), '', 504],
  ['malformed JSON', null, fakeToken, 502],
  ['wrong output shape', null, JSON.stringify({ privatePath: secretPath }), 502],
  ['invalid title shape', null, '[{"title":{"private":"secret"}}]', 502],
] as [string, NodeJS.ErrnoException | null, string, number][]) {
  test(`Todoit ${name} returns a fixed error without secrets or paths`, async t => {
    const f = await apiFixture(t, { execImpl: ((_bin, _args, _options, callback) => callback(error, stdout, fakeToken + secretPath)) as TodoitExec });
    const response = await f.get('/api/todoit'); assert.equal(response.status, status);
    assert.deepEqual(Object.keys(response.body), ['error']);
    for (const value of [fakeToken, fakeKey, secretPath]) {
      assert.ok(!response.text.includes(value)); assert.ok(!JSON.stringify(f.logs).includes(value));
    }
  });
}

test('configuration selects the Todoit binary and validates its timeout', () => {
  const config = loadConfig({ VOICE_TODOIT_BIN: '/fake/queue tool', VOICE_TODOIT_TIMEOUT_MS: '40' });
  assert.equal(config.todoitBin, '/fake/queue tool'); assert.equal(config.todoitTimeoutMs, 40);
  for (const value of ['0', '-1', 'oops', '1.5']) assert.throws(() => loadConfig({ VOICE_TODOIT_TIMEOUT_MS: value }));
});

const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const script = html.match(/<script>([\s\S]*?)<\/script>/)![1];
async function browserFixture({ phone = false, desktop = false, initialVersion = null, EventSourceImpl }: {
  phone?: boolean;
  desktop?: boolean | DesktopBridgeMock;
  initialVersion?: string | null;
  EventSourceImpl?: unknown;
} = {}) {
  class Element implements MockElement {
    tagName: string;
    textContent = '';
    children: MockElement[] = [];
    listeners: Record<string, () => void> = {};
    style: Record<string, string> = {};
    disabled = false;
    parentNode: MockElement | null = null;
    replaceCount = 0;
    [key: string]: unknown;
    constructor(tag = 'div') { this.tagName = tag; }
    set innerHTML(_value: string) { throw new Error('HTML interpolation is forbidden'); }
    append(...children: MockElement[]) {
      for (const child of children) {
        if (child.parentNode) child.remove();
        child.parentNode = this;
        this.children.push(child);
      }
    }
    insertBefore(node: MockElement, ref: MockElement | null) {
      if (node.parentNode) node.remove();
      node.parentNode = this;
      const idx = ref ? this.children.indexOf(ref) : -1;
      if (idx >= 0) this.children.splice(idx, 0, node);
      else this.children.push(node);
      return node;
    }
    remove() {
      const idx = this.parentNode?.children.indexOf(this) ?? -1;
      if (idx >= 0) this.parentNode!.children.splice(idx, 1);
      this.parentNode = null;
    }
    replaceChildren(...children: MockElement[]) {
      this.replaceCount++;
      for (const child of this.children) child.parentNode = null;
      this.children = [];
      this.append(...children);
    }
    addEventListener(type: string, fn: () => void) { this.listeners[type] = fn; }
    setAttribute(name: string, value: string) { this[name] = value; }
    get childElementCount() { return this.children.length; }
    play() { return Promise.resolve(); } pause() {}
  }
  const elements = new Map<string, MockElement>(), intervals: { fn: () => void; ms: number }[] = [], timers = new Map<number, { fn: () => void; ms: number }>(), listeners: Record<string, () => void> = {}, calls: string[] = [], styles = new Map<string, string>();
  let nextTimer = 0, reloads = 0;
  const get = (id: string) => { if (!elements.has(id)) elements.set(id, new Element()); return elements.get(id)!; };
  if (initialVersion) get('dashboardVersion').content = initialVersion;
  let mediaListener!: (event: { matches: boolean }) => void;
  const classes = new Set<string>();
  const documentElement = {
    dataset: {} as Record<string, string>,
    classList: { add: (cls: string) => classes.add(cls), contains: (cls: string) => classes.has(cls) },
    style: { setProperty: (name: string, value: string) => styles.set(name, value), getPropertyValue: (name: string) => styles.get(name) || '' },
  };
  const desktopBridge = desktop === true
    ? { reportState: () => {}, onCommand: () => {}, getCapabilities: async () => ({}) }
    : desktop || undefined;
  const context = vm.createContext({ document: { documentElement, hidden: false, getElementById: get, createElement: (tag: string) => new Element(tag) },
    window: { consoleVoiceDesktop: desktopBridge, location: { reload: () => { reloads++; } },
      addEventListener: (name: string, fn: () => void) => { listeners[name] = fn; },
      matchMedia: () => ({ matches: phone, addEventListener: (_name: string, fn: (event: { matches: boolean }) => void) => { mediaListener = fn; } }) },
    EventSource: EventSourceImpl,
    fetch: async (url: string) => { calls.push(url); return new Response(JSON.stringify(url === '/api/inbox' ? { entries: [] }
      : url === '/api/todoit' ? { rows: [] } : url === '/api/settings'
        ? { values: DEFAULT_SETTINGS, defaults: DEFAULT_SETTINGS, ranges: SETTINGS_RANGES } : { mode: 'client' })); },
    navigator: {}, AbortSignal, AbortController, performance: { now: () => 0 },
    setTimeout: (fn: () => void, ms: number) => { timers.set(++nextTimer, { fn, ms }); return nextTimer; },
    clearTimeout: (id: number) => { timers.delete(id); },
    setInterval: (fn: () => void, ms: number) => { intervals.push({ fn, ms }); return intervals.length; }, clearInterval: () => {},
  });
  vm.runInContext(script, context); await new Promise(setImmediate);
  const runTimers = () => { for (const [id, timer] of [...timers.entries()]) { timers.delete(id); timer.fn(); } };
  return { get, context, intervals, timers, runTimers, listeners, calls, styles,
    get reloads() { return reloads; },
    resize: (matches: boolean) => mediaListener({ matches }) };
}
const text = (element: MockElement): string => element.textContent + element.children.map(text).join(' ');

test('inbox renders time, all state pills, unanswered-first previews, and only answered replies as text', async () => {
  const b = await browserFixture();
  const states = ['pending', 'delivered', 'acked', 'answered', 'withdrawn', 'expired'];
  b.context.renderInbox(states.map((state, i) => ({ createdAtMs: 1000 + i, state,
    transcript: '<img onerror="fake"> ' + 'long '.repeat(50), replyText: 'Reply <script>fake</script>' })));
  const rows = b.get('voiceInbox').children; assert.equal(rows.length, 6);
  const orderedStates = ['acked', 'delivered', 'pending', 'expired', 'withdrawn', 'answered'];
  for (const [i, row] of rows.entries()) {
    assert.equal(row.children[0].children[0].tagName, 'time');
    assert.equal(row.children[0].children[1].textContent, orderedStates[i]);
    assert.equal(row.children[0].children[1].className, `state-pill state-${orderedStates[i]}`);
    assert.ok(row.children[1].textContent.length <= 150); assert.ok(row.children[1].textContent.includes('<img'));
    assert.equal(row.children.length, orderedStates[i] === 'answered' ? 3 : 2);
  }
  assert.ok(text(rows[5]).includes('Reply <script>fake</script>'));
});

test('inbox groups unanswered requests first, sorts each group newest first, and moves answered rows in place', async () => {
  const b = await browserFixture();
  const entries = [
    { id: 'answered', state: 'answered', createdAtMs: 9000 },
    { id: 'pending-old', state: 'pending', createdAtMs: 1000 },
    { id: 'withdrawn', state: 'withdrawn', createdAtMs: 7000 },
    { id: 'delivered', state: 'delivered', createdAtMs: 3000 },
    { id: 'expired', state: 'expired', createdAtMs: 8000 },
    { id: 'acked', state: 'acked', createdAtMs: 2000 },
    { id: 'pending-new', state: 'pending', createdAtMs: 4000 },
  ].map(entry => ({ ...entry, transcript: entry.id }));
  const originalOrder = entries.map(entry => entry.id);
  b.context.renderInbox(entries);
  const rows = () => b.get('voiceInbox').children;
  const order = () => rows().map(row => row.children[1].textContent);
  assert.deepEqual(order(), ['pending-new', 'delivered', 'acked', 'pending-old', 'answered', 'expired', 'withdrawn']);
  assert.deepEqual(entries.map(entry => entry.id), originalOrder);
  const deliveredRow = rows()[1];
  b.context.renderInbox(entries.map(entry => entry.id === 'delivered' ? { ...entry, state: 'answered', replyText: 'Done.' } : entry));
  assert.deepEqual(order(), ['pending-new', 'acked', 'pending-old', 'answered', 'expired', 'withdrawn', 'delivered']);
  assert.equal(rows().at(-1), deliveredRow);
  assert.equal(deliveredRow.children[2].textContent, 'Done.');
});

test('inbox renders an unread pill for answered entries with replySpoken false and removes it once spoken', async () => {
  const b = await browserFixture();
  b.context.renderInbox([
    { id: 'v-unread', createdAtMs: 2000, state: 'answered', transcript: 'Unread Q', replyText: 'Unread A.', replySpoken: false, replyState: 'queued' },
    { id: 'v-spoken', createdAtMs: 1000, state: 'answered', transcript: 'Spoken Q', replyText: 'Spoken A.', replySpoken: true, replyState: 'spoken' },
  ]);
  const rows = () => b.get('voiceInbox').children;
  assert.equal(rows()[0].children[0].children.length, 3);
  assert.equal(rows()[0].children[0].children[2].className, 'state-pill state-unread');
  assert.equal(rows()[0].children[0].children[2].textContent, 'unread');
  assert.equal(rows()[1].children[0].children.length, 2);

  const rowRef = rows()[0];
  b.context.renderInbox([
    { id: 'v-unread', createdAtMs: 2000, state: 'answered', transcript: 'Unread Q', replyText: 'Unread A.', replySpoken: true, replyState: 'spoken' },
    { id: 'v-spoken', createdAtMs: 1000, state: 'answered', transcript: 'Spoken Q', replyText: 'Spoken A.', replySpoken: true, replyState: 'spoken' },
  ]);
  assert.equal(rows()[0], rowRef);
  assert.equal(rows()[0].children[0].children.length, 2);
});

test('Todoit renders ten rows, priority and due/when, urgency, and highlighted decide/awaiting titles without HTML', async () => {
  const b = await browserFixture();
  const titles = ['decide: choose a path', 'Awaiting: response', '<img onerror="fake">', 'Review awaiting feedback'];
  b.context.renderTodoit(Array.from({ length: 12 }, (_, i) => ({ title: titles[i] || `Task ${i}`,
    priority: i ? null : 1, when: i ? null : 'today 12:00', due: '2026-12-03 12:00', urgency: i ? 'later' : 'overdue' })));
  const rows = b.get('todoitQueue').children; assert.equal(rows.length, 10);
  assert.equal(rows[0].className, 'queue-row attention'); assert.equal(rows[1].className, 'queue-row attention');
  assert.equal(rows[3].className, 'queue-row'); assert.ok(text(rows[2]).includes('<img onerror="fake">'));
  assert.ok(text(rows[0]).includes('#1 · today 12:00')); assert.ok(text(rows[1]).includes('Unranked · 2026-12-03 12:00'));
  assert.equal(rows[0].children[0].children[1].className, 'state-pill urgency-overdue');
});

test('panels have empty/error states and recover on refresh without showing raw server errors', async () => {
  const b = await browserFixture();
  assert.match(b.get('inboxStatus').textContent, /No voice requests/); assert.match(b.get('todoitStatus').textContent, /empty/);
  b.context.fetch = async () => new Response(secretPath + fakeToken, { status: 503 });
  await b.context.loadInbox(); await b.context.loadTodoit();
  for (const id of ['inboxStatus', 'todoitStatus']) { assert.match(b.get(id).textContent, /unavailable/); assert.ok(!b.get(id).textContent.includes(secretPath)); }
  b.context.fetch = async () => new Response('{"rows":[{"title":"Recovered","priority":null,"urgency":"later"}]}');
  await b.context.loadTodoit(); assert.ok(text(b.get('todoitQueue')).includes('Recovered'));
  assert.equal(b.get('refreshTodoit').disabled, false);
});

test('inbox shares the one-second status cadence; Todoit refreshes every sixty seconds; phones collapse both panels', async () => {
  const b = await browserFixture({ phone: true });
  assert.equal(b.get('inboxPanel').open, false); assert.equal(b.get('todoitPanel').open, false);
  b.resize(false); assert.equal(b.get('inboxPanel').open, true); assert.equal(b.get('todoitPanel').open, true);
  const count = (route: string) => b.calls.filter(url => url === route).length;
  const inboxBefore = count('/api/inbox'), todoitBefore = count('/api/todoit');
  b.intervals.find(timer => timer.ms === 1000)!.fn(); await new Promise(setImmediate);
  assert.equal(count('/api/inbox'), inboxBefore + 1); assert.equal(count('/api/todoit'), todoitBefore);
  b.intervals.find(timer => timer.ms === 60000)!.fn(); await new Promise(setImmediate);
  assert.equal(count('/api/todoit'), todoitBefore + 1);
  b.context.document.hidden = true;
  for (const timer of b.intervals) timer.fn(); await new Promise(setImmediate);
  assert.equal(count('/api/todoit'), todoitBefore + 1);
});

test('a real slow fake Todoit executable is killed at the configured timeout', async t => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'fake-todoit-timeout-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const binary = path.join(directory, 'todoit mock');
  writeFileSync(binary, `#!${process.execPath}\nsetInterval(() => {}, 1000);\n`, { mode: 0o700 });
  const f = await apiFixture(t, { env: { VOICE_TODOIT_BIN: binary, VOICE_TODOIT_TIMEOUT_MS: '40' }, execImpl: execFile });
  const response = await f.get('/api/todoit');
  assert.equal(response.status, 504); assert.deepEqual(response.body, { error: 'Todoit queue timed out' });
  assert.ok(!response.text.includes(binary));
});

test('browser uses the design backdrop and Electron makes both root and body transparent', async () => {
  const browser = await browserFixture(), desktop = await browserFixture({ desktop: true });
  assert.equal(browser.context.document.documentElement.dataset.desktop, 'false');
  assert.equal(browser.context.document.documentElement.classList.contains('desktop-shell'), false);
  assert.equal(desktop.context.document.documentElement.dataset.desktop, 'true');
  assert.equal(desktop.context.document.documentElement.classList.contains('desktop-shell'), true);
});

test('background inbox polls never flash refresh disabled and diff rows in place without replacing nodes', async () => {
  const b = await browserFixture();
  const refresh = b.get('refreshInbox');
  const disabledWrites: boolean[] = [];
  let disabledValue = refresh.disabled;
  Object.defineProperty(refresh, 'disabled', {
    get: () => disabledValue,
    set: (value: boolean) => { disabledValue = value; disabledWrites.push(value); },
    configurable: true,
  });
  let entries: { id: string; createdAtMs: number; state: string; transcript: string; replyText: string | null }[] = [{ id: 'v-1', createdAtMs: 1000, state: 'pending', transcript: 'First question', replyText: null }];
  let releaseFetch!: () => void;
  b.context.fetch = () => new Promise(resolve => {
    releaseFetch = () => resolve(new Response(JSON.stringify({ entries })));
  });
  const poll1 = b.context.loadInbox();
  assert.deepEqual(disabledWrites, []);
  releaseFetch(); await poll1;
  assert.deepEqual(disabledWrites, []);
  const list = b.get('voiceInbox');
  assert.equal(list.replaceCount, 0);
  const firstRow = list.children[0];
  assert.equal(firstRow.children[0].children[1].textContent, 'pending');
  const poll2 = b.context.loadInbox();
  releaseFetch(); await poll2;
  assert.equal(list.children[0], firstRow);
  assert.equal(list.replaceCount, 0);
  entries = [
    { id: 'v-2', createdAtMs: 2000, state: 'pending', transcript: 'Second question', replyText: null },
    { id: 'v-1', createdAtMs: 1000, state: 'answered', transcript: 'First question', replyText: 'First answer.' },
  ];
  const poll3 = b.context.loadInbox();
  releaseFetch(); await poll3;
  assert.equal(list.children.length, 2);
  assert.equal(list.children[1], firstRow);
  assert.equal(firstRow.children[0].children[1].textContent, 'answered');
  assert.equal(firstRow.children[2].textContent, 'First answer.');
  assert.equal(list.replaceCount, 0);
  assert.deepEqual(disabledWrites, []);
  const manual = b.context.loadInbox({ manual: true });
  assert.deepEqual(disabledWrites, [true]);
  releaseFetch(); await manual;
  assert.deepEqual(disabledWrites, [true, false]);
});

test('translucency CSS variables use a more translucent default and update from desktop appearance bridge', async () => {
  let onAppearance!: (appearance: unknown) => void;
  const b = await browserFixture({ desktop: {
    reportState: () => {}, onCommand: () => {}, getCapabilities: async () => ({}),
    getAppearance: async () => ({ translucency: 0.7 }),
    onAppearance: cb => { onAppearance = cb; },
  } });
  const atDefault = Number(b.styles.get('--panel-alpha'));
  assert.ok(atDefault > 0 && atDefault < 0.08);
  assert.equal(Number(b.styles.get('--backdrop-alpha')), 0.92 * (1 - 0.7));
  onAppearance({ translucency: -5 });
  const opaquePanel = Number(b.styles.get('--panel-alpha'));
  const opaqueBackdrop = Number(b.styles.get('--backdrop-alpha'));
  assert.ok(opaquePanel > atDefault);
  assert.ok(opaqueBackdrop > 0.8);
  onAppearance({ translucency: 2 });
  assert.ok(Number(b.styles.get('--panel-alpha')) < atDefault);
  assert.equal(b.styles.get('--backdrop-alpha'), '0');
  const before = b.styles.get('--panel-alpha');
  for (const bad of [null, undefined, {}, { translucency: NaN }, { translucency: Infinity }, { translucency: -Infinity }, { translucency: '0.5' }]) {
    onAppearance(bad);
  }
  assert.equal(b.styles.get('--panel-alpha'), before);
});

test('every translucency layer decreases smoothly and reaches zero only at 100%', async () => {
  let onAppearance!: (appearance: unknown) => void;
  const b = await browserFixture({ desktop: {
    reportState: () => {}, onCommand: () => {}, getCapabilities: async () => ({}),
    getAppearance: async () => ({ translucency: 0 }),
    onAppearance: cb => { onAppearance = cb; },
  } });
  const atZero = {
    '--backdrop-alpha': 0.92, '--panel-alpha': 0.18, '--assistant-alpha': 0.30,
    '--control-alpha': 0.22, '--highlight-alpha': 0.20, '--border-alpha': 0.44,
    '--border-soft-alpha': 0.25, '--border-strong-alpha': 0.54,
    '--tint-alpha': 1, '--panel-blur': 6,
  };
  assert.deepEqual([...b.styles.keys()].sort(), Object.keys(atZero).sort());
  let previous: Record<string, number> | undefined;
  for (const t of [0, 0.5, 0.8, 0.9, 0.95, 0.99, 0.999, 1 - Number.EPSILON, 1]) {
    onAppearance({ translucency: t });
    const current: Record<string, number> = {};
    for (const [name, initial] of Object.entries(atZero)) {
      const value = Number.parseFloat(b.styles.get(name)!);
      current[name] = value;
      assert.equal(value, initial * (1 - t), `${name} must fade linearly at ${t}`);
      if (t < 1) assert.ok(value > 0, `${name} must stay nonzero at ${t}`);
      else assert.equal(value, 0, `${name} must be transparent at 100%`);
      if (previous) assert.ok(value < previous[name], `${name} must strictly decrease at ${t}`);
    }
    assert.match(b.styles.get('--panel-blur')!, /px$/);
    previous = current;
  }
});

test('asset version and SSE endpoints enforce client auth, debounce bursts, survive atomic rename, and clean up watchers', async t => {
  const assetDir = mkdtempSync(path.join(os.tmpdir(), 'voice-assets-'));
  t.after(() => rmSync(assetDir, { recursive: true, force: true }));
  const page = path.join(assetDir, 'index.html');
  writeFileSync(page, '<html><head></head><body>v1</body></html>');
  let watchers = 0, closedWatchers = 0, fireWatch!: (name: string) => void, resolveWatcherClosed!: () => void;
  const watcherClosed = new Promise<void>(resolve => { resolveWatcherClosed = resolve; });
  let nextTimerId = 0, clearedTimers = 0;
  const fakeTimers = new Map<number, { fn: () => void; ms: number }>();
  const flushDebounceTimers = () => {
    for (const [id, timer] of [...fakeTimers.entries()]) {
      fakeTimers.delete(id);
      timer.fn();
    }
  };
  const assets = new DashboardAssets({ file: page, debounceMs: 25, heartbeatMs: 60_000,
    setTimer: (fn, ms) => {
      const id = ++nextTimerId;
      fakeTimers.set(id, { fn, ms });
      return id;
    },
    clearTimer: id => {
      if (typeof id === 'number' && fakeTimers.delete(id)) clearedTimers++;
    },
    watchImpl: ((_dir: unknown, _opts: unknown, cb: (eventType: string, filename: string) => void) => {
      watchers++;
      const emitter = Object.assign(new EventEmitter(), {
        close: () => { closedWatchers++; resolveWatcherClosed(); },
      });
      fireWatch = name => cb('rename', name);
      return emitter as unknown as FSWatcher;
    }) as unknown as typeof import('node:fs').watch });
  const f = await apiFixture(t, { env: { ALLOW_TAILSCALE: '1' }, dashboardAssets: assets });
  for (const route of ['/api/assets/version', '/api/assets/events']) {
    assert.equal((await f.get(route, { Host: 'evil.example.test' })).status, 403);
    assert.equal((await f.get(route, { Host: 'voice.example.test', 'Tailscale-User-Login': 'wrong@example.com' })).status, 403);
    const post = await f.get(route, { Origin: f.url }, 'POST');
    assert.equal(post.status, 405); assert.equal(post.headers.allow, 'GET');
  }
  assert.equal(watchers, 0);
  const ver1 = await f.get('/api/assets/version');
  assert.equal(ver1.status, 200);
  assert.match(ver1.body.hash!, /^[a-f0-9]{64}$/);
  const served = await f.get('/');
  assert.equal(served.status, 200);
  assert.ok(served.text.includes(`<meta id="dashboardVersion" name="console-voice-version" content="${ver1.body.hash}">`));
  const events: string[] = [];
  const sseBus = new EventEmitter();
  const waitForEvents = (count: number) => {
    if (events.length >= count) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const onEvent = () => {
        if (events.length >= count) {
          clearTimeout(deadline);
          sseBus.off('event', onEvent);
          resolve();
        }
      };
      const deadline = setTimeout(() => {
        sseBus.off('event', onEvent);
        reject(new Error(`Timed out waiting for ${count} SSE events`));
      }, 2000);
      sseBus.on('event', onEvent);
    });
  };
  const sse = await new Promise<{ req: http.ClientRequest; res: http.IncomingMessage }>((resolve, reject) => {
    const req = http.request(`${f.url}/api/assets/events`, {
      headers: { Host: 'voice.example.test', 'Tailscale-User-Login': 'owner@example.com' },
    }, res => {
      let buf = '';
      res.on('data', chunk => {
        buf += chunk.toString('utf8');
        while (buf.includes('\n\n')) {
          const idx = buf.indexOf('\n\n');
          const block = buf.slice(0, idx); buf = buf.slice(idx + 2);
          const dataLine = block.split('\n').find(line => line.startsWith('data: '));
          if (dataLine) {
            events.push(JSON.parse(dataLine.slice(6)).hash);
            sseBus.emit('event');
          }
        }
      });
      resolve({ req, res });
    });
    req.on('error', reject); req.end();
  });
  await waitForEvents(1);
  assert.equal(events[0], ver1.body.hash);
  assert.equal(watchers, 1);
  const tmp = path.join(assetDir, 'index.html.tmp');
  writeFileSync(page, '<html><head></head><body>v2</body></html>'); fireWatch('index.html');
  assert.equal(fakeTimers.size, 1);
  assert.equal([...fakeTimers.values()][0].ms, 25);
  assert.equal(clearedTimers, 0);
  writeFileSync(tmp, '<html><head></head><body>v3</body></html>'); renameSync(tmp, page); fireWatch('index.html');
  assert.equal(fakeTimers.size, 1);
  assert.equal(clearedTimers, 1);
  fireWatch('other.txt');
  assert.equal(fakeTimers.size, 1);
  assert.equal(clearedTimers, 1);
  assert.equal(events.length, 1);
  flushDebounceTimers();
  await waitForEvents(2);
  assert.equal(fakeTimers.size, 0);
  const ver3 = await f.get('/api/assets/version');
  assert.equal(events[1], ver3.body.hash);
  assert.notEqual(ver3.body.hash, ver1.body.hash);
  fireWatch('index.html');
  assert.equal(fakeTimers.size, 1);
  flushDebounceTimers();
  assert.equal(fakeTimers.size, 0);
  writeFileSync(page, '<html><head></head><body>v4</body></html>'); fireWatch('index.html');
  flushDebounceTimers();
  await waitForEvents(3);
  const ver4 = await f.get('/api/assets/version');
  assert.deepEqual(events, [ver1.body.hash, ver3.body.hash, ver4.body.hash]);
  fireWatch('index.html');
  assert.equal(fakeTimers.size, 1);
  sse.req.destroy();
  await watcherClosed;
  assert.equal(closedWatchers, 1);
  assert.equal(fakeTimers.size, 0);
});

test('hot reload reloads when idle, never reloads mid-call, and reloads right after disconnect', async () => {
  const hashA = 'a'.repeat(64), hashB = 'b'.repeat(64);
  const sources: FakeEventSource[] = [];
  class FakeEventSource {
    url: string;
    listeners: Record<string, (event: { data: string }) => void>;
    closed: boolean;
    onerror?: () => void;
    constructor(url: string) { this.url = url; this.listeners = {}; this.closed = false; sources.push(this); }
    addEventListener(type: string, fn: (event: { data: string }) => void) { this.listeners[type] = fn; }
    close() { this.closed = true; }
    emit(hash: string) { this.listeners.version?.({ data: JSON.stringify({ hash }) }); }
  }
  const idle = await browserFixture({ initialVersion: hashA, EventSourceImpl: FakeEventSource });
  assert.equal(sources.at(-1)!.url, '/api/assets/events');
  sources.at(-1)!.emit(hashA);
  idle.runTimers();
  assert.equal(idle.reloads, 0);
  sources.at(-1)!.emit(hashB);
  assert.equal(idle.reloads, 0);
  idle.runTimers();
  assert.equal(idle.reloads, 1);

  const active = await browserFixture({ initialVersion: hashA, EventSourceImpl: FakeEventSource });
  const es = sources.at(-1)!;
  vm.runInContext(`
    healthReady = true;
    call = { nodes: [], closedWaiters: new Set(), startedWaiters: new Set(), started: true, sessionId: 'live_hot',
      captions: { input: new Map(), output: new Map() },
      mic: { getTracks: () => [], getAudioTracks: () => [] },
      pc: { close() {} },
      dc: { readyState: 'open', close() {}, send: () => onEvent(call, { type: 'session.closed', reason: 'close_requested' }) } };
    setPhase('connected', 'Connected');
  `, active.context);
  es.emit(hashB);
  active.runTimers();
  assert.equal(active.reloads, 0);
  assert.equal(active.get('updateNotice').hidden, false);
  assert.equal(active.get('updateNotice').textContent, 'Update available, reloads after you disconnect');
  const disconnected = await vm.runInContext('disconnect()', active.context);
  assert.equal(disconnected.closed, true);
  assert.equal(active.reloads, 0);
  active.runTimers();
  assert.equal(active.reloads, 1);

  const reconnect = await browserFixture({ initialVersion: hashA, EventSourceImpl: FakeEventSource });
  sources.at(-1)!.emit(hashB);
  vm.runInContext(`call = { muted: false }; setPhase('connecting', 'Connecting…');`, reconnect.context);
  reconnect.runTimers();
  assert.equal(reconnect.reloads, 0);

  const fallback = await browserFixture({ initialVersion: hashA, EventSourceImpl: FakeEventSource });
  const fbEs = sources.at(-1)!;
  vm.runInContext(`call = { muted: false }; setPhase('connecting', 'Connecting…');`, fallback.context);
  fbEs.emit(hashB);
  assert.equal(fallback.get('updateNotice').hidden, false);
  fbEs.emit(hashA);
  assert.equal(fallback.get('updateNotice').hidden, true);
  vm.runInContext(`call = null; setPhase('idle', 'Disconnected');`, fallback.context);
  fallback.runTimers();
  assert.equal(fallback.reloads, 0);
  fbEs.onerror!();
  await new Promise(setImmediate);
  assert.equal(fbEs.closed, true);
  const pollInterval = fallback.intervals.find(item => item.ms === 10000);
  assert.ok(pollInterval);
  fallback.context.fetch = async () => new Response(JSON.stringify({ hash: hashB }));
  pollInterval.fn(); await new Promise(setImmediate);
  fallback.runTimers();
  assert.equal(fallback.reloads, 1);
});

function setting(browser: Awaited<ReturnType<typeof browserFixture>>, key: string) {
  return vm.runInContext(`settingsControls.get('${key}')`, browser.context) as { input: MockElement; hint: MockElement; error: MockElement };
}
function changeSetting(browser: Awaited<ReturnType<typeof browserFixture>>, key: string, value: string) {
  const { input } = setting(browser, key); input.value = value; input.listeners.input();
}

test('Settings renders all effective values, ranges and defaults in a collapsible form', async () => {
  const b = await browserFixture();
  assert.equal(b.get('settingsFields').children.length, Object.keys(DEFAULT_SETTINGS).length);
  assert.equal(b.get('saveSettings').disabled, true);
  for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
    const control = setting(b, key);
    if (typeof value === 'boolean') { assert.equal(control.input.type, 'checkbox'); assert.equal(control.input.checked, value); continue; }
    if (key === 'orchTransport') { assert.equal(control.input.value, value); continue; }
    const range = SETTINGS_RANGES[key as NumericSettingKey];
    assert.equal(control.input.value, String(value)); assert.equal(control.input.min, String(key === 'idleCloseMs' ? 0 : range.min));
    assert.equal(control.input.max, String(range.max));
    assert.equal(control.input.step, String(range.step ?? 1));
    assert.match(control.hint.textContent, /default/);
    assert.equal(control.input['aria-describedby'], `${control.hint.id} ${control.error.id}`);
  }
  assert.match(html, /<details id="settingsPanel"[^>]*>/);
  assert.ok(!/<details id="settingsPanel"[^>]*\sopen/.test(html));
});

test('Settings rejects range, integer, empty and sum errors inline before POST', async () => {
  const b = await browserFixture(); const posts: { url: string; options: RequestInit }[] = [];
  b.context.fetch = async (url: string, options: RequestInit) => { posts.push({ url, options }); throw new Error('should not post'); };
  for (const value of ['', '499', '10000.5']) {
    changeSetting(b, 'settleMs', value); await vm.runInContext('saveSettings()', b.context);
    assert.match(setting(b, 'settleMs').error.textContent, /whole number/);
    assert.equal(setting(b, 'settleMs').input['aria-invalid'], 'true');
  }
  changeSetting(b, 'settleMs', '2000');
  changeSetting(b, 'userRmsThreshold', '0'); await vm.runInContext('saveSettings()', b.context);
  assert.match(setting(b, 'userRmsThreshold').error.textContent, /Use a number/);
  changeSetting(b, 'userRmsThreshold', '0.015');
  changeSetting(b, 'requestTimeoutMs', '35000');
  await vm.runInContext('saveSettings()', b.context);
  assert.match(setting(b, 'requestTimeoutMs').error.textContent, /Must exceed/);
  assert.equal(posts.length, 0); assert.match(b.get('settingsStatus').textContent, /highlighted/);
});

test('Settings saves only changed values, shows server errors, and preserves edits during refresh', async () => {
  const b = await browserFixture(); const posts: { url: string; options: RequestInit }[] = [];
  changeSetting(b, 'settleMs', '3000');
  b.context.fetch = async (url: string, options: RequestInit) => {
    posts.push({ url, options });
    return new Response(JSON.stringify({ error: 'Invalid voice settings', errors: { settleMs: 'Server validation error.' } }), { status: 400 });
  };
  await vm.runInContext('loadSettings()', b.context); assert.equal(posts.length, 0);
  await vm.runInContext('saveSettings()', b.context);
  assert.equal(setting(b, 'settleMs').error.textContent, 'Server validation error.');
  assert.equal(setting(b, 'settleMs').input.value, '3000'); assert.equal(b.get('saveSettings').disabled, false);
  b.context.fetch = async (url: string, options: RequestInit) => {
    posts.push({ url, options });
    return new Response(JSON.stringify({ values: { ...DEFAULT_SETTINGS, settleMs: 3000 }, defaults: DEFAULT_SETTINGS, ranges: SETTINGS_RANGES }));
  };
  await vm.runInContext('saveSettings()', b.context);
  assert.equal(posts[1].url, '/api/settings'); assert.equal(posts[1].options.method, 'POST');
  assert.deepEqual(JSON.parse(posts[1].options.body as string), { settleMs: 3000 });
  assert.equal(setting(b, 'settleMs').error.textContent, ''); assert.equal(b.get('saveSettings').disabled, true);
  assert.match(b.get('settingsStatus').textContent, /Saved/);
});

test('hot reload preserves unsaved settings and a save in flight, then reloads once saved', async () => {
  const hashA = 'a'.repeat(64), hashB = 'b'.repeat(64);
  const b = await browserFixture({ initialVersion: hashA });
  changeSetting(b, 'settleMs', '3000');
  vm.runInContext(`acceptDashboardVersion('${hashB}')`, b.context); b.runTimers(); assert.equal(b.reloads, 0);
  let finish!: (response: Response) => void;
  b.context.fetch = () => new Promise(resolve => { finish = resolve; });
  const saving = vm.runInContext('saveSettings()', b.context);
  b.runTimers(); assert.equal(b.reloads, 0); assert.equal(setting(b, 'settleMs').input.disabled, true);
  finish(new Response(JSON.stringify({ values: { ...DEFAULT_SETTINGS, settleMs: 3000 }, defaults: DEFAULT_SETTINGS, ranges: SETTINGS_RANGES })));
  await saving; b.runTimers(); assert.equal(b.reloads, 1);
});

test('Settings saves the voice answer toggle as a boolean', async () => {
  const b = await browserFixture(), posts: Record<string, unknown>[] = [];
  b.context.fetch = async (_url: string, options: RequestInit) => {
    posts.push(JSON.parse(options.body as string));
    return new Response(JSON.stringify({ values: { ...DEFAULT_SETTINGS, voiceAnswersEnabled: true }, defaults: DEFAULT_SETTINGS, ranges: SETTINGS_RANGES }));
  };
  const input = setting(b, 'voiceAnswersEnabled').input;
  input.checked = true; input.listeners.input();
  await vm.runInContext('saveSettings()', b.context);
  assert.deepEqual(posts, [{ voiceAnswersEnabled: true }]);
});

test('DashboardAssets.render computes atomic SHA-256 script hash and subscribe enforces nosniff and maxSseClients cap', async t => {
  const { createHash } = await import('node:crypto');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'voice-assets-render-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'index.html');
  const scriptBody = '\nconst answer = 42;\n';
  writeFileSync(file, `<!doctype html><html><head></head><body><script>${scriptBody}</script></body></html>`);
  const assets = new DashboardAssets({ file, maxSseClients: 2 });
  t.after(() => assets.close());
  assert.equal(new DashboardAssets({ file }).maxSseClients, 32);
  const rendered = assets.render();
  assert.match(rendered.html, new RegExp(`content="${rendered.hash}"`));
  assert.equal(rendered.scriptSha256, createHash('sha256').update(scriptBody, 'utf8').digest('base64'));
  writeFileSync(file, '<!doctype html><html><head></head><body>plain</body></html>');
  assert.equal(assets.render().scriptSha256, null);

  const makeRes = () => {
    const emitter = new EventEmitter();
    const res = Object.assign(emitter, {
      status: 0, headers: {} as Record<string, string>, chunks: [] as string[], destroyed: false, writableEnded: false,
      writeHead(code: number, headers: Record<string, string>) { this.status = code; this.headers = headers; },
      flushHeaders() {},
      write(chunk: string) { this.chunks.push(chunk); },
      end(chunk?: string) { if (chunk) this.chunks.push(chunk); this.writableEnded = true; emitter.emit('close'); },
    });
    return res;
  };
  const r1 = makeRes(), r2 = makeRes(), r3 = makeRes();
  assets.subscribe(r1 as unknown as http.ServerResponse);
  assets.subscribe(r2 as unknown as http.ServerResponse);
  assert.equal(r1.status, 200);
  assert.equal(r1.headers['X-Content-Type-Options'], 'nosniff');
  assert.equal(r1.headers['Cache-Control'], 'no-store');
  assets.subscribe(r3 as unknown as http.ServerResponse);
  assert.equal(r3.status, 503);
  assert.equal(r3.headers['X-Content-Type-Options'], 'nosniff');
  assert.deepEqual(JSON.parse(r3.chunks.join('')), { error: 'Too many asset event streams' });
  r1.emit('close');
  const r4 = makeRes();
  assets.subscribe(r4 as unknown as http.ServerResponse);
  assert.equal(r4.status, 200);
});

test('Settings saves the alert notice switch as a boolean', async () => {
  const b = await browserFixture(), posts: Record<string, unknown>[] = [];
  b.context.fetch = async (_url: string, options: RequestInit) => {
    posts.push(JSON.parse(options.body as string));
    return new Response(JSON.stringify({ values: { ...DEFAULT_SETTINGS, alertNoticesEnabled: false }, defaults: DEFAULT_SETTINGS, ranges: SETTINGS_RANGES }));
  };
  const input = setting(b, 'alertNoticesEnabled').input;
  input.checked = false; input.listeners.input();
  await vm.runInContext('saveSettings()', b.context);
  assert.deepEqual(posts, [{ alertNoticesEnabled: false }]);
});

test('idle timeout copy survives status polling and a data-channel close arriving first', async () => {
  for (const viaEvent of [false, true]) {
    const b = await browserFixture();
    b.context.fetch = async () => new Response(JSON.stringify({ state: 'ended', closed: true, reason: 'idle_timeout', idleCloseMs: 600000 }));
    vm.runInContext(`
      call = { nodes: [], closedWaiters: new Set(), startedWaiters: new Set(), started: true, sessionId: 'live_idle',
        captions: { input: new Map(), output: new Map() }, mic: { getTracks: () => [], getAudioTracks: () => [] },
        pc: { close() {} }, dc: { readyState: 'open', close() {}, send() {} } };
      setPhase('connected', 'Connected');
    `, b.context);
    if (viaEvent) {
      vm.runInContext(`onEvent(call, { type: 'session.closed', reason: 'close_requested' });`, b.context);
      await new Promise(setImmediate);
    } else await vm.runInContext('pollServerStatus(call)', b.context);
    assert.equal(b.get('status').textContent, 'Disconnected after 10 min idle');
    assert.match(b.get('notice').textContent, /connect again/i);
  }
});

test('dashboard reports the actual latch flag separately from held PTT', async () => {
  const b = await browserFixture({ desktop: true });
  const reports: { url: string; body: unknown }[] = [];
  b.context.fetch = async (url: string, init: RequestInit) => { reports.push({ url, body: JSON.parse(init.body as string) }); return new Response('{}'); };
  vm.runInContext(`
    call = { sessionId: 'live_mic', started: true, muted: true, nodes: [],
      mic: { getAudioTracks: () => [] }, dc: { readyState: 'open', send() {} } };
    setPhase('connected', 'Connected');
    setMicMuted(false, true, false);
    setMicMuted(false, false, true);
    setMicMuted(true);
  `, b.context);
  await new Promise(setImmediate);
  assert.deepEqual(reports, [false, true, false].map(latched => ({ url: '/api/session/live_mic/mic-state', body: { latched } })));
});

test('Settings can disable idle close while rejecting the gap below thirty seconds', async () => {
  const b = await browserFixture(), posts: Record<string, unknown>[] = [];
  b.context.fetch = async (_url: string, init: RequestInit) => {
    const patch = JSON.parse(init.body as string); posts.push(patch);
    return new Response(JSON.stringify({ values: { ...DEFAULT_SETTINGS, ...patch }, defaults: DEFAULT_SETTINGS, ranges: SETTINGS_RANGES }));
  };
  changeSetting(b, 'idleCloseMs', '29999'); await vm.runInContext('saveSettings()', b.context);
  assert.equal(posts.length, 0); assert.match(setting(b, 'idleCloseMs').error.textContent, /30000/);
  changeSetting(b, 'idleCloseMs', '0'); await vm.runInContext('saveSettings()', b.context);
  assert.deepEqual(posts, [{ idleCloseMs: 0 }]); assert.equal(setting(b, 'idleCloseMs').error.textContent, '');
});

test('late idle-close status responses cannot overwrite a newly connected call', async () => {
  const b = await browserFixture();
  let respond!: (response: Response) => void;
  b.context.fetch = () => new Promise(resolve => { respond = resolve; });
  const pending = vm.runInContext(`refreshIdleCloseStatus({ sessionId: 'old_call' })`, b.context);
  vm.runInContext(`call = { sessionId: 'new_call' }; setPhase('connected', 'Connected');`, b.context);
  respond(new Response(JSON.stringify({ reason: 'idle_timeout', idleCloseMs: 600000 })));
  await pending; assert.equal(b.get('status').textContent, 'Connected');
});

test('failed mic state reports do not block later PTT state reports', async () => {
  const b = await browserFixture({ desktop: true });
  const reports: Record<string, unknown>[] = [];
  b.context.fetch = async (_url: string, init: RequestInit) => { reports.push(JSON.parse(init.body as string)); if (reports.length === 1) throw new Error('fake offline'); return new Response('{}'); };
  vm.runInContext(`call = { sessionId: 'live_mic_retry', started: true, muted: true, nodes: [], mic: { getAudioTracks: () => [] }, dc: { readyState: 'open', send() {} } }; setPhase('connected', 'Connected'); setMicMuted(false, true); setMicMuted(true);`, b.context);
  await new Promise(setImmediate); assert.deepEqual(reports, [{ latched: false }, { latched: false }]);
});

test('a stalled mic state report times out so later PTT reports can proceed', async () => {
  const b = await browserFixture({ desktop: true });
  const controllers: AbortController[] = [], reports: Record<string, unknown>[] = [];
  b.context.AbortSignal = { timeout: (ms: number) => { assert.equal(ms, 5000); const controller = new AbortController(); controllers.push(controller); return controller.signal; } };
  b.context.fetch = (_url: string, init: RequestInit) => {
    reports.push(JSON.parse(init.body as string));
    if (reports.length > 1) return Promise.resolve(new Response('{}'));
    return new Promise((_resolve, reject) => init.signal?.addEventListener('abort', () => reject(init.signal!.reason)));
  };
  vm.runInContext(`call = { sessionId: 'live_mic_stall', started: true, muted: true, nodes: [], mic: { getAudioTracks: () => [] }, dc: { readyState: 'open', send() {} } }; setPhase('connected', 'Connected'); setMicMuted(false, true); setMicMuted(true);`, b.context);
  await new Promise(setImmediate);
  assert.equal(controllers.length, 1); controllers[0].abort();
  await new Promise(setImmediate); assert.equal(reports.length, 2);
});

test('canvas chirp is audible in every listening mode even with earcons disabled', async () => {
  const tones: number[] = [];
  const makeContext = () => ({
    state: 'running',
    currentTime: 0,
    destination: {},
    createOscillator() {
      const node = { type: '', frequency: { value: 0 }, connect() {}, disconnect() {}, start() { tones.push(node.frequency.value); }, stop() {} };
      return node;
    },
    createGain() {
      return { gain: { setValueAtTime() {}, linearRampToValueAtTime() {}, cancelScheduledValues() {}, value: 0 }, connect() {}, disconnect() {} };
    },
  });
  let onCmd!: (cmd: string) => void;
  const b = await browserFixture({
    desktop: { onCommand(fn) { onCmd = fn; }, reportState() {}, getCapabilities: async () => ({}) },
  });
  b.get('earcons').checked = false;
  b.context.__makeCtx = makeContext;
  vm.runInContext('phase = "connected"; call = { context: __makeCtx(), muted: true };', b.context);
  for (const muted of [true, false]) {
    vm.runInContext(`call.muted = ${muted}`, b.context);
    onCmd('chirp');
  }
  assert.deepEqual(tones, [880, 880]);
});
