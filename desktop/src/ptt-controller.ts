import { initialPttState, micState, transitionPtt } from './ptt.ts';
import type {
  PttController,
  PttControllerOptions,
  PttEvent,
  PttHelperEventType,
  PttState,
  TimerHandle,
} from './types.d.ts';

type ControllerStepEvent =
  | { type: PttHelperEventType }
  | { type: 'tick' }
  | { type: 'reset' }
  | { type: 'toggle-latch'; muted?: boolean };

export function createPttController({
  settings,
  isConnected,
  applyMicState,
  onDisconnectedHold,
  now = () => performance.now(),
  setTimer = setTimeout,
  clearTimer = clearTimeout,
}: PttControllerOptions): PttController {
  let state: PttState = initialPttState();
  let timer: TimerHandle;
  let disconnectedTimer: TimerHandle;
  const clearDisconnectedTimer = (): void => {
    if (disconnectedTimer === undefined) return;
    clearTimer(disconnectedTimer);
    disconnectedTimer = undefined;
  };
  const step = (event: ControllerStepEvent): void => {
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
    const pttEvent: PttEvent = { ...event, now: now() };
    const next = transitionPtt(state, pttEvent, settings);
    const changed = next !== state;
    if (!changed && event.type !== 'tick') return;
    state = next;
    clearTimer(timer);
    timer = undefined;
    if (state.held && !state.blocked && state.downAt !== null) {
      const deadline = state.downAt + (state.active ? settings.maxHoldMs : Math.min(settings.holdDelayMs, settings.maxHoldMs));
      timer = setTimer(() => step({ type: 'tick' }), Math.max(1, Math.ceil(deadline - now())));
    }
    if (changed) applyMicState(micState(state));
  };
  return Object.freeze({
    handle: (type: PttHelperEventType) => step({ type }),
    toggle: (muted?: boolean) => step({ type: 'toggle-latch', muted }),
    reset: () => step({ type: 'reset' }),
    snapshot: () => ({ ...state }),
  });
}
