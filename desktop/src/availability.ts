import type { AvailabilityCheckOptions } from './types.d.ts';

export function createAvailabilityCheck({ shouldCheck, check, disconnect, offline }: AvailabilityCheckOptions): () => Promise<void> {
  let running = false;
  let failures = 0;
  return async () => {
    if (running) return;
    if (!shouldCheck()) { failures = 0; return; }
    running = true;
    try {
      let available = false;
      try { available = await check(); } catch {}
      if (available) { failures = 0; return; }
      if (++failures < 2 || !shouldCheck()) return;
      await disconnect();
      if (shouldCheck()) await offline();
      failures = 0;
    } finally { running = false; }
  };
}
