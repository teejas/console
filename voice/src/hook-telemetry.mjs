// Ephemeral hooks cannot wait for the SDK's periodic exporter. Keep draining
// within the command-hook deadline, and never change a tool policy decision.
/** @param {{ flush: (options?: { timeoutMs?: number }) => Promise<unknown>, close: (options?: { timeoutMs?: number }) => Promise<unknown> }} telemetry */
export async function closeHookTelemetry(telemetry) {
  try { await telemetry.flush({ timeoutMs: 200 }); } catch {}
  try { await telemetry.close({ timeoutMs: 200 }); } catch {}
}
