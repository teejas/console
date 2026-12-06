import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { CLIENT_ERROR_CLASSES, RENDERER_CLIENT_ERROR_CLASSES } from '../src/telemetry-client.mjs';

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
  }, { filename: fileURLToPath(new URL('../src/preload.cjs', import.meta.url)) });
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
  }, { filename: fileURLToPath(new URL('../src/settings-preload.cjs', import.meta.url)) });
  return { bridge, ipc, sent, invoked };
}
const plain = value => JSON.parse(JSON.stringify(value));

test('preload exposes only the bounded voice bridge methods and strips Electron IPC events', async () => {
  const { bridge, ipc, sent } = fixture();
  assert.deepEqual(Object.keys(bridge).sort(), ['getAppearance', 'getCapabilities', 'getMicrophone', 'onAppearance', 'onCommand', 'reportClientEvent', 'reportMicrophones', 'reportState']);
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

test('settings preload exposes only bounded settings methods and strips disallowed fields', async () => {
  const { bridge, sent, invoked } = settingsFixture();
  assert.deepEqual(Object.keys(bridge).sort(), ['load', 'onMicrophones', 'previewAppearance', 'save']);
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


test('microphone commands and enumeration reports carry only bounded local device data', async () => {
  const { bridge, ipc, sent } = fixture(); const received = [];
  bridge.onCommand((...args) => received.push(plain(args)));
  for (const deviceId of ['', {}, 'x'.repeat(1025), 'bad\nvalue']) ipc.emit('voice:command', {}, { command: 'microphone', deviceId });
  ipc.emit('voice:command', { sender: 'private-event' }, { command: 'microphone', deviceId: 'fixture-mic', extra: 'drop' });
  ipc.emit('voice:command', {}, { command: 'refresh-microphones' });
  await Promise.resolve();
  assert.deepEqual(received, [['microphone', { deviceId: 'fixture-mic' }], ['refresh-microphones']]);
  bridge.reportMicrophones([{ deviceId: 'fixture-mic', label: '<b>Fixture input</b>', groupId: 'drop' }]);
  bridge.reportMicrophones(null); bridge.reportMicrophones([{ deviceId: 42, label: 'bad' }]);
  assert.deepEqual(plain(sent), [['voice:microphones', [{ deviceId: 'fixture-mic', label: '<b>Fixture input</b>' }]]]);
  assert.equal((await bridge.getMicrophone()).channel, 'voice:microphone');
});

test('settings microphone updates strip IPC events and disallowed fields', async () => {
  const { bridge, ipc, invoked } = settingsFixture(), updates = [];
  const off = bridge.onMicrophones(value => updates.push(plain(value)));
  ipc.emit('settings:microphones', { sender: 'private-event' }, [{ deviceId: 'fixture-mic', label: 'Fixture mic', groupId: 'drop' }]);
  ipc.emit('settings:microphones', {}, [{ deviceId: '', label: 'bad' }]);
  assert.deepEqual(updates, [[{ deviceId: 'fixture-mic', label: 'Fixture mic' }]]);
  off(); assert.equal(ipc.listenerCount('settings:microphones'), 0);
  assert.throws(() => bridge.onMicrophones(null), /callback/);
  await bridge.save({ microphone: { deviceId: 'fixture-mic', arbitrary: true } });
  assert.deepEqual(plain(invoked), [['settings:save', { microphone: { deviceId: 'fixture-mic' } }]]);
  assert.throws(() => bridge.save({ microphone: null }), /microphone/);
});

test('preload reportClientEvent forwards only allowlisted renderer error classes and valid session IDs', () => {
  const { bridge, sent } = fixture();
  bridge.reportClientEvent('audio_device_not_readable', 'live_abc-1');
  bridge.reportClientEvent('audio_input_silent', 'bad session id with spaces');
  bridge.reportClientEvent('audio_service_gone', 'live_abc-1');
  bridge.reportClientEvent('unknown_error', 'live_abc-1');
  bridge.reportClientEvent(null);
  assert.deepEqual(plain(sent), [
    ['voice:client-event', { errorClass: 'audio_device_not_readable', sessionId: 'live_abc-1' }],
    ['voice:client-event', { errorClass: 'audio_input_silent' }],
  ]);

  sent.length = 0;
  for (const errorClass of CLIENT_ERROR_CLASSES) bridge.reportClientEvent(errorClass);
  assert.deepEqual(
    sent.map(([, payload]) => payload.errorClass).sort(),
    [...RENDERER_CLIENT_ERROR_CLASSES].sort(),
  );
});

test('preload allowlists chirp command without exposing inputTailMs on set-mic', async () => {
  const { bridge, ipc } = fixture();
  const seen = [];
  bridge.onCommand((command, detail) => seen.push([command, detail]));
  ipc.emit('voice:command', {}, { command: 'chirp' });
  ipc.emit('voice:command', {}, { command: 'set-mic', muted: true, pttActive: false, latched: false, inputTailMs: 1000 });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(plain(seen), [
    ['chirp', null],
    ['set-mic', { muted: true, pttActive: false, latched: false }],
  ]);
});
