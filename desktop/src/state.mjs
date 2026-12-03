export const initialState = Object.freeze({ phase: 'idle', muted: true, pttActive: false, shortcutRegistered: false, quitting: false, latched: false, pttAvailable: false });

export function validReport(value) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).every(key => ['phase', 'muted', 'pttActive', 'userAction'].includes(key))
    && ['idle', 'connecting', 'connected', 'closing'].includes(value.phase)
    && typeof value.muted === 'boolean' && typeof value.pttActive === 'boolean' && !(value.muted && value.pttActive)
    && (value.userAction === undefined || value.userAction === 'toggle-mute');
}

export function transition(state, event) {
  switch (event.type) {
    case 'report':
      return { state: validReport(event.value) ? { ...state, phase: event.value.phase, muted: event.value.muted, pttActive: event.value.pttActive } : state,
        commands: validReport(event.value) && event.value.userAction === 'toggle-mute' && state.phase === 'connected' && !state.quitting ? ['toggle-mute'] : [] };
    case 'toggle-mute':
      // The renderer reports actual mic state; never display an optimistic unmute.
      return { state, commands: state.phase === 'connected' && !state.quitting ? ['toggle-mute'] : [] };
    case 'disconnect':
      return { state, commands: state.phase !== 'idle' && !state.quitting ? ['disconnect'] : [] };
    case 'shortcut':
      return { state: { ...state, shortcutRegistered: event.registered === true }, commands: [] };
    case 'unavailable':
      return { state: { ...state, phase: 'idle', muted: true, pttActive: false, latched: false }, commands: [] };
    case 'quit':
      return { state: { ...state, quitting: true }, commands: state.phase === 'idle' ? [] : ['disconnect'] };
    default: return { state, commands: [] };
  }
}

export function trayState(state) {
  if (state.phase !== 'connected') return 'Disconnected';
  return state.muted ? 'Muted' : state.latched ? 'Latched' : 'Live Mic';
}

export function shortcutWarning(state, shortcut) {
  return state.pttAvailable || !shortcut || state.shortcutRegistered ? '' : `Mute shortcut unavailable: ${shortcut}. Change muteShortcut in config and restart.`;
}
