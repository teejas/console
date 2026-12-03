import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

function fixture() {
  let bridge;
  const sent = [];
  const ipc = Object.assign(new EventEmitter(), {
    send: (...args) => sent.push(args),
    invoke: async channel => channel === 'voice:appearance'
      ? { translucency: 0.7, bgAlpha: 0.27, panelAlpha: 0.54, bubbleAlpha: 0.61, controlAlpha: 0.73, extra: 'drop' }
      : { channel, pushToTalk: false },
  });
  vm.runInNewContext(readFileSync(new URL('../src/preload.cjs', import.meta.url), 'utf8'), {
    require(name) {
      assert.equal(name, 'electron');
      return { contextBridge: { exposeInMainWorld(name, value) { assert.equal(name, 'consoleVoiceDesktop'); bridge = value; } }, ipcRenderer: ipc };
    },
  });
  return { bridge, ipc, sent };
}
function settingsFixture() {
  let bridge;
  const sent = [];
  const invoked = [];
  const ipc = Object.assign(new EventEmitter(), {
    send: (...args) => sent.push(args),
    invoke: async (...args) => { invoked.push(args); return { ok: true }; },
  });
  vm.runInNewContext(readFileSync(new URL('../src/settings-preload.cjs', import.meta.url), 'utf8'), {
    require(name) {
      assert.equal(name, 'electron');
      return { contextBridge: { exposeInMainWorld(name, value) { assert.equal(name, 'consoleDesktopSettings'); bridge = value; } }, ipcRenderer: ipc };
    },
  });
  return { bridge, ipc, sent, invoked };
}
const plain = value => JSON.parse(JSON.stringify(value));

test('preload exposes only five frozen methods and strips Electron IPC events', async () => {
  const { bridge, ipc, sent } = fixture();
  assert.deepEqual(Object.keys(bridge).sort(), ['getAppearance', 'getCapabilities', 'onAppearance', 'onCommand', 'reportState']);
  assert.equal(Object.isFrozen(bridge), true);
  let received;
  const stop = bridge.onCommand((...args) => { received = args; return { closed: true }; });
  const secretEvent = { sender: 'fake-privileged-sender' };
  ipc.emit('voice:command', secretEvent, { command: 'disconnect', id: 'fake-close-id' });
  await Promise.resolve();
  assert.deepEqual(received, ['disconnect']);
  assert.deepEqual(plain(sent), [['voice:command-result', { id: 'fake-close-id', confirmed: true }]]);
  stop(); assert.equal(ipc.listenerCount('voice:command'), 0);
  assert.equal((await bridge.getCapabilities()).pushToTalk, false);
  const initialAppearance = await bridge.getAppearance();
  assert.equal(Object.isFrozen(initialAppearance), true);
  assert.deepEqual(plain(initialAppearance), { translucency: 0.7, bgAlpha: 0.27, panelAlpha: 0.54, bubbleAlpha: 0.61, controlAlpha: 0.73 });
});

test('voice appearance listener validates bounds, strips IPC events and unsubscribes cleanly', () => {
  const { bridge, ipc } = fixture();
  assert.throws(() => bridge.onAppearance(null), /callback required/);
  const updates = [];
  const stop = bridge.onAppearance((...args) => updates.push(plain(args)));
  for (const bad of [null, {}, { translucency: 1.5, bgAlpha: 0.5, panelAlpha: 0.5, bubbleAlpha: 0.5, controlAlpha: 0.5 },
    { translucency: 0.5, bgAlpha: -0.1, panelAlpha: 0.5, bubbleAlpha: 0.5, controlAlpha: 0.5 }]) {
    ipc.emit('voice:appearance', { sender: 'secret' }, bad);
  }
  ipc.emit('voice:appearance', { sender: 'secret' }, { translucency: 0.4, bgAlpha: 0.5, panelAlpha: 0.7, bubbleAlpha: 0.75, controlAlpha: 0.85, extra: 'drop' });
  assert.deepEqual(updates, [[{ translucency: 0.4, bgAlpha: 0.5, panelAlpha: 0.7, bubbleAlpha: 0.75, controlAlpha: 0.85 }]]);
  stop();
  assert.equal(ipc.listenerCount('voice:appearance'), 0);
});

test('settings preload exposes only load, save and previewAppearance and strips disallowed fields', async () => {
  const { bridge, sent, invoked } = settingsFixture();
  assert.deepEqual(Object.keys(bridge).sort(), ['load', 'previewAppearance', 'save']);
  assert.equal(Object.isFrozen(bridge), true);
  await bridge.load();
  await bridge.save({
    allowedOrigin: 'https://evil.example',
    path: '/etc/passwd',
    appearance: { translucency: 0.6, extra: true },
    ptt: { modifier: 'left', holdDelayMs: 200, doubleTapMs: 350, maxHoldMs: 999999 },
    muteShortcut: null,
  });
  assert.deepEqual(plain(invoked), [
    ['settings:load'],
    ['settings:save', { appearance: { translucency: 0.6 }, ptt: { modifier: 'left', holdDelayMs: 200, doubleTapMs: 350 }, muteShortcut: null }],
  ]);
  assert.throws(() => bridge.save(null), /object/);
  bridge.previewAppearance(0.85);
  bridge.previewAppearance(1.5);
  bridge.previewAppearance('0.5');
  assert.deepEqual(plain(sent), [['settings:preview-appearance', { translucency: 0.85 }]]);
});

test('preload sanitizes state and refuses incoherent PTT, invalid commands and malformed callbacks', async () => {
  const { bridge, ipc, sent } = fixture();
  assert.throws(() => bridge.onCommand(null), /callback required/);
  bridge.reportState({ phase: 'connected', muted: true, pttActive: false, extra: 'fake-private-data' });
  bridge.reportState({ phase: 'connected', muted: true, pttActive: true });
  bridge.reportState({ phase: 'unknown', muted: true, pttActive: false });
  assert.deepEqual(plain(sent), [['voice:state', { phase: 'connected', muted: true, pttActive: false }]]);
  let calls = 0;
  bridge.onCommand(() => { calls++; });
  for (const payload of [null, { command: 'ptt-down' }, { command: 'open-file' }, { command: 'disconnect', id: {} }]) {
    ipc.emit('voice:command', {}, payload);
  }
  assert.equal(calls, 0);
  ipc.emit('voice:command', {}, { command: 'toggle-mute' });
  await Promise.resolve();
  assert.equal(calls, 1); assert.equal(sent.length, 1);
});

test('callback errors and close timeouts never acknowledge confirmed closure', async () => {
  const { bridge, ipc, sent } = fixture();
  bridge.onCommand(() => { throw new Error('fake failure'); });
  ipc.emit('voice:command', {}, { command: 'disconnect', id: 'fake-id' });
  await Promise.resolve();
  assert.deepEqual(plain(sent), [['voice:command-result', { id: 'fake-id', confirmed: false }]]);
});


test('PTT commands carry only mic booleans and UI reports can request only the mute toggle', async () => {
  const { bridge, ipc, sent } = fixture();
  const received = [];
  bridge.onCommand((...args) => { received.push(plain(args)); });
  ipc.emit('voice:command', {}, { command: 'set-mic', muted: false, pttActive: true, latched: false, extra: 'fake' });
  ipc.emit('voice:command', {}, { command: 'set-mic', muted: true, pttActive: true, latched: false });
  ipc.emit('voice:command', {}, { command: 'set-mic', muted: false, pttActive: true, latched: true });
  await Promise.resolve();
  assert.deepEqual(received, [['set-mic', { muted: false, pttActive: true, latched: false }]]);
  bridge.reportState({ phase: 'connected', muted: true, pttActive: false, userAction: 'toggle-mute' });
  bridge.reportState({ phase: 'connected', muted: true, pttActive: false, userAction: 'open-file' });
  assert.deepEqual(plain(sent), [['voice:state', { phase: 'connected', muted: true, pttActive: false, userAction: 'toggle-mute' }]]);
});
