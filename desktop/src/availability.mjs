// Two missed health checks trigger a bounded close before showing the offline page.
export function createAvailabilityCheck({ shouldCheck, check, disconnect, offline }) {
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
