export function initialPttState() {
  return { held: false, blocked: false, active: false, latched: false, downAt: null, lastTapAt: null };
}

export function micState(state) {
  return { muted: !(state.active || state.latched), pttActive: state.active && !state.latched, latched: state.latched };
}

// All time comes from a monotonic caller clock; no Electron or hardware access.
export function transitionPtt(state, event, { holdDelayMs, doubleTapMs, maxHoldMs }) {
  const now = event.now;
  switch (event.type) {
    case 'reset': return initialPttState();
    case 'cancel':
      return { ...state, blocked: true, active: false, latched: false, lastTapAt: null };
    case 'toggle-latch':
      return { ...initialPttState(), latched: event.muted === true };
    case 'down':
      if (state.held) return state;
      return { ...state, held: true, blocked: false, active: holdDelayMs === 0, downAt: now };
    case 'tick':
      if (!state.held || state.blocked) return state;
      if (now - state.downAt >= maxHoldMs) {
        return { ...state, blocked: true, active: false, latched: false, lastTapAt: null };
      }
      if (!state.active && now - state.downAt >= holdDelayMs) return { ...state, active: true };
      return state;
    case 'up': {
      if (!state.held) return state.blocked ? { ...state, blocked: false } : state;
      const expired = now - state.downAt >= maxHoldMs;
      const tap = !expired && !state.blocked && !state.active
        && now - state.downAt < holdDelayMs && now - state.downAt <= doubleTapMs;
      const doubleTap = tap && state.lastTapAt !== null && now - state.lastTapAt <= doubleTapMs;
      return { ...state, held: false, blocked: false, active: false, downAt: null,
        latched: expired ? false : doubleTap ? !state.latched : state.latched,
        lastTapAt: tap && !doubleTap ? now : null };
    }
    default: return state;
  }
}
