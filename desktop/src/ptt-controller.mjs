import { initialPttState, micState, transitionPtt } from './ptt.mjs';

export function createPttController({ settings, isConnected, applyMicState, onDisconnectedHold,
  now = () => performance.now(), setTimer = setTimeout, clearTimer = clearTimeout }) {
  let state = initialPttState();
  let timer;
  let disconnectedTimer;
  const clearDisconnectedTimer = () => {
    if (disconnectedTimer === undefined) return;
    clearTimer(disconnectedTimer);
    disconnectedTimer = undefined;
  };
  const step = event => {
    if (event.type === 'reset') clearDisconnectedTimer();
    if (!isConnected() && event.type !== 'reset') {
      if (!onDisconnectedHold) return;
      if (event.type === 'down') {
        if (disconnectedTimer === undefined) {
          disconnectedTimer = setTimer(() => {
            disconnectedTimer = undefined;
            if (!isConnected()) onDisconnectedHold();
          }, Math.max(1, Math.min(settings.holdDelayMs, settings.maxHoldMs)));
        }
      } else if (event.type === 'up' || event.type === 'cancel') {
        clearDisconnectedTimer();
      }
      return;
    }
    clearDisconnectedTimer();
    const next = transitionPtt(state, { ...event, now: now() }, settings);
    const changed = next !== state;
    if (!changed && event.type !== 'tick') return;
    state = next;
    clearTimer(timer);
    timer = undefined;
    if (state.held && !state.blocked) {
      const deadline = state.downAt + (state.active ? settings.maxHoldMs : Math.min(settings.holdDelayMs, settings.maxHoldMs));
      timer = setTimer(() => step({ type: 'tick' }), Math.max(1, Math.ceil(deadline - now())));
    }
    if (changed) applyMicState(micState(state));
  };
  return Object.freeze({
    handle: type => step({ type }),
    toggle: muted => step({ type: 'toggle-latch', muted }),
    reset: () => step({ type: 'reset' }),
    snapshot: () => ({ ...state }),
  });
}
