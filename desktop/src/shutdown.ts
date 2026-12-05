import type { ShutdownOptions, TimerHandle } from './types.d.ts';

export function createShutdown({ disconnect, timeoutMs = 25000, setTimer = setTimeout, clearTimer = clearTimeout }: ShutdownOptions): () => Promise<boolean> {
  let pending: Promise<boolean> | undefined;
  return () => {
    if (pending) return pending;
    pending = (async () => {
      let timer: TimerHandle;
      try {
        return await Promise.race([
          Promise.resolve().then(disconnect).then(confirmed => confirmed === true, () => false),
          new Promise<boolean>(resolve => { timer = setTimer(() => resolve(false), timeoutMs); }),
        ]);
      } finally { clearTimer(timer); }
    })();
    return pending;
  };
}
