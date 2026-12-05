import type { TrayState, VoicePhase, VoiceReport, VoiceState, VoiceStateEvent, VoiceTransitionResult } from './types.d.ts';

const VALID_PHASES: ReadonlySet<string> = new Set<VoicePhase>(['idle', 'connecting', 'connected', 'closing']);
const VALID_REPORT_KEYS: ReadonlySet<string> = new Set(['phase', 'muted', 'pttActive', 'userAction']);

export const initialState: VoiceState = Object.freeze({
  phase: 'idle',
  muted: true,
  pttActive: false,
  shortcutRegistered: false,
  quitting: false,
  latched: false,
  pttAvailable: false,
});

export function validReport(value: unknown): value is VoiceReport {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return Object.keys(record).every(key => VALID_REPORT_KEYS.has(key))
    && typeof record.phase === 'string' && VALID_PHASES.has(record.phase)
    && typeof record.muted === 'boolean' && typeof record.pttActive === 'boolean' && !(record.muted && record.pttActive)
    && (record.userAction === undefined || record.userAction === 'toggle-mute');
}

export function transition(state: VoiceState, event: VoiceStateEvent): VoiceTransitionResult {
  switch (event.type) {
    case 'report': {
      const reportValue = 'value' in event ? event.value : undefined;
      return {
        state: validReport(reportValue) ? { ...state, phase: reportValue.phase, muted: reportValue.muted, pttActive: reportValue.pttActive } : state,
        commands: validReport(reportValue) && reportValue.userAction === 'toggle-mute' && state.phase === 'connected' && !state.quitting ? ['toggle-mute'] : [],
      };
    }
    case 'toggle-mute':
      return { state, commands: state.phase === 'connected' && !state.quitting ? ['toggle-mute'] : [] };
    case 'disconnect':
      return { state, commands: state.phase !== 'idle' && !state.quitting ? ['disconnect'] : [] };
    case 'shortcut':
      return { state: { ...state, shortcutRegistered: 'registered' in event && event.registered === true }, commands: [] };
    case 'unavailable':
      return { state: { ...state, phase: 'idle', muted: true, pttActive: false, latched: false }, commands: [] };
    case 'quit':
      return { state: { ...state, quitting: true }, commands: state.phase === 'idle' ? [] : ['disconnect'] };
    default: return { state, commands: [] };
  }
}

export function trayState(state: VoiceState): TrayState {
  if (state.phase !== 'connected') return 'Disconnected';
  return state.muted ? 'Muted' : state.latched ? 'Latched' : 'Live Mic';
}

export function shortcutWarning(state: VoiceState, shortcut: string | null | undefined): string {
  return state.pttAvailable || !shortcut || state.shortcutRegistered ? '' : `Mute shortcut unavailable: ${shortcut}. Change muteShortcut in config and restart.`;
}
