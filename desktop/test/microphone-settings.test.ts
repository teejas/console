import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { sanitizeMicrophones } from '../src/microphone-devices.ts';
import { isTrustedIpc, isTrustedSettingsIpc, SETTINGS_ORIGIN, SETTINGS_URL } from '../src/security.ts';
import { registerVoiceAndSettingsIpc } from '../src/trusted-ipc.ts';
import type {
  DesktopSettingsPatch,
  DesktopSettingsSnapshot,
  GuardIpcEvent,
  IpcMainLike,
  VoiceDesktopMicrophoneDevice,
} from '../src/types.d.ts';

const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const flush = async (): Promise<void> => { for (let i = 0; i < 8; i++) await Promise.resolve(); };

class FakeElement {
  value = '';
  textContent = '';
  children: FakeElement[] = [];
  listeners: Record<string, (event?: unknown) => void> = {};
  disabled = false;
  append(...children: FakeElement[]): void { this.children.push(...children); }
  replaceChildren(...children: FakeElement[]): void { this.children = [...children]; }
  addEventListener(name: string, fn: (event?: unknown) => void): void { this.listeners[name] = fn; }
  set innerHTML(_value: string) { throw new Error('device labels must remain text'); }
}

function fixture(settings: DesktopSettingsSnapshot = {}, extraGlobals: Record<string, unknown> = {}) {
  const nodes = new Map<string, FakeElement>();
  const get = (id: string): FakeElement => {
    if (!nodes.has(id)) nodes.set(id, new FakeElement());
    return nodes.get(id)!;
  };
  const patches: DesktopSettingsPatch[] = [];
  const previews: unknown[] = [];
  let listener: ((devices: VoiceDesktopMicrophoneDevice[]) => void) | undefined;
  let saved: DesktopSettingsSnapshot = {
    appearance: { translucency: 0.7 },
    ptt: { modifier: 'either', holdDelayMs: 180, doubleTapMs: 300, maxHoldMs: 60000 },
    muteShortcut: 'Control+Alt+M',
    microphone: { deviceId: 'default' },
    microphones: [],
    ...settings,
  };
  const api = {
    load: async () => saved,
    save: async (patch: DesktopSettingsPatch) => {
      patches.push(plain(patch));
      saved = { ...saved, ...(patch as Partial<DesktopSettingsSnapshot>) };
      return saved;
    },
    previewAppearance: (v: unknown) => { previews.push(v); },
    onMicrophones: (fn: (devices: VoiceDesktopMicrophoneDevice[]) => void) => { listener = fn; },
  };
  const context = vm.createContext({
    window: { consoleDesktopSettings: api },
    document: { getElementById: get, createElement: () => new FakeElement(), documentElement: { style: { setProperty() {} } } },
    ...extraGlobals,
  });
  vm.runInContext(
    readFileSync(new URL('../dist/settings.js', import.meta.url), 'utf8'),
    context,
    { filename: fileURLToPath(new URL('../dist/settings.js', import.meta.url)) },
  );
  return {
    get,
    patches,
    previews,
    context,
    update(devices: VoiceDesktopMicrophoneDevice[]) { listener?.(devices); },
  };
}

test('Settings renders System default first, uses literal labels, and persists the selected input on save', async () => {
  const f = fixture({ microphone: { deviceId: 'usb' }, microphones: [{ deviceId: 'usb', label: 'USB <b>input</b>' }, { deviceId: 'builtin', label: 'Built-in input' }] }); await flush();
  const select = f.get('microphone'); assert.deepEqual(select.children.map(n => n.value), ['default', 'usb', 'builtin']);
  assert.equal(select.children[0].textContent, 'System default'); assert.equal(select.children[1].textContent, 'USB <b>input</b>'); assert.equal(select.value, 'usb');
  select.value = 'builtin'; f.get('settingsForm').listeners.submit({ preventDefault() {} }); await flush();
  assert.deepEqual(f.patches[0].microphone, { deviceId: 'builtin' });
});
test('device list changes preserve the saved preference and unsaved settings while explaining a missing microphone', async () => {
  const f = fixture({ microphone: { deviceId: 'usb' }, microphones: [{ deviceId: 'usb', label: 'USB input' }] }); await flush();
  f.get('modifier').value = 'left'; f.get('holdDelayMs').value = '250';
  f.update([{ deviceId: 'builtin', label: 'Built-in input' }]);
  assert.equal(f.get('microphone').value, 'usb'); assert.match(f.get('microphoneHint').textContent, /unavailable.*System default/);
  assert.equal(f.get('modifier').value, 'left'); assert.equal(f.get('holdDelayMs').value, '250');
  f.update([{ deviceId: 'usb', label: 'USB input' }]); assert.doesNotMatch(f.get('microphoneHint').textContent, /unavailable/);
  f.get('resetButton').listeners.click(); await flush(); assert.deepEqual(f.patches.at(-1)!.microphone, { deviceId: 'default' });
});
test('local device reports are bounded, copied, deduplicated, and contain no extra hardware metadata', () => {
  const input = [{ deviceId: 'default', label: 'Default' }, { deviceId: 'usb', label: 'USB\ninput', groupId: 'private-group' }, { deviceId: 'usb', label: 'duplicate' }];
  const clean = sanitizeMicrophones(input)!; assert.deepEqual(clean, [{ deviceId: 'usb', label: 'USBinput' }]); input[1].label = 'changed'; assert.equal(clean[0].label, 'USBinput');
  for (const value of [null, {}, Array.from({ length: 65 }, () => ({ deviceId: 'id', label: '' })), [{ deviceId: '', label: 'bad' }], [{ deviceId: 'id', label: 42 }], [{ deviceId: 'id', label: 'x'.repeat(201) }]]) assert.equal(sanitizeMicrophones(value), null);
});
test('new device IPC retains the existing trusted-frame guards and Settings never requests media itself', async () => {
  const origin = 'https://voice.example';
  const voiceFrame = { origin };
  const voiceContents = { id: 10, mainFrame: voiceFrame, getURL: () => `${origin}/`, isDestroyed: () => false };
  const settingsFrame = { origin: SETTINGS_ORIGIN, url: SETTINGS_URL };
  const settingsContents = { id: 20, mainFrame: settingsFrame, getURL: () => SETTINGS_URL, isDestroyed: () => false };
  const handlers = new Map<string, (event: GuardIpcEvent, ...args: unknown[]) => unknown>();
  const ipcMain: EventEmitter & IpcMainLike & { invoke(channel: string, event: GuardIpcEvent, ...args: unknown[]): unknown } = Object.assign(new EventEmitter(), {
    handle(channel: string, fn: (event: GuardIpcEvent, ...args: unknown[]) => unknown) { handlers.set(channel, fn); },
    invoke(channel: string, event: GuardIpcEvent, ...args: unknown[]) { return handlers.get(channel)!(event, ...args); },
  });

  const calls = {
    capabilities: 0,
    appearance: 0,
    microphone: 0,
    microphones: [] as VoiceDesktopMicrophoneDevice[][],
    states: [] as unknown[],
    clientEvents: [] as unknown[],
    commandResults: [] as unknown[],
    loaded: 0,
    previews: [] as number[],
    saved: [] as unknown[],
  };
  registerVoiceAndSettingsIpc({
    ipcMain,
    isTrustedVoice: event => isTrustedIpc(event, voiceContents, origin),
    isTrustedSettings: event => isTrustedSettingsIpc(event, settingsContents),
    getCapabilities: () => { calls.capabilities++; return { pushToTalk: true }; },
    getAppearance: () => { calls.appearance++; return { translucency: 0.7 }; },
    getMicrophone: () => { calls.microphone++; return { deviceId: 'usb' }; },
    onMicrophones: devices => { calls.microphones.push(devices); },
    onState: value => { calls.states.push(value); },
    onClientEvent: value => { calls.clientEvents.push(value); },
    onCommandResult: value => { calls.commandResults.push(value); },
    loadSettings: () => { calls.loaded++; return { microphone: { deviceId: 'usb' } }; },
    previewAppearance: translucency => { calls.previews.push(translucency); },
    saveSettings: patch => { calls.saved.push(patch); return patch; },
  });

  const trustedVoiceEvent: GuardIpcEvent = { sender: voiceContents, senderFrame: voiceFrame };
  const trustedSettingsEvent: GuardIpcEvent = { sender: settingsContents, senderFrame: settingsFrame };
  const untrustedVoiceEvents: GuardIpcEvent[] = [
    { sender: settingsContents, senderFrame: settingsFrame },
    { sender: { ...voiceContents }, senderFrame: voiceFrame },
    { sender: voiceContents, senderFrame: { origin } },
    { sender: voiceContents, senderFrame: null },
  ];
  const untrustedSettingsEvents: GuardIpcEvent[] = [
    { sender: voiceContents, senderFrame: voiceFrame },
    { sender: { ...settingsContents }, senderFrame: settingsFrame },
    { sender: settingsContents, senderFrame: { origin: SETTINGS_ORIGIN, url: SETTINGS_URL } },
    { sender: settingsContents, senderFrame: null },
  ];

  for (const event of untrustedVoiceEvents) {
    assert.throws(() => ipcMain.invoke('voice:microphone', event), /Untrusted voice frame/);
    assert.throws(() => ipcMain.invoke('voice:capabilities', event), /Untrusted voice frame/);
    assert.throws(() => ipcMain.invoke('voice:appearance', event), /Untrusted voice frame/);
    ipcMain.emit('voice:microphones', event, [{ deviceId: 'usb', label: 'USB' }]);
    ipcMain.emit('voice:state', event, { phase: 'connected' });
    ipcMain.emit('voice:client-event', event, { errorClass: 'mic_error' });
    ipcMain.emit('voice:command-result', event, { id: 'cmd-1', confirmed: true });
  }
  assert.equal(calls.microphone, 0);
  assert.equal(calls.capabilities, 0);
  assert.equal(calls.appearance, 0);
  assert.deepEqual(calls.microphones, []);
  assert.deepEqual(calls.states, []);
  assert.deepEqual(calls.clientEvents, []);
  assert.deepEqual(calls.commandResults, []);

  assert.deepEqual(ipcMain.invoke('voice:microphone', trustedVoiceEvent), { deviceId: 'usb' });
  assert.deepEqual(ipcMain.invoke('voice:capabilities', trustedVoiceEvent), { pushToTalk: true });
  assert.deepEqual(ipcMain.invoke('voice:appearance', trustedVoiceEvent), { translucency: 0.7 });
  ipcMain.emit('voice:microphones', trustedVoiceEvent, [{ deviceId: 'usb', label: 'USB', groupId: 'drop-me' }]);
  ipcMain.emit('voice:microphones', trustedVoiceEvent, 'malformed');
  ipcMain.emit('voice:state', trustedVoiceEvent, { phase: 'connected' });
  ipcMain.emit('voice:client-event', trustedVoiceEvent, { errorClass: 'mic_error' });
  ipcMain.emit('voice:command-result', trustedVoiceEvent, { id: 'cmd-1', confirmed: true });
  assert.deepEqual(calls.microphones, [[{ deviceId: 'usb', label: 'USB' }]]);
  assert.deepEqual(calls.states, [{ phase: 'connected' }]);
  assert.deepEqual(calls.clientEvents, [{ errorClass: 'mic_error' }]);
  assert.deepEqual(calls.commandResults, [{ id: 'cmd-1', confirmed: true }]);

  for (const event of untrustedSettingsEvents) {
    assert.throws(() => ipcMain.invoke('settings:load', event), /Untrusted settings frame/);
    assert.throws(() => ipcMain.invoke('settings:save', event, { microphone: { deviceId: 'usb' } }), /Untrusted settings frame/);
    ipcMain.emit('settings:preview-appearance', event, { translucency: 0.5 });
  }
  assert.equal(calls.loaded, 0);
  assert.deepEqual(calls.saved, []);
  assert.deepEqual(calls.previews, []);

  assert.deepEqual(ipcMain.invoke('settings:load', trustedSettingsEvent), { microphone: { deviceId: 'usb' } });
  assert.deepEqual(ipcMain.invoke('settings:save', trustedSettingsEvent, { microphone: { deviceId: 'builtin' } }), { microphone: { deviceId: 'builtin' } });
  for (const bad of [null, { translucency: -0.1 }, { translucency: 1.1 }, { translucency: Number.NaN }, { translucency: '0.5' }]) {
    ipcMain.emit('settings:preview-appearance', trustedSettingsEvent, bad);
  }
  ipcMain.emit('settings:preview-appearance', trustedSettingsEvent, { translucency: 0.4 });
  assert.deepEqual(calls.previews, [0.4]);

  let mediaTouched = 0;
  const f = fixture(
    { microphone: { deviceId: 'usb' }, microphones: [{ deviceId: 'usb', label: 'USB input' }] },
    {
      navigator: {
        mediaDevices: {
          getUserMedia() { mediaTouched++; throw new Error('Settings must not call getUserMedia'); },
          enumerateDevices() { mediaTouched++; throw new Error('Settings must not call enumerateDevices'); },
        },
      },
    },
  );
  await flush();
  f.update([{ deviceId: 'builtin', label: 'Built-in input' }]);
  f.get('settingsForm').listeners.submit({ preventDefault() {} });
  await flush();
  f.get('resetButton').listeners.click();
  await flush();
  assert.equal(mediaTouched, 0);
});
