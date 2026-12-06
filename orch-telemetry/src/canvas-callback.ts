import type { CanvasInput } from './types.ts';
export type CallbackFetch = (url: string, init: RequestInit & { signal: AbortSignal }) => Promise<{ ok: boolean; body?: { cancel?: () => Promise<unknown> } | null }>;
import path from 'node:path';
import { loadPrivateFile } from '../../voice/src/config.mjs';
import { pinnedCallbackUrl, validCallbackPort } from './canvas-spool.ts';

export function createCanvasStatusNotifier({ tokenFile, callbackPort = undefined, fetchImpl = fetch,
  timeoutMs = 1000, log = (event: string) => process.stderr.write(`${event}\n`) }: { tokenFile?: string; callbackPort?: unknown; fetchImpl?: CallbackFetch; timeoutMs?: number; log?: (event: string) => unknown } = {}) {
  const warned = new Set<string>();
  const diagnostic = (event: string) => { if (!warned.has(event)) { warned.add(event); try { log(event); } catch {} } };
  return async (item: Pick<CanvasInput, 'actionId' | 'canvasId' | 'statusCallbackUrl'>, status: string) => {
    if (!item.statusCallbackUrl) return;
    if (!validCallbackPort(callbackPort)) { diagnostic('canvas_callback_disabled'); return; }
    if (!pinnedCallbackUrl(item.statusCallbackUrl, callbackPort)) { diagnostic('canvas_callback_invalid_url'); return; }
    let token;
    try {
      if (typeof tokenFile !== 'string' || !path.isAbsolute(tokenFile)) throw new Error();
      token = loadPrivateFile(tokenFile, { label: 'canvas callback token', exactMode: 0o600, requireOwner: true,
        validate: (content: string) => /^[\x21-\x7e]{1,4096}$/.test(content.trim()) }).trim();
    } catch { diagnostic('canvas_callback_disabled'); return; }
    try {
      const response = await fetchImpl(item.statusCallbackUrl, {
        method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ actionId: item.actionId, canvasId: item.canvasId, status }),
        signal: AbortSignal.timeout(timeoutMs), redirect: 'error',
      });
      if (!response.ok) diagnostic('canvas_callback_failed');
      await response.body?.cancel?.();
    } catch { diagnostic('canvas_callback_failed'); }
  };
}
