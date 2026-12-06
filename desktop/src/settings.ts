import type {
  DesktopSettingsPatch,
  DesktopSettingsSnapshot,
  VoiceDesktopMicrophoneDevice,
} from './types.d.ts';

const api = window.consoleDesktopSettings!;
const $ = (id: string): HTMLElement => document.getElementById(id)!;
const $input = (id: string): HTMLInputElement => document.getElementById(id) as HTMLInputElement;
const $button = (id: string): HTMLButtonElement => document.getElementById(id) as HTMLButtonElement;

const DEFAULTS = {
  translucency: 0.7,
  microphone: 'default',
  modifier: 'either',
  holdDelayMs: 180,
  doubleTapMs: 300,
  muteShortcut: 'CommandOrControl+Alt+Shift+M',
} as const;

function setStatus(message: string, isError = false): void {
  const el = $('status');
  el.textContent = message;
  el.className = isError ? 'status error' : 'status';
}

function applyLocalAppearance(translucency: number): void {
  const t = Math.min(1, Math.max(0, Number(translucency) || 0));
  const round4 = (value: number): number => Math.round(value * 10000) / 10000;
  const root = document.documentElement.style;
  root.setProperty('--bg-alpha', String(round4(Math.pow(1 - t, 1.5))));
  root.setProperty('--panel-alpha', String(round4(1 - t)));
  root.setProperty('--control-alpha', String(round4(Math.pow(1 - t, 0.65))));
  root.setProperty('--border-alpha', String(round4(0.2 * (1 - t))));
  $('translucencyValue').textContent = `${Math.round(t * 100)}%`;
}

let microphoneDevices: readonly VoiceDesktopMicrophoneDevice[] = [];
const microphoneSelect = (): HTMLSelectElement => document.getElementById('microphone') as HTMLSelectElement;
function renderMicrophones(devices: readonly VoiceDesktopMicrophoneDevice[], selected = microphoneSelect().value || DEFAULTS.microphone): void {
  microphoneDevices = Array.isArray(devices) ? devices : [];
  const select = microphoneSelect();
  const option = (value: string, label: string): HTMLOptionElement => {
    const node = document.createElement('option');
    node.value = value;
    node.textContent = label;
    return node;
  };
  select.replaceChildren(option('default', 'System default'));
  for (const device of microphoneDevices) select.append(option(device.deviceId, device.label || 'Microphone'));
  const missing = selected !== 'default' && !microphoneDevices.some(d => d.deviceId === selected);
  if (missing) select.append(option(selected, 'Saved microphone (unavailable)'));
  select.value = selected;
  $('microphoneHint').textContent = missing ? 'Selected microphone is unavailable. System default will be used until it returns.'
    : microphoneDevices.length ? 'Changes apply when saved. Active calls stay connected.' : 'Connect once to show microphone names.';
}
function populate(settings: DesktopSettingsSnapshot): void {
  renderMicrophones(settings.microphones || microphoneDevices, settings.microphone?.deviceId || DEFAULTS.microphone);
  const translucency = settings.appearance?.translucency ?? DEFAULTS.translucency;
  $input('translucency').value = String(translucency);
  applyLocalAppearance(translucency);
  $input('modifier').value = settings.ptt?.modifier ?? DEFAULTS.modifier;
  $input('holdDelayMs').value = String(settings.ptt?.holdDelayMs ?? DEFAULTS.holdDelayMs);
  $input('doubleTapMs').value = String(settings.ptt?.doubleTapMs ?? DEFAULTS.doubleTapMs);
  $input('muteShortcut').value = settings.muteShortcut ?? '';
  $('maxHoldMs').textContent = String(settings.ptt?.maxHoldMs ?? 60000);
}

function readInteger(id: string, label: string): number {
  const raw = $input(id).value.trim();
  if (!/^\d+$/.test(raw)) throw new Error(`${label} must be a whole number.`);
  return Number.parseInt(raw, 10);
}

function collectPatch(): DesktopSettingsPatch {
  const shortcut = $input('muteShortcut').value.trim();
  return {
    appearance: { translucency: Number($input('translucency').value) },
    microphone: { deviceId: microphoneSelect().value },
    ptt: {
      modifier: $input('modifier').value,
      holdDelayMs: readInteger('holdDelayMs', 'Activation delay'),
      doubleTapMs: readInteger('doubleTapMs', 'Double-tap window'),
    },
    muteShortcut: shortcut === '' ? null : shortcut,
  };
}

async function savePatch(patch: DesktopSettingsPatch, successMessage: string, syncAll = true): Promise<void> {
  $button('saveButton').disabled = true;
  $button('resetButton').disabled = true;
  try {
    const saved = await api.save(patch);
    if (syncAll) {
      populate(saved);
    } else {
      const translucency = saved.appearance?.translucency ?? DEFAULTS.translucency;
      $input('translucency').value = String(translucency);
      applyLocalAppearance(translucency);
    }
    setStatus(successMessage);
  } catch (error) {
    const message = error instanceof Error ? error.message
      : (typeof error === 'object' && error !== null && 'message' in error && typeof error.message === 'string' ? error.message : '');
    setStatus(message.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '') || 'Could not save settings.', true);
  } finally {
    $button('saveButton').disabled = false;
    $button('resetButton').disabled = false;
  }
}

$('translucency').addEventListener('input', () => {
  const value = Number($input('translucency').value);
  applyLocalAppearance(value);
  api.previewAppearance(value);
});

$('translucency').addEventListener('change', () => {
  const value = Number($input('translucency').value);
  void savePatch({ appearance: { translucency: value } }, 'Translucency saved.', false);
});

$('settingsForm').addEventListener('submit', event => {
  event.preventDefault();
  try {
    void savePatch(collectPatch(), 'Settings saved and applied.');
  } catch (error) {
    setStatus(error instanceof Error ? error.message : String(error), true);
  }
});

$('resetButton').addEventListener('click', () => {
  const patch: DesktopSettingsPatch = {
    appearance: { translucency: DEFAULTS.translucency },
    microphone: { deviceId: DEFAULTS.microphone },
    ptt: {
      modifier: DEFAULTS.modifier,
      holdDelayMs: DEFAULTS.holdDelayMs,
      doubleTapMs: DEFAULTS.doubleTapMs,
    },
    muteShortcut: DEFAULTS.muteShortcut,
  };
  applyLocalAppearance(DEFAULTS.translucency);
  api.previewAppearance(DEFAULTS.translucency);
  void savePatch(patch, 'Defaults restored and saved.');
});

api.onMicrophones?.(devices => renderMicrophones(devices));
void api.load().then(populate).catch(() => setStatus('Could not load settings.', true));
