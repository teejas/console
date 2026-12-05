import path from 'node:path';
import { loadPrivateFile } from '../../voice/src/config.mjs';
import { pinnedCallbackUrl, validCallbackPort } from './canvas-spool.mjs';

/** Explicit operator configuration only; never persist token material or its path. */
export function createCanvasStatusNotifier({ tokenFile, callbackPort = undefined, fetchImpl = fetch,
  log = event => process.stderr.write(`${event}\n`) } = {}) {
  const warned = new Set();
  const diagnostic = event => { if (!warned.has(event)) { warned.add(event); try { log(event); } catch {} } };
  return async (item, status) => {
    if (!item.statusCallbackUrl) return;
    if (!validCallbackPort(callbackPort)) { diagnostic('canvas_callback_disabled'); return; }
    if (!pinnedCallbackUrl(item.statusCallbackUrl, callbackPort)) { diagnostic('canvas_callback_invalid_url'); return; }
    let token;
    try {
      if (typeof tokenFile !== 'string' || !path.isAbsolute(tokenFile)) throw new Error();
      token = loadPrivateFile(tokenFile, { label: 'canvas callback token', exactMode: 0o600, requireOwner: true,
        validate: content => /^[\x21-\x7e]{1,4096}$/.test(content.trim()) }).trim();
    } catch { diagnostic('canvas_callback_disabled'); return; }
    try {
      const response = await fetchImpl(item.statusCallbackUrl, {
        method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ actionId: item.actionId, canvasId: item.canvasId, status }),
        signal: AbortSignal.timeout(1000), redirect: 'error',
      });
      // Includes late 404s after voice tracking expires: delivery is already durable.
      if (!response.ok) diagnostic('canvas_callback_failed');
      await response.body?.cancel?.();
    } catch { diagnostic('canvas_callback_failed'); }
  };
}
