import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { lstatSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { classifyChange, createDevReloader, DEFAULT_DEBOUNCE_MS, isDevReloadEnabled, loadWindowBounds, saveWindowBounds } from '../src/dev-reload.ts';
import { createPttController } from '../src/ptt-controller.mjs';

function watcherFixture({ busy = false, debounceMs = DEFAULT_DEBOUNCE_MS } = {}) {
  let isBusyFlag = busy;
  let seq = 0;
  const timers = new Map();
  const watchers = new Map();
  const actions = [];
  const deferredEvents = [];
  const logs = [];
  const reloader = createDevReloader({
    appDir: '/fake/desktop',
    debounceMs,
    existsImpl: dir => ['/fake/desktop', '/fake/desktop/dist', '/fake/desktop/build'].includes(dir),
    watchImpl: (dir, _opts, listener) => {
      const emitter = Object.assign(new EventEmitter(), {
        closed: false,
        close() { this.closed = true; },
        emitChange(filename) { listener('change', filename); },
      });
      watchers.set(dir, emitter);
      return emitter;
    },
    isBusy: () => isBusyFlag,
    onRelaunch: () => actions.push('relaunch'),
    onReload: () => actions.push('reload'),
    onRespawnHelper: () => actions.push('respawn-helper'),
    onDeferred: value => deferredEvents.push(value),
    onLog: entry => logs.push(entry),
    setTimer: (fn, ms) => { timers.set(++seq, { fn, ms }); return seq; },
    clearTimer: id => timers.delete(id),
  });
  const fireNext = () => {
    const [id, entry] = [...timers.entries()][0];
    timers.delete(id);
    entry.fn();
  };
  return {
    reloader, watchers, timers, actions, deferredEvents, logs,
    setBusy(value) { isBusyFlag = value; },
    fireNext,
  };
}

test('dev reload is disabled by default, enabled by config or flag, and always disabled when packaged', () => {
  assert.equal(isDevReloadEnabled({ config: { devReload: false }, argv: [], isPackaged: false }), false);
  assert.equal(isDevReloadEnabled({ config: { devReload: true }, argv: [], isPackaged: false }), true);
  assert.equal(isDevReloadEnabled({ config: { devReload: false }, argv: ['electron', '--dev-reload'], isPackaged: false }), true);
  assert.equal(isDevReloadEnabled({ config: { devReload: true }, argv: ['--dev-reload'], isPackaged: true }), false);
});

test('file classification maps main, preload/UI and helper binary accurately and ignores unrelated files', () => {
  assert.equal(classifyChange('dist/main.mjs'), 'relaunch');
  assert.equal(classifyChange('dist/config.mjs'), 'relaunch');
  assert.equal(classifyChange('main/index.mjs'), 'relaunch');
  assert.equal(classifyChange('package.json'), 'relaunch');
  assert.equal(classifyChange('dist/preload.cjs'), 'reload');
  assert.equal(classifyChange('dist/settings-preload.cjs'), 'reload');
  assert.equal(classifyChange('dist/preload-canvas.cjs'), 'reload');
  assert.equal(classifyChange('preload/bridge.cjs'), 'reload');
  assert.equal(classifyChange('dist/settings.html'), 'reload');
  assert.equal(classifyChange('dist/settings.css'), 'reload');
  assert.equal(classifyChange('dist/settings.js'), 'reload');
  assert.equal(classifyChange('dist/canvas-host.html'), 'reload');
  assert.equal(classifyChange('dist/canvas-host.css'), 'reload');
  assert.equal(classifyChange('dist/canvas-host.js'), 'reload');
  assert.equal(classifyChange('dist/offline.html'), 'reload');
  assert.equal(classifyChange('build/ptt-helper'), 'respawn-helper');
  for (const ignored of ['src/main.ts', 'src/main.mjs', 'src/settings.html', 'src/preload.cjs', 'README.md', 'test/config.test.mjs', 'build/swift-cache/a.pcm', 'dist/.tmp.mjs', '../outside.mjs', 'helper/ptt-helper.swift', '']) {
    assert.equal(classifyChange(ignored), null, ignored);
  }
});

test('tar-extract bursts debounce for 1.5 s and apply the highest-priority action once', async () => {
  const { watchers, timers, actions, fireNext, reloader } = watcherFixture();
  assert.deepEqual([...watchers.keys()].sort(), ['/fake/desktop', '/fake/desktop/build', '/fake/desktop/dist']);
  watchers.get('/fake/desktop/dist').emitChange('preload.cjs');
  assert.equal(timers.size, 1);
  assert.equal([...timers.values()][0].ms, 1500);
  watchers.get('/fake/desktop/build').emitChange('ptt-helper');
  assert.equal(timers.size, 1, 'subsequent event resets debounce timer');
  watchers.get('/fake/desktop/dist').emitChange('main.mjs');
  assert.equal(timers.size, 1);
  assert.deepEqual(actions, []);
  fireNext();
  await Promise.resolve();
  assert.deepEqual(actions, ['relaunch']);
  assert.equal(watchers.get('/fake/desktop/dist').closed, true);
  reloader.stop();
});

const tick = () => new Promise(resolve => setImmediate(resolve));

test('preload and helper changes dispatch reload and respawn-helper without relaunch', async () => {
  const { watchers, actions, fireNext, reloader } = watcherFixture();
  watchers.get('/fake/desktop/dist').emitChange('preload.cjs');
  fireNext();
  await tick();
  assert.deepEqual(actions, ['reload']);

  watchers.get('/fake/desktop/build').emitChange('ptt-helper');
  fireNext();
  await tick();
  assert.deepEqual(actions, ['reload', 'respawn-helper']);

  watchers.get('/fake/desktop/dist').emitChange('settings.css');
  watchers.get('/fake/desktop/build').emitChange('ptt-helper');
  fireNext();
  await tick();
  assert.deepEqual(actions, ['reload', 'respawn-helper', 'respawn-helper', 'reload']);
  reloader.stop();
});

test('updates defer while a call or PTT hold is active, notify user, and flush once idle', async () => {
  const { watchers, actions, deferredEvents, setBusy, fireNext, reloader } = watcherFixture({ busy: true });
  watchers.get('/fake/desktop/dist').emitChange('main.mjs');
  fireNext();
  assert.deepEqual(actions, []);
  assert.deepEqual(deferredEvents, [true]);

  assert.equal(reloader.flush(), false);
  assert.deepEqual(actions, []);
  assert.deepEqual(deferredEvents, [true]);

  setBusy(false);
  assert.equal(reloader.flush(), true);
  await tick();
  assert.deepEqual(deferredEvents, [true, false]);
  assert.deepEqual(actions, ['relaunch']);
});

test('helper respawn clears any active or held PTT state with cancel/up before spawning new helper', async () => {
  let clock = 0;
  let connected = true;
  const micStates = [];
  const respawnLog = [];
  const ptt = createPttController({
    settings: { holdDelayMs: 180, doubleTapMs: 300, maxHoldMs: 60000 },
    isConnected: () => connected,
    now: () => clock,
    applyMicState: value => micStates.push(value),
    setTimer: () => 1,
    clearTimer: () => {},
  });
  ptt.handle('down');
  clock = 200;
  const reloader = createDevReloader({
    appDir: '/fake/desktop',
    existsImpl: dir => dir === '/fake/desktop/build',
    watchImpl: (_dir, _opts, listener) => ({ close() {}, on() {}, trigger: f => listener('change', f) }),
    isBusy: () => connected || ptt.snapshot().held || ptt.snapshot().latched,
    onRelaunch() {},
    onReload() {},
    onRespawnHelper: () => {
      ptt.handle('cancel');
      ptt.handle('up');
      ptt.reset();
      respawnLog.push(ptt.snapshot());
    },
    setTimer: fn => { fn(); return 1; },
    clearTimer: () => {},
  });
  reloader.recordChange('build/ptt-helper');
  assert.equal(respawnLog.length, 0, 'must wait while call/hold is active');
  connected = false;
  assert.equal(reloader.flush(), false, 'must wait while PTT held is still true');
  ptt.reset();
  assert.equal(reloader.flush(), true);
  await tick();
  assert.equal(respawnLog.length, 1);
  assert.equal(respawnLog[0].held, false);
  assert.equal(respawnLog[0].active, false);
  assert.equal(respawnLog[0].latched, false);
  assert.equal(micStates.at(-1).muted, true);
  reloader.stop();
});

test('window bounds persist with 0600 permissions, reject invalid bounds, and refuse symlinks', t => {
  const dir = mkdtempSync(join(tmpdir(), 'console-desktop-bounds-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'window-bounds.json');
  assert.equal(saveWindowBounds(file, { x: 120, y: 80, width: 1120, height: 820 }), true);
  assert.equal(lstatSync(file).mode & 0o777, 0o600);
  assert.deepEqual(loadWindowBounds(file), { x: 120, y: 80, width: 1120, height: 820 });
  assert.equal(saveWindowBounds(file, { x: 0, y: 0, width: 50, height: 50 }), false);
  const link = join(dir, 'link.json');
  symlinkSync(file, link);
  assert.equal(saveWindowBounds(link, { x: 10, y: 10, width: 900, height: 700 }), false);
});
