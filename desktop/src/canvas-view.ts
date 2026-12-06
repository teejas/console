import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createParser } from 'eventsource-parser';
import { computePanelLayout, createCanvasWindowLayout, DEFAULT_PANEL_WIDTH, normalizePanelWidth } from './canvas-layout.ts';
import {
  CANVAS_FRAME_CSP,
  CANVAS_HOST_CSP,
  CANVAS_HOST_URL,
  installCanvasSessionGuards,
  installCanvasViewGuards,
  isTrustedCanvasIpc,
  isValidCanvasId,
  isValidCanvasInstanceId,
  parseCanvasFrameUrl,
  validateCanvasActionStatus,
  validateCanvasInteractionEvent,
  validateCanvasInteractionMeta,
  validateCanvasInteractionsMeta,
  wrapCanvasFrameHtml,
} from './canvas-security.ts';
import type {
  CanvasActionStatus,
  CanvasActionStatusValue,
  CanvasActionSubmitBody,
  CanvasActionSubmitResult,
  CanvasClient,
  CanvasClientOptions,
  CanvasCommitTransferResult,
  CanvasContentViewLike,
  CanvasControllerSnapshot,
  CanvasDetachedMeta,
  CanvasHostAssetEntry,
  CanvasHostHandlers,
  CanvasHostRole,
  CanvasHostStateReport,
  CanvasHostWebContents,
  CanvasInteractionReceipt,
  CanvasManager,
  CanvasManagerChange,
  CanvasManagerOptions,
  CanvasNarrationTarget,
  CanvasNavigatePayload,
  CanvasNavigateResult,
  CanvasOpenEntry,
  CanvasPlacementHandlers,
  CanvasPresentation,
  CanvasRecord,
  CanvasRegisteredHost,
  CanvasSessionLike,
  CanvasSnapshotItem,
  CanvasSseEvent,
  CanvasSseParser,
  CanvasTransferDirection,
  CanvasTransferState,
  CanvasValidatedState,
  CanvasViewController,
  CanvasViewControllerOptions,
  CanvasVisibleRecord,
  CanvasWebContentsViewLike,
  GuardIpcEvent,
  IntervalHandle,
  RectBounds,
  TimerHandle,
} from './types.d.ts';

export const CANVAS_DRAG_TIMEOUT_MS = 10_000;
export const CANVAS_NAVIGATION_TIMEOUT_MS = 2500;
const SCRIM_CSS = 'html::after { content: ""; position: fixed; inset: 0; z-index: 2147483647; background: rgba(0, 0, 0, 0.12); pointer-events: none; }';

export { COLLAPSED_WIDTH, DETACHED_RAIL_WIDTH, MIN_PANEL_WIDTH, MAX_PANEL_WIDTH, computePanelLayout } from './canvas-layout.ts';

function unrefTimer(handle: unknown): void {
  if (handle && typeof handle === 'object' && 'unref' in handle && typeof handle.unref === 'function') {
    handle.unref();
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

export function computeCanvasBounds({ width, height, openCount, collapsed }: {
  width: number;
  height: number;
  openCount: number;
  collapsed: boolean;
}): { visible: boolean; bounds: RectBounds } {
  const { canvasVisible, canvasBounds } = computePanelLayout({ width, height, openCount, collapsed });
  return { visible: canvasVisible, bounds: canvasBounds };
}

export function createSseParser(onEvent: (event: CanvasSseEvent) => void): CanvasSseParser {
  const parser = createParser({
    onEvent: ({ event, data }) => onEvent({ event: event || 'message', data }),
  });
  return {
    push(chunk: string) { parser.feed(chunk); },
    end() { parser.reset(); },
  };
}

function normalizeCanvasRecord(raw: unknown): CanvasRecord | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  if (!isValidCanvasId(rec.id) || typeof rec.html !== 'string') return null;
  if (rec.instanceId !== undefined && !isValidCanvasInstanceId(rec.instanceId)) return null;
  const title = typeof rec.title === 'string' && rec.title.trim() ? rec.title.trim().slice(0, 160) : rec.id;
  const htmlRevision = typeof rec.htmlRevision === 'number' && Number.isInteger(rec.htmlRevision) && rec.htmlRevision >= 1 ? rec.htmlRevision : 1;
  const dataRevision = typeof rec.dataRevision === 'number' && Number.isInteger(rec.dataRevision) && rec.dataRevision >= 0 ? rec.dataRevision : 0;
  const pageCountRaw = rec.pageCount;
  const hasManifest = rec.hasManifest === true
    && typeof pageCountRaw === 'number' && Number.isInteger(pageCountRaw) && pageCountRaw >= 1 && pageCountRaw <= 200;
  return {
    id: rec.id,
    instanceId: rec.instanceId ?? null,
    revision: typeof rec.revision === 'number' && Number.isSafeInteger(rec.revision) && rec.revision >= 1 ? rec.revision : htmlRevision + dataRevision,
    title,
    html: rec.html,
    data: rec.data === undefined ? null : rec.data,
    pinned: rec.pinned === true,
    htmlRevision,
    dataRevision,
    hasManifest,
    pageCount: hasManifest ? pageCountRaw : 0,
    interactions: validateCanvasInteractionsMeta(rec.interactions),
    createdAtMs: typeof rec.createdAtMs === 'number' && Number.isFinite(rec.createdAtMs) ? rec.createdAtMs : 0,
    updatedAtMs: typeof rec.updatedAtMs === 'number' && Number.isFinite(rec.updatedAtMs) ? rec.updatedAtMs : 0,
    expiresAtMs: typeof rec.expiresAtMs === 'number' && Number.isFinite(rec.expiresAtMs) ? rec.expiresAtMs : 0,
  };
}

export async function loadCanvasHostAssets(baseUrl: string | URL = import.meta.url): Promise<Map<string, CanvasHostAssetEntry>> {
  const [html, css, js] = await Promise.all([
    readFile(new URL('./canvas-host.html', baseUrl), 'utf8'),
    readFile(new URL('./canvas-host.css', baseUrl), 'utf8'),
    readFile(new URL('./canvas-host.js', baseUrl), 'utf8'),
  ]);
  return new Map<string, CanvasHostAssetEntry>([
    [CANVAS_HOST_URL, {
      body: html,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': CANVAS_HOST_CSP,
        'X-Content-Type-Options': 'nosniff',
        'X-DNS-Prefetch-Control': 'off',
        'Cache-Control': 'no-store',
      },
    }],
    [`${CANVAS_HOST_URL}index.html`, {
      body: html,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': CANVAS_HOST_CSP,
        'X-Content-Type-Options': 'nosniff',
        'X-DNS-Prefetch-Control': 'off',
        'Cache-Control': 'no-store',
      },
    }],
    [`${CANVAS_HOST_URL}canvas-host.css`, {
      body: css,
      headers: {
        'Content-Type': 'text/css; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
      },
    }],
    [`${CANVAS_HOST_URL}canvas-host.js`, {
      body: js,
      headers: {
        'Content-Type': 'text/javascript; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
      },
    }],
  ]);
}

export function createCanvasProtocolHandler({ getHostAssets, getCanvasHtml }: {
  getHostAssets: () => Map<string, CanvasHostAssetEntry> | null | undefined;
  getCanvasHtml: (id: string, rev: number | null) => string | null;
}): (request: { url: string }) => Response {
  return request => {
    const assets = getHostAssets();
    const asset = assets?.get(request.url);
    if (asset) return new Response(asset.body, { status: 200, headers: asset.headers });
    const frame = parseCanvasFrameUrl(request.url);
    if (frame) {
      const html = getCanvasHtml(frame.id, frame.rev);
      if (typeof html !== 'string') return new Response('Not found', { status: 404 });
      return new Response(wrapCanvasFrameHtml(html), {
        status: 200,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': CANVAS_FRAME_CSP,
          'X-Content-Type-Options': 'nosniff',
          'X-DNS-Prefetch-Control': 'off',
          'Cache-Control': 'no-store',
          'Referrer-Policy': 'no-referrer',
        },
      });
    }
    return new Response('Not found', { status: 404 });
  };
}

export function createCanvasClient<TTimer = TimerHandle>({
  origin,
  fetchImpl = fetch,
  onSnapshot = (_list, _actionStatuses = null) => {},
  getOpenCanvases = null,
  onRender = () => {},
  onSetData = () => {},
  onNavigate = _navigation => {},
  onDismiss = _payload => {},
  onChirp = () => {},
  onActionStatus = _status => {},
  onClose = () => {},
  onMissing = () => {},
  onError = () => {},
  retryBaseMs = 1000,
  retryMaxMs = 15_000,
  missingRetryMs = 30_000,
  setTimer = setTimeout as unknown as (fn: () => void, ms: number) => TTimer,
  clearTimer = clearTimeout as unknown as (timer: TTimer | undefined) => void,
}: CanvasClientOptions<TTimer>): CanvasClient {
  let stopped = false;
  let running = false;
  let controller: AbortController | null = null;
  let retryTimer: TTimer | undefined;
  let retryDelayMs = retryBaseMs;
  let connectionGeneration = 0;
  let viewId: string | null = null;
  let queuedOpenKey: string | null = null;
  let openReports: Promise<boolean> = Promise.resolve(true);

  function reportOpenCanvases(canvases: CanvasOpenEntry[], { force = false }: { force?: boolean } = {}): Promise<boolean> {
    const lease = viewId;
    if (stopped || !lease || !controller) return Promise.resolve(false);
    const body = JSON.stringify({ viewId: lease, canvases });
    if (!force && body === queuedOpenKey) return openReports;
    queuedOpenKey = body;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]);
    openReports = openReports.then(async () => {
      if (stopped || viewId !== lease) return false;
      try {
        const response = await fetchImpl(`${origin}/api/canvas/open`, {
          method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin },
          body, redirect: 'error', cache: 'no-store', signal,
        });
        void response.body?.cancel?.().catch(() => {});
        if (response.ok) return true;
      } catch {}
      if (!stopped && viewId === lease) {
        controller?.abort();
        scheduleRetry(retryBaseMs);
      }
      return false;
    });
    return openReports;
  }

  function scheduleRetry(delayMs: number): void {
    if (stopped) return;
    clearTimer(retryTimer);
    retryTimer = setTimer(() => {
      retryTimer = undefined;
      void connect();
    }, delayMs);
    unrefTimer(retryTimer);
  }

  function handleSseEvent({ event, data }: CanvasSseEvent, generation: number): void {
    if (stopped || generation !== connectionGeneration || controller?.signal.aborted) return;
    let parsed: unknown;
    try { parsed = JSON.parse(data); } catch { return; }
    const payload = asRecord(parsed);
    if (!payload) return;
    if (event === 'snapshot' && Array.isArray(payload.canvases)) {
      viewId = typeof payload.viewId === 'string' && /^[a-f0-9]{32}$/.test(payload.viewId) ? payload.viewId : null;
      queuedOpenKey = null;
      onSnapshot(payload.canvases, Array.isArray(payload.actionStatuses) ? payload.actionStatuses : null);
      if (typeof getOpenCanvases === 'function') void reportOpenCanvases(getOpenCanvases());
      if (Array.isArray(payload.navigations)) {
        for (const navigation of payload.navigations) onNavigate(navigation);
      }
      if (Array.isArray(payload.actionStatuses)) {
        for (const status of payload.actionStatuses) onActionStatus(status);
      }
    } else if (event === 'render' && payload.canvas) {
      onRender(payload.canvas, typeof payload.evicted === 'string' ? payload.evicted : null);
    } else if (event === 'set-data' && isValidCanvasId(payload.id)) {
      onSetData(payload);
    } else if (event === 'navigate') {
      onNavigate(payload);
    } else if (event === 'dismiss' && isValidCanvasId(payload.id) && typeof payload.htmlRevision === 'number' && Number.isSafeInteger(payload.htmlRevision)) {
      onDismiss(payload);
    } else if (event === 'chirp') {
      onChirp();
    } else if (event === 'action-status') {
      onActionStatus(payload);
    } else if (event === 'close' && isValidCanvasId(payload.id)) {
      onClose(payload.id);
    }
  }

  async function readSseBody(
    body: ReadableStream<Uint8Array | string> | AsyncIterable<Uint8Array | string>,
    generation: number,
  ): Promise<void> {
    const decoder = new TextDecoder();
    const parser = createSseParser(event => handleSseEvent(event, generation));
    if ('getReader' in body && typeof body.getReader === 'function') {
      const reader = body.getReader();
      try {
        while (!stopped && generation === connectionGeneration) {
          const { done, value } = await reader.read();
          if (done) break;
          parser.push(typeof value === 'string' ? value : decoder.decode(value, { stream: true }));
        }
      } finally {
        try { reader.releaseLock(); } catch {}
      }
    } else if (Symbol.asyncIterator in body) {
      for await (const chunk of body) {
        if (stopped || generation !== connectionGeneration) break;
        parser.push(typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true }));
      }
    }
    const tail = decoder.decode();
    if (tail) parser.push(tail);
    parser.end();
  }

  async function connect(): Promise<void> {
    if (stopped || running) return;
    running = true;
    controller = new AbortController();
    const signal = controller.signal;
    const generation = ++connectionGeneration;
    try {
      const eventsRes = await fetchImpl(`${origin}/api/canvas/events`, {
        method: 'GET',
        headers: { Accept: 'text/event-stream' },
        redirect: 'error',
        cache: 'no-store',
        signal,
      });
      if (stopped || signal.aborted || generation !== connectionGeneration) {
        await eventsRes.body?.cancel?.().catch(() => {});
        return;
      }
      if (eventsRes.status === 404) {
        await eventsRes.body?.cancel?.().catch(() => {});
        retryDelayMs = retryBaseMs;
        onMissing();
        scheduleRetry(missingRetryMs);
        return;
      }
      if (!eventsRes.ok || !eventsRes.body) {
        await eventsRes.body?.cancel?.().catch(() => {});
        throw new Error(`Canvas events returned ${eventsRes.status}`);
      }
      retryDelayMs = retryBaseMs;
      await readSseBody(eventsRes.body, generation);
      if (!stopped) scheduleRetry(retryBaseMs);
    } catch (error: unknown) {
      const errorName = error && typeof error === 'object' && 'name' in error ? error.name : undefined;
      if (!stopped && errorName !== 'AbortError') {
        onError(error);
        const delay = retryDelayMs;
        retryDelayMs = Math.min(retryMaxMs, retryDelayMs * 2);
        scheduleRetry(delay);
      }
    } finally {
      viewId = null;
      queuedOpenKey = null;
      running = false;
    }
  }

  return Object.freeze({
    start() {
      if (stopped) return;
      void connect();
    },
    stop() {
      stopped = true;
      connectionGeneration += 1;
      clearTimer(retryTimer);
      retryTimer = undefined;
      controller?.abort();
      controller = null;
    },
    reportOpenCanvases,
    reportState(state: CanvasHostStateReport): Promise<boolean> {
      if (stopped) return Promise.resolve(false);
      return fetchImpl(`${origin}/api/canvas/state`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: origin,
        },
        body: JSON.stringify(state),
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.timeout(5000),
      }).then(res => {
        void res.body?.cancel?.().catch(() => {});
        return res.ok;
      }).catch(() => false);
    },
    async submitAction(canvasId: string, body: unknown): Promise<CanvasInteractionReceipt> {
      if (stopped || !isValidCanvasId(canvasId)) {
        return { ok: false, status: 'unavailable', canvasId, reason: stopped ? 'client_stopped' : 'invalid_id' };
      }
      try {
        const res = await fetchImpl(`${origin}/api/canvas/${canvasId}/action`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Origin: origin,
          },
          body: JSON.stringify(body),
          redirect: 'error',
          cache: 'no-store',
          signal: AbortSignal.timeout(5000),
        });
        let parsed: Record<string, unknown> | null = null;
        try { parsed = asRecord(await res.json?.()); } catch {}
        if (res.ok && parsed?.ok === true) {
          return {
            ok: true,
            status: (typeof parsed.status === 'string' ? parsed.status : 'queued') as CanvasActionStatusValue,
            canvasId,
            ...(typeof parsed.actionId === 'string' ? { actionId: parsed.actionId } : {}),
            ...(typeof parsed.instanceId === 'string' ? { instanceId: parsed.instanceId } : {}),
            ...(typeof parsed.eventId === 'string' ? { eventId: parsed.eventId } : {}),
            ...(typeof parsed.reason === 'string' ? { reason: parsed.reason } : {}),
          };
        }
        const reason = typeof parsed?.reason === 'string' ? parsed.reason
          : (res.status === 503 ? 'spool_unavailable' : res.status === 429 ? 'rate_limited' : 'action_rejected');
        return {
          ok: false,
          status: res.status === 503 ? 'unavailable' : 'rejected',
          canvasId,
          reason,
        };
      } catch {
        return { ok: false, status: 'uncertain', canvasId, reason: 'network_error' };
      }
    },
  });
}

export function validateCanvasStatePayload(
  payload: unknown,
  getOwnedRecord: (id: string) => CanvasRecord | null | undefined,
): CanvasValidatedState | null {
  const rec = asRecord(payload);
  if (!rec) return null;
  for (const key of Object.keys(rec)) {
    if (key !== 'id' && key !== 'htmlRevision' && key !== 'page' && key !== 'navSeq' && key !== 'autoNarrate') return null;
  }
  const autoNarrate = rec.autoNarrate === undefined ? false : rec.autoNarrate;
  if (typeof autoNarrate !== 'boolean') return null;
  if (rec.id === null) {
    if ((rec.htmlRevision !== undefined && rec.htmlRevision !== null)
        || (rec.page !== undefined && rec.page !== null)
        || (rec.navSeq !== undefined && rec.navSeq !== null)) return null;
    return { id: null, htmlRevision: null, page: null, navSeq: null, autoNarrate: false, record: null };
  }
  if (!isValidCanvasId(rec.id)) return null;
  const record = getOwnedRecord(rec.id);
  if (!record) return null;
  if (typeof rec.htmlRevision !== 'number' || !Number.isSafeInteger(rec.htmlRevision) || rec.htmlRevision !== record.htmlRevision) return null;
  const rawPage = rec.page === undefined ? null : rec.page;
  let page: number | null = null;
  if (rawPage !== null) {
    if (typeof rawPage !== 'number' || !Number.isSafeInteger(rawPage) || rawPage < 1 || !record.hasManifest || rawPage > record.pageCount) return null;
    page = rawPage;
  }
  const rawNavSeq = rec.navSeq === undefined ? null : rec.navSeq;
  let navSeq: number | null = null;
  if (rawNavSeq !== null) {
    if (typeof rawNavSeq !== 'number' || !Number.isSafeInteger(rawNavSeq) || rawNavSeq < 0) return null;
    navSeq = rawNavSeq;
  }
  return { id: record.id, htmlRevision: record.htmlRevision, page, navSeq, autoNarrate, record };
}

interface DetachedNarrationState {
  eligible: boolean;
  focusSeq: number;
  navSeq: number | null;
  autoNarrate: boolean;
}

interface AttachedNarrationState {
  eligible: boolean;
  activeId: string | null;
  focusSeq: number;
  navSeq: number | null;
  autoNarrate: boolean;
}

type PlacementChannel = 'detach' | 'reattach' | 'focus' | 'transfer-ready' | 'retry';
type HostChannel = 'collapse' | 'resize' | 'pin' | 'close' | 'state';

export function createCanvasManager<TSession extends CanvasSessionLike = CanvasSessionLike>({
  canvasSession,
  ipcMain,
  loadHostAssets = loadCanvasHostAssets,
}: CanvasManagerOptions<TSession>): CanvasManager<TSession> {
  const canvases = new Map<string, CanvasRecord>();
  const presentations = new Map<string, CanvasPresentation>();
  const localPins = new Map<string, boolean>();
  const listeners = new Set<(change: CanvasManagerChange) => void>();
  const hosts = new Map<number, CanvasRegisteredHost>();
  const placementChannels = new Set<PlacementChannel>(['detach', 'reattach', 'focus', 'transfer-ready', 'retry']);
  const channels: ReadonlyArray<HostChannel | PlacementChannel> = ['collapse', 'resize', 'pin', 'close', 'state', ...placementChannels];
  const ipcListeners = new Map<string, (event: GuardIpcEvent, payload: unknown) => void>();
  const pageByKey = new Map<string, number>();
  const detachedNarration = new Map<string, DetachedNarrationState>();
  const inFlightActions = new Set<string>();
  const actionStatuses = new Map<string, CanvasActionStatus>();
  const RESOLVED_ACTION_STATUSES = new Set<CanvasActionStatusValue>(['applied', 'rejected', 'canceled', 'superseded', 'expired']);
  let placementHandlers: CanvasPlacementHandlers | null = null;
  let detachedNavigateHandler: ((payload: CanvasNavigatePayload) => boolean) | null = null;
  let actionSubmitter: ((req: { canvasId: string; body: CanvasActionSubmitBody }) => Promise<CanvasActionSubmitResult> | CanvasActionSubmitResult) | null = null;
  let stateObserver: ((state: CanvasHostStateReport, options?: { force?: boolean }) => void) | null = null;
  let focusSeq = 0;
  let attachedWindowVisible = true;
  let attachedNarration: AttachedNarrationState = { eligible: false, activeId: null, focusSeq: 0, navSeq: null, autoNarrate: false };
  let currentTarget: CanvasNarrationTarget | null = null;
  let hostAssets = new Map<string, CanvasHostAssetEntry>();
  let initPromise: Promise<void> | undefined;
  let destroyed = false;
  let nextHostGeneration = 0;
  let nextPlacementGeneration = 0;
  let attachedHost: CanvasRegisteredHost | null = null;

  function pageKey(record: CanvasRecord): string {
    return `${record.id}:${record.instanceId ?? 'legacy'}:${record.htmlRevision}`;
  }
  function isTargetEligible(target: CanvasNarrationTarget | null): boolean {
    if (!target) return false;
    if (target.kind === 'attached') {
      return attachedNarration.eligible && attachedWindowVisible && !!attachedNarration.activeId
        && presentations.get(attachedNarration.activeId)?.placement === 'attached'
        && canvases.has(attachedNarration.activeId);
    }
    const entry = detachedNarration.get(target.id);
    return !!entry?.eligible && presentations.get(target.id)?.placement === 'detached' && canvases.has(target.id);
  }
  function pickBestEligibleTarget(): CanvasNarrationTarget | null {
    const candidates: Array<{ target: CanvasNarrationTarget; seq: number }> = [];
    if (isTargetEligible({ kind: 'attached' })) {
      candidates.push({ target: { kind: 'attached' }, seq: attachedNarration.focusSeq });
    }
    for (const [id, entry] of detachedNarration.entries()) {
      if (isTargetEligible({ kind: 'detached', id })) {
        candidates.push({ target: { kind: 'detached', id }, seq: entry.focusSeq });
      }
    }
    candidates.sort((a, b) => b.seq - a.seq);
    return candidates[0]?.target ?? null;
  }
  function computeArbitratedState(): CanvasHostStateReport {
    if (!isTargetEligible(currentTarget)) currentTarget = pickBestEligibleTarget();
    if (!currentTarget) return { id: null, htmlRevision: null, page: null, navSeq: null, autoNarrate: false };
    if (currentTarget.kind === 'attached') {
      const record = attachedNarration.activeId ? canvases.get(attachedNarration.activeId) : undefined;
      if (!record) return { id: null, htmlRevision: null, page: null, navSeq: null, autoNarrate: false };
      const page = record.hasManifest ? (pageByKey.get(pageKey(record)) ?? null) : null;
      return { id: record.id, htmlRevision: record.htmlRevision, page, navSeq: attachedNarration.navSeq, autoNarrate: attachedNarration.autoNarrate };
    }
    const entry = detachedNarration.get(currentTarget.id);
    const record = canvases.get(currentTarget.id);
    if (!entry || !record) return { id: null, htmlRevision: null, page: null, navSeq: null, autoNarrate: false };
    const page = record.hasManifest ? (pageByKey.get(pageKey(record)) ?? null) : null;
    return { id: record.id, htmlRevision: record.htmlRevision, page, navSeq: entry.navSeq, autoNarrate: entry.autoNarrate };
  }
  function emitArbitratedState({ force = false }: { force?: boolean } = {}): void {
    if (destroyed || !stateObserver) return;
    stateObserver(computeArbitratedState(), { force });
  }

  function notify(change: CanvasManagerChange): void {
    for (const listener of listeners) listener(change);
  }
  function remove(id: string): void {
    presentations.delete(id);
    localPins.delete(id);
    detachedNarration.delete(id);
    actionStatuses.delete(id);
    canvases.delete(id);
  }
  function trustedHost(event: GuardIpcEvent): CanvasRegisteredHost | null {
    const senderId = event?.sender?.id;
    if (senderId === undefined) return null;
    const host = hosts.get(senderId);
    return host && isTrustedCanvasIpc(event, host.contents) ? host : null;
  }
  function isOwner(contents: CanvasHostWebContents | null | undefined, id: string): boolean {
    if (!contents) return false;
    const presentation = presentations.get(id), host = hosts.get(contents.id);
    return !!host && host.contents === contents && presentation?.ownerHostId === contents.id
      && presentation.ownerGeneration === host.generation;
  }
  function isTransferTarget(contents: CanvasHostWebContents | null | undefined, id: string, rev: number | null = null): boolean {
    if (!contents) return false;
    const presentation = presentations.get(id), record = canvases.get(id), host = hosts.get(contents.id);
    const transfer = presentation?.transfer;
    if (!host || host.contents !== contents || host.contents.isDestroyed?.() || !record || !transfer) return false;
    if (transfer.phase !== 'preparing' || transfer.targetHostId !== contents.id
        || transfer.targetGeneration !== host.generation) return false;
    if (transfer.instanceId !== record.instanceId || transfer.htmlRevision !== record.htmlRevision) return false;
    return rev === null || record.htmlRevision === rev;
  }
  function canLoadFrame(contents: CanvasHostWebContents | null | undefined, id: string, rev: number | null = null): boolean {
    if (!contents) return false;
    const host = hosts.get(contents.id);
    if (!host || host.contents !== contents || host.frameBlocked) return false;
    const record = presentations.has(id) ? canvases.get(id) : undefined;
    if (!record || (rev !== null && record.htmlRevision !== rev)) return false;
    return isOwner(contents, id) || isTransferTarget(contents, id, rev);
  }
  function visibleCanvases(contents: CanvasHostWebContents | null = null): CanvasVisibleRecord[] {
    const out: CanvasVisibleRecord[] = [];
    for (const [id, presentation] of presentations.entries()) {
      if (contents && !isOwner(contents, id)) continue;
      const record = canvases.get(id);
      if (!record) continue;
      out.push({
        ...record,
        pinned: localPins.get(id) ?? record.pinned,
        moving: Boolean(presentation.transfer),
        pendingActionStatus: actionStatuses.get(id) ?? null,
      });
    }
    return out.sort((a, b) => Number(b.pinned) - Number(a.pinned));
  }
  function detachedCanvases(): CanvasDetachedMeta[] {
    const out: CanvasDetachedMeta[] = [];
    for (const [id, presentation] of presentations.entries()) {
      if (presentation.placement !== 'detached') continue;
      const record = canvases.get(id);
      if (!record) continue;
      out.push({
        id,
        instanceId: record.instanceId,
        title: record.title,
        pinned: localPins.get(id) ?? record.pinned,
        moving: Boolean(presentation.transfer),
      });
    }
    return out.sort((a, b) => Number(b.pinned) - Number(a.pinned));
  }
  const manager: CanvasManager<TSession> = {
    getSession() { return canvasSession; },
    getRecord(id) { return presentations.has(id) ? canvases.get(id) : undefined; },
    isOwner,
    isTransferTarget,
    canLoadFrame,
    getHostGeneration(contents) {
      if (!contents) return null;
      const host = hosts.get(contents.id);
      return host && host.contents === contents ? host.generation : null;
    },
    getAttachedHost() {
      return attachedHost && !attachedHost.contents.isDestroyed?.()
        ? { contents: attachedHost.contents, generation: attachedHost.generation } : null;
    },
    getPresentation(id) {
      const item = presentations.get(id);
      return item ? { ...item, transfer: item.transfer ? { ...item.transfer } : null } : null;
    },
    getActionStatus(id) {
      return actionStatuses.get(id) ?? null;
    },
    visibleCanvases,
    detachedCanvases,
    getOpenCanvases() { return visibleCanvases().map(({ id, htmlRevision }) => ({ id, htmlRevision })); },
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    setPlacementHandlers(handlers) { placementHandlers = handlers || null; },
    setDetachedNavigateHandler(handler) { detachedNavigateHandler = typeof handler === 'function' ? handler : null; },
    setActionSubmitter(submitter) { actionSubmitter = typeof submitter === 'function' ? submitter : null; },
    routeDetachedNavigate(payload) {
      return detachedNavigateHandler ? detachedNavigateHandler(payload) : false;
    },
    setStateObserver(observer) { stateObserver = typeof observer === 'function' ? observer : null; },
    getCachedPage(record) {
      return record?.hasManifest ? (pageByKey.get(pageKey(record)) ?? null) : null;
    },
    getNarrationTarget() { return currentTarget ? { ...currentTarget } : null; },
    getNarrationState() { return computeArbitratedState(); },
    reportAttachedWindow({ visible = undefined, focused = false } = {}) {
      if (destroyed) return;
      if (typeof visible === 'boolean') attachedWindowVisible = visible;
      if (focused) {
        if (isTargetEligible({ kind: 'attached' })) {
          attachedNarration.focusSeq = ++focusSeq;
          currentTarget = { kind: 'attached' };
          emitArbitratedState();
        }
        return;
      }
      if (currentTarget?.kind === 'attached' && !isTargetEligible(currentTarget)) {
        emitArbitratedState();
      } else if (!currentTarget && isTargetEligible({ kind: 'attached' })) {
        attachedNarration.focusSeq = Math.max(attachedNarration.focusSeq, ++focusSeq);
        currentTarget = { kind: 'attached' };
        emitArbitratedState();
      }
    },
    reportAttachedState({ eligible = false, activeId = null, page = undefined, navSeq = null, autoNarrate = false, fromStateIpc = false, force = false } = {}) {
      if (destroyed) return;
      if (activeId && page !== undefined) {
        const record = canvases.get(activeId);
        if (record?.hasManifest) {
          if (page === null) pageByKey.delete(pageKey(record));
          else pageByKey.set(pageKey(record), page);
        }
      }
      attachedNarration = {
        eligible: Boolean(eligible),
        activeId,
        focusSeq: attachedNarration.focusSeq,
        navSeq,
        autoNarrate,
      };
      if (fromStateIpc) {
        if (activeId === null) {
          if (currentTarget?.kind === 'detached' && isTargetEligible(currentTarget)) return;
          if (currentTarget?.kind === 'attached') currentTarget = null;
          emitArbitratedState({ force });
          return;
        }
        if (isTargetEligible({ kind: 'attached' })) {
          if (!currentTarget || currentTarget.kind === 'attached' || !isTargetEligible(currentTarget)) {
            attachedNarration.focusSeq = ++focusSeq;
            currentTarget = { kind: 'attached' };
            emitArbitratedState({ force });
          } else if (force) {
            emitArbitratedState({ force: true });
          }
        }
        return;
      }
      if (currentTarget?.kind === 'attached' && !isTargetEligible(currentTarget)) {
        emitArbitratedState({ force });
      } else if (force && (!currentTarget || currentTarget.kind === 'attached')) {
        emitArbitratedState({ force: true });
      }
    },
    reportDetachedState(id, { eligible = undefined, focused = false, page = undefined, navSeq = undefined, autoNarrate = undefined, fromStateIpc = false, force = false } = {}) {
      if (destroyed || !isValidCanvasId(id)) return;
      const record = canvases.get(id);
      if (record && page !== undefined && record.hasManifest) {
        if (page === null) pageByKey.delete(pageKey(record));
        else pageByKey.set(pageKey(record), page);
      }
      const prev = detachedNarration.get(id) || { eligible: false, focusSeq: 0, navSeq: null, autoNarrate: false };
      const next: DetachedNarrationState = {
        eligible: eligible === undefined ? prev.eligible : Boolean(eligible),
        focusSeq: focused ? ++focusSeq : prev.focusSeq,
        navSeq: navSeq === undefined ? prev.navSeq : navSeq,
        autoNarrate: autoNarrate === undefined ? prev.autoNarrate : autoNarrate,
      };
      if (!next.eligible && !presentations.has(id)) detachedNarration.delete(id);
      else detachedNarration.set(id, next);
      if (focused && isTargetEligible({ kind: 'detached', id })) {
        currentTarget = { kind: 'detached', id };
        emitArbitratedState({ force });
        return;
      }
      if (fromStateIpc) {
        if (currentTarget?.kind === 'detached' && currentTarget.id === id && isTargetEligible(currentTarget)) {
          emitArbitratedState({ force });
        } else if (!currentTarget && isTargetEligible({ kind: 'detached', id })) {
          next.focusSeq = Math.max(next.focusSeq, ++focusSeq);
          currentTarget = { kind: 'detached', id };
          emitArbitratedState({ force });
        }
        return;
      }
      if (currentTarget?.kind === 'detached' && currentTarget.id === id && !isTargetEligible(currentTarget)) {
        emitArbitratedState({ force });
      } else if (!currentTarget && isTargetEligible({ kind: 'detached', id })) {
        next.focusSeq = Math.max(next.focusSeq, ++focusSeq);
        currentTarget = { kind: 'detached', id };
        emitArbitratedState({ force });
      }
    },
    notifyPrepareFailed(contents, id, reason) {
      if (!contents) return;
      const host = hosts.get(contents.id);
      if (!host || host.contents !== contents) return;
      placementHandlers?.prepareFailed?.(host, id, reason);
    },
    attachDirect(id, { revealMain = false } = {}) {
      if (destroyed) return false;
      const presentation = presentations.get(id), record = canvases.get(id);
      if (!presentation || !record) return false;
      presentation.placement = 'attached';
      presentation.ownerHostId = attachedHost?.contents.id ?? null;
      presentation.ownerGeneration = attachedHost?.generation ?? null;
      presentation.placementGeneration = ++nextPlacementGeneration;
      presentation.transfer = null;
      detachedNarration.delete(id);
      notify({ type: 'transfer-commit', id, direction: 'reattach', revealMain: Boolean(revealMain), record });
      if (currentTarget?.kind === 'detached' && currentTarget.id === id) {
        currentTarget = null;
        emitArbitratedState();
      }
      return true;
    },
    rebindDetachedHost(id, contents, { frameBlocked = false } = {}) {
      if (destroyed || !contents) return false;
      const presentation = presentations.get(id);
      const host = hosts.get(contents.id);
      if (!presentation || presentation.placement !== 'detached' || !host || host.contents !== contents || host.role !== 'detached') {
        return false;
      }
      host.frameBlocked = Boolean(frameBlocked);
      presentation.ownerHostId = contents.id;
      presentation.ownerGeneration = host.generation;
      presentation.placementGeneration = ++nextPlacementGeneration;
      return true;
    },
    setHostFrameBlocked(contents, blocked) {
      if (!contents) return false;
      const host = hosts.get(contents.id);
      if (!host || host.contents !== contents) return false;
      host.frameBlocked = Boolean(blocked);
      return true;
    },
    beginTransfer(id, { direction = '', targetHostId = null, targetGeneration = null, revealMain = false } = {}) {
      if (destroyed) return null;
      const presentation = presentations.get(id), record = canvases.get(id);
      if (!presentation || !record || presentation.transfer) return null;
      if (direction === 'detach' && presentation.placement !== 'attached') return null;
      if (direction === 'reattach' && presentation.placement !== 'detached') return null;
      if (direction !== 'detach' && direction !== 'reattach') return null;
      const generation = ++nextPlacementGeneration;
      const transfer: CanvasTransferState = {
        generation,
        direction,
        targetHostId,
        targetGeneration,
        instanceId: record.instanceId,
        htmlRevision: record.htmlRevision,
        revealMain: Boolean(revealMain),
        phase: 'preparing',
      };
      presentation.transfer = transfer;
      const copy = { ...transfer };
      notify({ type: 'transfer-start', id, transfer: copy });
      return copy;
    },
    setTransferTarget(id, generation, { targetHostId, targetGeneration }) {
      const presentation = presentations.get(id);
      if (destroyed || presentation?.transfer?.generation !== generation) return false;
      presentation.transfer.targetHostId = targetHostId;
      presentation.transfer.targetGeneration = targetGeneration;
      return true;
    },
    commitTransfer(id, generation): CanvasCommitTransferResult {
      if (destroyed) return { ok: false, reason: 'destroyed' };
      const presentation = presentations.get(id), record = canvases.get(id);
      const transfer = presentation?.transfer;
      if (!presentation || !record || !transfer || transfer.generation !== generation) {
        return { ok: false, reason: 'stale_transfer' };
      }
      if (record.instanceId !== transfer.instanceId || record.htmlRevision !== transfer.htmlRevision) {
        return { ok: false, reason: 'content_changed' };
      }
      const targetHost = transfer.targetHostId !== null ? hosts.get(transfer.targetHostId) : undefined;
      if (!targetHost || targetHost.generation !== transfer.targetGeneration || targetHost.contents.isDestroyed?.()) {
        return { ok: false, reason: 'target_unavailable' };
      }
      presentation.placement = transfer.direction === 'detach' ? 'detached' : 'attached';
      presentation.ownerHostId = targetHost.contents.id;
      presentation.ownerGeneration = targetHost.generation;
      presentation.placementGeneration = transfer.generation;
      presentation.transfer = null;
      if (transfer.direction === 'reattach') detachedNarration.delete(id);
      notify({
        type: 'transfer-commit',
        id,
        direction: transfer.direction,
        revealMain: transfer.revealMain,
        record,
      });
      if (transfer.direction === 'reattach' && currentTarget?.kind === 'detached' && currentTarget.id === id) {
        currentTarget = null;
        emitArbitratedState();
      }
      return { ok: true, direction: transfer.direction, revealMain: transfer.revealMain, record };
    },
    rollbackTransfer(id, generation, reason = 'failed') {
      const presentation = presentations.get(id);
      if (!presentation || presentation.transfer?.generation !== generation) return false;
      const direction: CanvasTransferDirection = presentation.transfer.direction;
      presentation.transfer = null;
      notify({ type: 'transfer-rollback', id, direction, reason });
      return true;
    },
    registerHost(contents: CanvasHostWebContents, handlers: CanvasHostHandlers, { role = 'host', canvasId = null }: { role?: CanvasHostRole | 'host'; canvasId?: string | null } = {}) {
      if (destroyed) throw new Error('Canvas manager is destroyed');
      const host: CanvasRegisteredHost = { contents, handlers, role, canvasId, generation: ++nextHostGeneration };
      hosts.set(contents.id, host);
      if (role === 'attached') {
        const prevAttached = attachedHost;
        if (prevAttached) {
          if (prevAttached.contents.id !== contents.id) hosts.delete(prevAttached.contents.id);
          notify({
            type: 'host-removed',
            role: 'attached',
            hostId: prevAttached.contents.id,
            generation: prevAttached.generation,
            canvasId: null,
          });
        }
        attachedHost = host;
        for (const presentation of presentations.values()) {
          if (presentation.placement !== 'attached') continue;
          presentation.ownerHostId = contents.id;
          presentation.ownerGeneration = host.generation;
          presentation.placementGeneration = ++nextPlacementGeneration;
        }
        notify({ type: 'host', role: 'attached', hostId: contents.id, generation: host.generation });
      }
      return () => {
        if (hosts.get(contents.id)?.generation !== host.generation) return;
        hosts.delete(contents.id);
        if (attachedHost === host) attachedHost = null;
        notify({ type: 'host-removed', role: host.role, hostId: contents.id, generation: host.generation, canvasId: host.canvasId });
      };
    },
    init() {
      if (destroyed) return Promise.resolve();
      if (initPromise) return initPromise;
      initPromise = (async () => {
        hostAssets = await loadHostAssets();
        if (destroyed) return;
        await installCanvasSessionGuards(canvasSession, {
          allowRequest(details) {
            const host = details?.webContentsId !== undefined ? hosts.get(details.webContentsId) : undefined;
            if (!host || host.contents.isDestroyed()) return false;
            const frame = parseCanvasFrameUrl(details.url);
            if (!frame) return true;
            return canLoadFrame(host.contents, frame.id, frame.rev);
          },
        });
        if (destroyed) return;
        canvasSession.protocol.handle('app', createCanvasProtocolHandler({
          getHostAssets: () => hostAssets,
          getCanvasHtml: (id, rev) => {
            const record = manager.getRecord(id);
            return record?.htmlRevision === rev ? record.html : null;
          },
        }));
        ipcMain.handle('canvas:snapshot', event => {
          const host = trustedHost(event);
          if (!host) throw new Error('Untrusted canvas frame');
          return host.handlers.snapshot(event);
        });
        ipcMain.handle('canvas:interaction', async (event, rawEvent, rawMeta = undefined): Promise<CanvasInteractionReceipt> => {
          const host = trustedHost(event);
          if (!host) throw new Error('Untrusted canvas frame');
          const canvasId = host.role === 'detached' ? host.canvasId : host.handlers.getActiveCanvasId?.();
          if (!isValidCanvasId(canvasId) || !isOwner(host.contents, canvasId) || host.frameBlocked) {
            return { ok: false, status: 'rejected', reason: 'not_owner' };
          }
          const presentation = presentations.get(canvasId);
          const record = canvases.get(canvasId);
          if (!presentation || !record || presentation.transfer) {
            return { ok: false, status: 'rejected', canvasId, reason: 'canvas_busy' };
          }
          if (!record.interactions?.enabled) {
            return { ok: false, status: 'rejected', canvasId, reason: 'interactions_disabled' };
          }
          const cleanEvent = validateCanvasInteractionEvent(rawEvent);
          if (!cleanEvent || !record.interactions.allowedTypes.includes(cleanEvent.type)) {
            return { ok: false, status: 'rejected', canvasId, reason: 'invalid_interaction' };
          }
          if (!record.instanceId) {
            return { ok: false, status: 'rejected', canvasId, eventId: cleanEvent.eventId, reason: 'missing_instance' };
          }
          if (rawMeta !== undefined && rawMeta !== null) {
            const cleanMeta = validateCanvasInteractionMeta(rawMeta);
            if (!cleanMeta) {
              return { ok: false, status: 'rejected', canvasId, eventId: cleanEvent.eventId, reason: 'invalid_interaction' };
            }
            if (cleanMeta.instanceId !== undefined && cleanMeta.instanceId !== record.instanceId) {
              return { ok: false, status: 'rejected', canvasId, eventId: cleanEvent.eventId, reason: 'stale_instance' };
            }
            if (cleanMeta.htmlRevision !== undefined && cleanMeta.htmlRevision !== record.htmlRevision) {
              return { ok: false, status: 'rejected', canvasId, eventId: cleanEvent.eventId, reason: 'stale_revision' };
            }
          }
          if (inFlightActions.has(canvasId)) {
            return { ok: false, status: 'rejected', canvasId, eventId: cleanEvent.eventId, reason: 'move_pending' };
          }
          if (!actionSubmitter) {
            return { ok: false, status: 'unavailable', canvasId, eventId: cleanEvent.eventId, reason: 'spool_unavailable' };
          }
          const body: CanvasActionSubmitBody = {
            action: 'send_to_orch',
            htmlRevision: record.htmlRevision,
            nonce: randomUUID(),
            payload: { ...cleanEvent, instanceId: record.instanceId },
          };
          inFlightActions.add(canvasId);
          try {
            const result = await actionSubmitter({ canvasId, body });
            const status = (typeof result?.status === 'string' ? result.status : (result?.ok === true ? 'queued' : 'unavailable')) as CanvasActionStatusValue;
            const receipt: CanvasInteractionReceipt = {
              ok: result?.ok === true,
              status,
              canvasId,
              instanceId: record.instanceId,
              eventId: cleanEvent.eventId,
              ...(typeof result?.actionId === 'string' ? { actionId: result.actionId } : {}),
              ...(typeof result?.reason === 'string' ? { reason: result.reason } : {}),
            };
            if (status === 'queued' || status === 'delivered' || status === 'uncertain') {
              const cached = validateCanvasActionStatus({
                canvasId,
                instanceId: record.instanceId,
                eventId: cleanEvent.eventId,
                status,
                ...(receipt.actionId ? { actionId: receipt.actionId } : {}),
                ...(receipt.reason ? { reason: receipt.reason } : {}),
              });
              if (cached) actionStatuses.set(canvasId, cached);
            }
            return receipt;
          } catch {
            const cached = validateCanvasActionStatus({
              canvasId,
              instanceId: record.instanceId,
              eventId: cleanEvent.eventId,
              status: 'uncertain',
              reason: 'network_error',
            });
            if (cached) actionStatuses.set(canvasId, cached);
            return { ok: false, status: 'uncertain', canvasId, instanceId: record.instanceId, eventId: cleanEvent.eventId, reason: 'network_error' };
          } finally {
            inFlightActions.delete(canvasId);
          }
        });
        for (const channel of channels) {
          const isPlacement = placementChannels.has(channel as PlacementChannel);
          const listener = (event: GuardIpcEvent, payload: unknown): void => {
            const host = trustedHost(event);
            if (!host) return;
            if (isPlacement) placementHandlers?.[channel as PlacementChannel]?.(host, payload);
            else host.handlers[channel as HostChannel]?.(event, payload);
          };
          ipcListeners.set(channel, listener);
          ipcMain.on(`canvas:${channel}`, listener);
        }
      })();
      return initPromise;
    },
    applySnapshot(list, snapshotActionStatuses = null) {
      if (destroyed || !Array.isArray(list)) return;
      const seen = new Set<string>();
      for (const raw of list) {
        const record = normalizeCanvasRecord(raw);
        if (!record) continue;
        seen.add(record.id);
        const prev = canvases.get(record.id);
        if (prev && prev.instanceId !== record.instanceId) {
          presentations.delete(record.id);
          localPins.delete(record.id);
          detachedNarration.delete(record.id);
          actionStatuses.delete(record.id);
        } else if (prev && prev.instanceId === record.instanceId && record.htmlRevision > prev.htmlRevision) {
          const presentation = presentations.get(record.id);
          if (presentation?.transfer) presentation.transfer = null;
        }
        if (!prev || prev.instanceId !== record.instanceId || record.revision >= prev.revision) {
          canvases.set(record.id, record);
        }
      }
      for (const id of canvases.keys()) if (!seen.has(id)) remove(id);
      if (Array.isArray(snapshotActionStatuses)) {
        const nextStatuses = new Map<string, CanvasActionStatus>();
        for (const rawStatus of snapshotActionStatuses) {
          const valid = validateCanvasActionStatus(rawStatus);
          if (!valid || !presentations.has(valid.canvasId) || RESOLVED_ACTION_STATUSES.has(valid.status)) continue;
          const record = canvases.get(valid.canvasId);
          if (valid.instanceId && record?.instanceId && valid.instanceId !== record.instanceId) continue;
          nextStatuses.set(valid.canvasId, valid);
        }
        actionStatuses.clear();
        for (const [id, st] of nextStatuses.entries()) actionStatuses.set(id, st);
      }
      notify({ type: 'snapshot' });
      if (currentTarget && !isTargetEligible(currentTarget)) emitArbitratedState();
    },
    applyRender(raw, evictedId = null) {
      if (destroyed) return;
      const record = normalizeCanvasRecord(raw);
      if (!record) return;
      const prev = canvases.get(record.id);
      if (prev?.instanceId === record.instanceId && record.revision <= prev.revision) return;
      const evicted = evictedId && isValidCanvasId(evictedId) && canvases.has(evictedId) ? evictedId : null;
      if (evicted) remove(evicted);
      let abortedTransfer: CanvasTransferState | null = null;
      if (prev && prev.instanceId !== record.instanceId) {
        const prevPresentation = presentations.get(record.id);
        if (prevPresentation?.transfer) abortedTransfer = { ...prevPresentation.transfer };
        localPins.delete(record.id);
        detachedNarration.delete(record.id);
        actionStatuses.delete(record.id);
        presentations.delete(record.id);
      } else if (prev && prev.instanceId === record.instanceId && record.htmlRevision > prev.htmlRevision) {
        const currentPresentation = presentations.get(record.id);
        if (currentPresentation?.transfer) {
          abortedTransfer = { ...currentPresentation.transfer };
          currentPresentation.transfer = null;
        }
      }
      canvases.set(record.id, record);
      if (!presentations.has(record.id) || prev?.instanceId !== record.instanceId) {
        presentations.set(record.id, {
          canvasId: record.id,
          instanceId: record.instanceId,
          placement: 'attached',
          ownerHostId: attachedHost?.contents.id ?? null,
          ownerGeneration: attachedHost?.generation ?? null,
          placementGeneration: ++nextPlacementGeneration,
          transfer: null,
        });
      }
      notify({ type: 'render', record, prev, evictedId: evicted, abortedTransfer });
      if (currentTarget && !isTargetEligible(currentTarget)) emitArbitratedState();
    },
    applySetData(payload) {
      const rec = asRecord(payload);
      if (destroyed || !rec || !isValidCanvasId(rec.id)) return;
      const record = canvases.get(rec.id);
      const dataRevision = rec.dataRevision;
      if (!record || record.instanceId !== (rec.instanceId ?? null)
          || typeof dataRevision !== 'number' || !Number.isSafeInteger(dataRevision) || dataRevision <= record.dataRevision) return;
      const revision = rec.revision ?? record.htmlRevision + dataRevision;
      if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision <= record.revision) return;
      record.data = rec.data === undefined ? null : rec.data;
      record.dataRevision = dataRevision;
      record.revision = revision;
      if (typeof rec.updatedAtMs === 'number' && Number.isFinite(rec.updatedAtMs)) record.updatedAtMs = rec.updatedAtMs;
      if (typeof rec.expiresAtMs === 'number' && Number.isFinite(rec.expiresAtMs)) record.expiresAtMs = rec.expiresAtMs;
      const cachedStatus = actionStatuses.get(record.id);
      const dataObj = asRecord(record.data);
      if (cachedStatus && dataObj && (
        (cachedStatus.eventId && (dataObj.lastEventId === cachedStatus.eventId || dataObj.rejectedEventId === cachedStatus.eventId || dataObj.canceledEventId === cachedStatus.eventId))
        || (cachedStatus.actionId && (dataObj.appliedActionId === cachedStatus.actionId || dataObj.canceledActionId === cachedStatus.actionId))
      )) {
        actionStatuses.delete(record.id);
      }
      if (presentations.has(record.id)) notify({ type: 'set-data', record });
    },
    applyActionStatus(raw) {
      if (destroyed) return;
      const status = validateCanvasActionStatus(raw);
      if (!status || !presentations.has(status.canvasId)) return;
      const record = canvases.get(status.canvasId);
      if (status.instanceId && record?.instanceId && status.instanceId !== record.instanceId) return;
      if (RESOLVED_ACTION_STATUSES.has(status.status)) {
        actionStatuses.delete(status.canvasId);
      } else {
        actionStatuses.set(status.canvasId, status);
      }
      notify({ type: 'action-status', status });
    },
    applyClose(id) {
      if (destroyed || !isValidCanvasId(id)) return;
      const hadTarget = currentTarget !== null;
      remove(id);
      notify({ type: 'close', id });
      if (hadTarget && !isTargetEligible(currentTarget)) emitArbitratedState();
    },
    applyMissing() {
      if (destroyed) return;
      canvases.clear(); presentations.clear(); localPins.clear(); detachedNarration.clear(); actionStatuses.clear();
      currentTarget = null;
      notify({ type: 'missing' });
    },
    applyDismiss(payload) {
      const rec = asRecord(payload);
      if (destroyed || !rec || !isValidCanvasId(rec.id)) return false;
      const record = canvases.get(rec.id);
      if (!record || !presentations.has(rec.id)) return false;
      if (typeof rec.instanceId === 'string' && record.instanceId && rec.instanceId !== record.instanceId) return false;
      if (typeof rec.htmlRevision === 'number' && Number.isSafeInteger(rec.htmlRevision) && rec.htmlRevision !== record.htmlRevision) return false;
      manager.dismiss(rec.id);
      return true;
    },
    dismiss(id) {
      if (destroyed || !presentations.delete(id)) return;
      actionStatuses.delete(id);
      const hadTarget = currentTarget !== null;
      detachedNarration.delete(id);
      notify({ type: 'close', id });
      if (hadTarget && !isTargetEligible(currentTarget)) emitArbitratedState();
    },
    togglePin(id) {
      const record = manager.getRecord(id);
      if (!record || destroyed) return;
      localPins.set(id, !(localPins.get(id) ?? record.pinned));
      notify({ type: 'pin', id });
    },
    async reloadAssets() {
      const assets = await loadHostAssets();
      if (!destroyed) hostAssets = assets;
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      placementHandlers = null;
      detachedNavigateHandler = null;
      actionSubmitter = null;
      stateObserver = null;
      currentTarget = null;
      inFlightActions.clear();
      hosts.clear(); listeners.clear(); canvases.clear(); presentations.clear(); localPins.clear();
      pageByKey.clear(); detachedNarration.clear();
      if (ipcListeners.size) {
        ipcMain.removeHandler?.('canvas:snapshot');
        ipcMain.removeHandler?.('canvas:interaction');
        for (const [channel, listener] of ipcListeners) ipcMain.removeListener?.(`canvas:${channel}`, listener);
        canvasSession.protocol.unhandle?.('app');
      }
    },
  };
  return Object.freeze(manager);
}

export function createCanvasViewController<
  TTimer = TimerHandle,
  TView extends CanvasWebContentsViewLike = CanvasWebContentsViewLike,
  TSession extends CanvasSessionLike = CanvasSessionLike,
>({
  parentWindow,
  manager: sharedManager = null,
  canvasSession,
  WebContentsViewClass,
  voiceView,
  screen,
  panelWidth: initialPanelWidth = DEFAULT_PANEL_WIDTH,
  fullScreen: initialFullScreen = false,
  onPanelWidthChange = (_width, _fullScreen) => {},
  onStateChange = _state => {},
  onOpenChange = _canvases => {},
  stateRetryBaseMs = 1000,
  stateRetryMaxMs = 15_000,
  maxStateRetries = 5,
  preloadPath,
  ipcMain,
  loadHostAssets = loadCanvasHostAssets,
  getAppMetrics = null,
  subframePollMs = 2000,
  onLog = () => {},
  onClientEvent = _errorClass => {},
  now = Date.now,
  setTimer = setTimeout as unknown as (fn: () => void, ms: number) => TTimer,
  clearTimer = clearTimeout as unknown as (timer: TTimer | undefined) => void,
  setIntervalImpl = setInterval,
  clearIntervalImpl = clearInterval,
}: CanvasViewControllerOptions<TTimer, TView, TSession>): CanvasViewController<TView> {
  const manager = sharedManager || createCanvasManager<TSession>({
    canvasSession: canvasSession!,
    ipcMain: ipcMain!,
    loadHostAssets,
  });
  const canvases = {
    get: (id: string): CanvasRecord | undefined => (manager.isOwner(view?.webContents, id) ? manager.getRecord(id) : undefined),
    has: (id: string): boolean => manager.isOwner(view?.webContents, id),
  };
  let unregisterHost: () => void = () => {};
  let unsubscribeManager: () => void = () => {};
  const subframeRecoveries = new Map<string, number>();
  let containerView: CanvasContentViewLike | null = null;
  let view: TView | null = null;
  let panelWidth = normalizePanelWidth(initialPanelWidth);
  let fullScreen = initialFullScreen === true;
  let drag: { id: number; width: number } | null = null;
  let lastDragId = 0;
  let dragTimer: TTimer | undefined;
  let scrimVisible = false;
  let scrimKey: string | null = null;
  let scrimGeneration = 0;
  let collapsed = false;
  let activeId: string | null = null;
  let forceSelectId: string | null = null;
  let destroyed = false;
  let initialized = false;
  let recoveryTimer: TTimer | undefined;
  let subframeTimer: IntervalHandle;
  let recentCrashCount = 0;
  let lastCrashAtMs = 0;
  let recentRealCrashCount = 0;
  let lastRealCrashAtMs = 0;
  let currentState: CanvasHostStateReport | null = null;
  let currentStateInstanceId: string | null = null;
  let syncedStateKey: string | null = null;
  let inFlightStateKey: string | null = null;
  let stateSyncGeneration = 0;
  let stateRetryTimer: TTimer | undefined;
  let stateRetryCount = 0;
  let lastNavigationSeq = 0;
  let pendingNavigation: CanvasNavigatePayload | null = null;
  let navigationDeadlineMs = 0;
  let navigationTimer: TTimer | undefined;

  function clearPendingNavigation(): void {
    clearTimer(navigationTimer);
    navigationTimer = undefined;
    pendingNavigation = null;
  }

  function clearStateRetry(): void {
    clearTimer(stateRetryTimer);
    stateRetryTimer = undefined;
  }

  function isCurrentStateStillValid(): boolean {
    if (!currentState) return false;
    if (currentState.id === null) return manager.getNarrationState().id === null;
    const presentation = manager.getPresentation(currentState.id);
    if (!presentation) return false;
    if (presentation.placement === 'attached' && collapsed) return false;
    const record = manager.getRecord(currentState.id);
    if (!record || record.instanceId !== currentStateInstanceId || record.htmlRevision !== currentState.htmlRevision) return false;
    if (currentState.page !== null && (!record.hasManifest || currentState.page > record.pageCount)) return false;
    return true;
  }

  function scheduleStateRetry(generation: number): void {
    if (destroyed || stateRetryCount >= maxStateRetries) return;
    const delayMs = Math.min(stateRetryMaxMs, stateRetryBaseMs * (2 ** stateRetryCount));
    stateRetryCount += 1;
    clearStateRetry();
    stateRetryTimer = setTimer(() => {
      stateRetryTimer = undefined;
      if (destroyed || generation !== stateSyncGeneration || !isCurrentStateStillValid() || !currentState) return;
      emitState(currentState, { force: true, isRetry: true });
    }, delayMs);
    unrefTimer(stateRetryTimer);
  }

  function emitState(
    next: CanvasHostStateReport,
    { force = false, isRetry = false, allowRetry = true }: { force?: boolean; isRetry?: boolean; allowRetry?: boolean } = {},
  ): void {
    currentState = next;
    currentStateInstanceId = next.id === null ? null : manager.getRecord(next.id)?.instanceId ?? null;
    const key = JSON.stringify([currentStateInstanceId, next]);
    if (!force && (key === syncedStateKey || key === inFlightStateKey)) return;
    clearStateRetry();
    if (!isRetry) stateRetryCount = 0;
    const generation = ++stateSyncGeneration;
    inFlightStateKey = key;
    const finish = (ok: boolean): void => {
      if (destroyed || generation !== stateSyncGeneration) return;
      inFlightStateKey = null;
      if (ok === false) {
        syncedStateKey = null;
        if (allowRetry) scheduleStateRetry(generation);
      } else {
        syncedStateKey = key;
        stateRetryCount = 0;
      }
    };
    try {
      const result = onStateChange(next);
      if (result && typeof result === 'object' && 'then' in result && typeof result.then === 'function') {
        void (result as PromiseLike<unknown>).then(
          ok => finish(ok !== false),
          () => finish(false),
        );
      } else {
        finish(result !== false);
      }
    } catch {
      finish(false);
    }
  }

  function syncAttachedEligibility({ force = false }: { force?: boolean } = {}): void {
    const list = visibleCanvases();
    const eligible = !collapsed && list.length > 0 && Boolean(activeId) && list.some(item => item.id === activeId);
    manager.reportAttachedState({
      eligible,
      activeId: eligible ? activeId : null,
      fromStateIpc: false,
      force,
    });
  }

  function clearStateIfEmpty(): void {
    syncAttachedEligibility();
    if ((collapsed || visibleCanvases().length === 0) && manager.getNarrationTarget() === null) {
      emitState({ id: null, htmlRevision: null, page: null, navSeq: null, autoNarrate: false });
    }
  }

  function visibleCanvases(): CanvasSnapshotItem[] {
    return (view ? manager.visibleCanvases(view.webContents) : []).map(({ html: _html, ...record }) => record);
  }

  function snapshotPayload(): CanvasControllerSnapshot {
    const list = visibleCanvases();
    const detached = manager.detachedCanvases();
    if (pendingNavigation && now() >= navigationDeadlineMs) clearPendingNavigation();
    if (!list.some(item => item.id === activeId)) {
      activeId = list.length > 0 ? list[0].id : null;
    }
    if (pendingNavigation && !list.some(item => item.id === pendingNavigation?.id
        && item.htmlRevision === pendingNavigation.htmlRevision)) clearPendingNavigation();
    const selectActive = forceSelectId !== null && forceSelectId === activeId;
    return {
      type: 'snapshot',
      hostRole: 'attached',
      canvases: list,
      detached,
      activeId,
      ...(selectActive ? { selectActive: true as const } : {}),
      collapsed,
      ...layoutPayload(),
      ...(pendingNavigation ? { navigation: { type: 'navigate' as const, ...pendingNavigation } } : {}),
    };
  }

  function getContentDimensions(): { width: number; height: number } {
    const contentBounds = parentWindow?.getContentBounds?.() || parentWindow?.getBounds?.() || { width: 0, height: 0 };
    return { width: contentBounds.width, height: contentBounds.height };
  }

  function displayedWidth(): number {
    const { width } = getContentDimensions();
    return normalizePanelWidth(drag?.width ?? (fullScreen ? width : panelWidth), width, { snap: false });
  }

  function layoutPayload(): {
    panelWidth: number;
    preferredWidth: number;
    fullScreen: boolean;
    windowWidth: number;
    dragging: boolean;
  } {
    return { panelWidth: displayedWidth(), preferredWidth: panelWidth, fullScreen,
      windowWidth: getContentDimensions().width, dragging: drag !== null };
  }

  function removeScrim(key: string | null): void {
    const wc = voiceView.webContents;
    if (key && !wc.isDestroyed()) void wc.removeInsertedCSS(key).catch(() => {});
  }

  function setScrim(visible: boolean): void {
    if (scrimVisible === visible) return;
    scrimVisible = visible;
    const generation = ++scrimGeneration;
    removeScrim(scrimKey);
    scrimKey = null;
    const wc = voiceView.webContents;
    if (!visible || wc.isDestroyed()) return;
    void wc.insertCSS(SCRIM_CSS).then(key => {
      if (destroyed || generation !== scrimGeneration) removeScrim(key);
      else scrimKey = key;
    }).catch(() => {});
  }

  const onVoiceLoad = (): void => {
    const visible = scrimVisible;
    setScrim(false);
    setScrim(visible);
  };

  function clearDrag(notify = false): void {
    if (!drag) return;
    const id = drag.id;
    drag = null;
    clearTimer(dragTimer);
    dragTimer = undefined;
    if (notify) sendToHost({ type: 'drag-ended', dragId: id });
  }

  function cancelDrag(): void {
    if (!drag) return;
    clearDrag(true);
    updateLayout();
  }

  function armDragTimeout(): void {
    clearTimer(dragTimer);
    dragTimer = setTimer(cancelDrag, CANVAS_DRAG_TIMEOUT_MS);
    unrefTimer(dragTimer);
  }

  const windowLayout = createCanvasWindowLayout({
    parentWindow,
    applyLayout({ canvasVisible, voiceBounds, canvasBounds, dimmed }) {
      voiceView.setBounds(voiceBounds);
      setScrim(canvasVisible && dimmed && !fullScreen);
      if (view) {
        view.setBounds(drag && canvasVisible ? voiceBounds : canvasBounds);
        view.setVisible(canvasVisible);
      }
    },
  });

  function updateLayout({ closing = false }: { closing?: boolean } = {}): void {
    if ((destroyed && !closing) || !parentWindow || parentWindow.isDestroyed?.()) return;
    const openCount = closing ? 0 : visibleCanvases().length;
    const detachedCount = closing ? 0 : manager.detachedCanvases().length;
    if (!openCount || collapsed) clearDrag(true);
    windowLayout.update({ openCount, detachedCount, collapsed, panelWidth: displayedWidth() });
    sendToHost({ type: 'layout', ...layoutPayload() });
    reconcileSubframeMonitor(openCount);
  }

  function sendToHost(payload: unknown): boolean {
    const wc = view?.webContents;
    if (!wc || wc.isDestroyed?.() || wc.getURL?.() !== CANVAS_HOST_URL) return false;
    wc.send('canvas:update', payload);
    return true;
  }

  function requestSubframeRecovery(id: string, reason: string): boolean {
    const record = canvases.get(id);
    if (!record) return false;
    const key = `${record.id}:${record.instanceId}:${record.htmlRevision}`;
    const count = subframeRecoveries.get(key) || 0;
    if (count >= 3) return false;
    subframeRecoveries.set(key, count + 1);
    onLog(`canvas iframe recovery id=${id} reason=${reason}`);
    onClientEvent('canvas_subframe_recovery');
    return sendToHost({ type: 'recover-frame', id });
  }

  function checkSubframeHealth(): boolean {
    if (destroyed || !view || collapsed) return false;
    const wc = view.webContents;
    if (!wc || wc.isDestroyed?.()) return false;
    const frames = wc.mainFrame?.frames;
    if (!Array.isArray(frames) || frames.length === 0) return false;
    let livePids: Set<number> | null = null;
    if (typeof getAppMetrics === 'function') {
      try {
        const metrics = getAppMetrics();
        if (Array.isArray(metrics)) {
          livePids = new Set(
            metrics
              .map(m => m?.pid)
              .filter((pid): pid is number => typeof pid === 'number' && Number.isInteger(pid) && pid > 0),
          );
        }
      } catch {}
    }
    let recovered = false;
    for (const frame of frames) {
      let frameUrl = '';
      try { frameUrl = frame?.url || ''; } catch { continue; }
      const parsed = parseCanvasFrameUrl(frameUrl);
      if (!parsed || !canvases.has(parsed.id)) continue;
      let isDead = false;
      try {
        if (typeof frame.isDestroyed === 'function' && frame.isDestroyed()) isDead = true;
        else if (livePids && typeof frame.osProcessId === 'number' && Number.isInteger(frame.osProcessId) && frame.osProcessId > 0 && !livePids.has(frame.osProcessId)) {
          isDead = true;
        }
      } catch {
        isDead = true;
      }
      if (isDead && requestSubframeRecovery(parsed.id, 'subframe_process_gone')) {
        recovered = true;
      }
    }
    return recovered;
  }

  function stopSubframeMonitor(): void {
    if (!subframeTimer) return;
    clearIntervalImpl(subframeTimer);
    subframeTimer = undefined;
  }

  function reconcileSubframeMonitor(openCount: number): void {
    if (destroyed || !view || openCount <= 0 || collapsed || !subframePollMs || subframePollMs <= 0) {
      stopSubframeMonitor();
      return;
    }
    if (subframeTimer) return;
    subframeTimer = setIntervalImpl(() => { checkSubframeHealth(); }, subframePollMs);
    unrefTimer(subframeTimer);
  }

  function publishSnapshot(): void {
    updateLayout();
    const sent = sendToHost(snapshotPayload());
    if (sent && forceSelectId && forceSelectId === activeId) forceSelectId = null;
    onOpenChange(manager.getOpenCanvases());
  }

  function detachView(): void {
    stopSubframeMonitor();
    clearDrag();
    setScrim(false);
    if (!view) return;
    const oldView = view;
    unregisterHost();
    view = null;
    try {
      if (parentWindow && !parentWindow.isDestroyed?.()) {
        (containerView || parentWindow.contentView)?.removeChildView?.(oldView);
      }
    } catch {}
    if (!oldView.webContents.isDestroyed?.()) oldView.webContents.close?.();
  }

  function mountView(): TView | null {
    if (destroyed || !parentWindow || parentWindow.isDestroyed?.()) return null;
    detachView();
    const nextView = new WebContentsViewClass({
      webPreferences: {
        session: manager.getSession(),
        preload: preloadPath,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        webSecurity: true,
        allowRunningInsecureContent: false,
        webviewTag: false,
      },
    });
    const wc = nextView.webContents;
    nextView.setBackgroundColor?.('#00000000');
    installCanvasViewGuards(wc, { hasCanvasId: id => manager.canLoadFrame(wc, id) });
    wc.on('did-finish-load', () => {
      if (view !== nextView || destroyed) return;
      clearDrag(true);
      lastDragId = 0;
      publishSnapshot();
    });
    wc.on('did-fail-load', (_event, code, _description, validatedURL, isMainFrame) => {
      if (view !== nextView || destroyed || isMainFrame || code === -3) return;
      const parsed = parseCanvasFrameUrl(typeof validatedURL === 'string' ? validatedURL : '');
      if (parsed) {
        if (manager.isTransferTarget(wc, parsed.id)) manager.notifyPrepareFailed(wc, parsed.id, `did_fail_load_${String(code)}`);
        else requestSubframeRecovery(parsed.id, `did_fail_load_${String(code)}`);
      }
    });
    wc.on('render-process-gone', (_event, details) => {
      if (view !== nextView || destroyed) return;
      const detailRecord = asRecord(details);
      const reason = typeof detailRecord?.reason === 'string' && detailRecord.reason ? detailRecord.reason : 'unknown';
      onLog(`canvas renderer gone reason=${reason}`);
      detachView();
      const ts = now();
      if (ts - lastCrashAtMs > 30_000) recentCrashCount = 0;
      lastCrashAtMs = ts;
      recentCrashCount++;
      if (reason !== 'clean-exit') {
        if (ts - lastRealCrashAtMs > 30_000) recentRealCrashCount = 0;
        lastRealCrashAtMs = ts;
        recentRealCrashCount++;
        onClientEvent('canvas_renderer_gone');
        if (recentRealCrashCount === 3) onClientEvent('canvas_crash_loop');
      }
      const delayMs = recentCrashCount === 1 ? 0 : Math.min(5000, recentCrashCount * 500);
      clearTimer(recoveryTimer);
      recoveryTimer = setTimer(() => {
        recoveryTimer = undefined;
        if (!destroyed) mountView();
      }, delayMs);
      unrefTimer(recoveryTimer);
    });
    wc.on('unresponsive', () => { if (view === nextView && !destroyed) cancelDrag(); });
    lastDragId = 0;
    view = nextView;
    unregisterHost = manager.registerHost(wc, {
      snapshot: handleSnapshotIpc, collapse: handleCollapseIpc, resize: handleResizeIpc,
      pin: handlePinIpc, close: handleCloseIpc, state: handleStateIpc,
      getActiveCanvasId: () => (collapsed ? null : activeId),
    }, { role: 'attached' });
    (containerView || parentWindow.contentView)?.addChildView?.(nextView);
    updateLayout();
    void Promise.resolve(wc.loadURL(CANVAS_HOST_URL)).catch(() => {});
    return nextView;
  }

  const onResize = (): void => updateLayout();
  const onParentFocus = (): void => {
    syncAttachedEligibility();
    manager.reportAttachedWindow({ visible: true, focused: true });
  };
  const onParentShow = (): void => {
    syncAttachedEligibility();
    manager.reportAttachedWindow({ visible: true, focused: false });
  };
  const onParentHide = (): void => {
    manager.reportAttachedWindow({ visible: false, focused: false });
  };
  const onParentMinimize = (): void => {
    manager.reportAttachedWindow({ visible: false, focused: false });
  };
  const onParentRestore = (): void => {
    syncAttachedEligibility();
    manager.reportAttachedWindow({ visible: true, focused: false });
  };
  const windowEvents = ['resize', 'move', 'maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen', 'restore'] as const;
  const displayEvents = ['display-metrics-changed', 'display-removed'] as const;
  const handleSnapshotIpc = (event: GuardIpcEvent): CanvasControllerSnapshot => {
    if (!isTrustedCanvasIpc(event, view?.webContents)) throw new Error('Untrusted canvas frame');
    return snapshotPayload();
  };
  const handleCollapseIpc = (event: GuardIpcEvent, payload: unknown): void => {
    if (!isTrustedCanvasIpc(event, view?.webContents)) return;
    const rec = asRecord(payload);
    if (typeof rec?.collapsed !== 'boolean') return;
    collapsed = rec.collapsed;
    const retired = collapsed && pendingNavigation !== null;
    if (retired) clearPendingNavigation();
    publishSnapshot();
    syncAttachedEligibility({ force: retired });
    if (!retired && collapsed && manager.getNarrationTarget() === null) {
      emitState({ id: null, htmlRevision: null, page: null, navSeq: null, autoNarrate: false });
    }
  };
  const handleResizeIpc = (event: GuardIpcEvent, payload: unknown): void => {
    if (!isTrustedCanvasIpc(event, view?.webContents) || collapsed || visibleCanvases().length === 0) return;
    const rec = asRecord(payload);
    if (!rec || typeof rec.width !== 'number' || !Number.isFinite(rec.width)) return;
    if (rec.dragging !== undefined && typeof rec.dragging !== 'boolean') return;
    if (rec.toggleFullScreen !== undefined && typeof rec.toggleFullScreen !== 'boolean') return;
    if (rec.dragId !== undefined && (typeof rec.dragId !== 'number' || !Number.isSafeInteger(rec.dragId) || rec.dragId < 1)) return;
    const windowWidth = getContentDimensions().width;
    if (rec.toggleFullScreen) {
      clearDrag(true);
      fullScreen = !fullScreen;
    } else if (rec.dragging === true) {
      const dragId = rec.dragId;
      if (drag ? drag.id !== dragId : !dragId || dragId <= lastDragId) return;
      if (!drag) {
        drag = { id: dragId!, width: displayedWidth() };
        lastDragId = dragId!;
      }
      drag.width = normalizePanelWidth(rec.width, windowWidth, { snap: false });
      armDragTimeout();
      updateLayout();
      return;
    } else if (rec.dragging === false) {
      if (rec.dragId !== undefined ? drag?.id !== rec.dragId : drag !== null) return;
      const width = normalizePanelWidth(rec.width, windowWidth);
      const snapToFull = width === windowWidth;
      clearDrag();
      if (!snapToFull) panelWidth = width;
      fullScreen = snapToFull;
    } else return;
    updateLayout();
    onPanelWidthChange(panelWidth, fullScreen);
  };
  const handlePinIpc = (event: GuardIpcEvent, payload: unknown): void => {
    if (!isTrustedCanvasIpc(event, view?.webContents)) return;
    const rec = asRecord(payload);
    if (!isValidCanvasId(rec?.id) || !manager.isOwner(view?.webContents, rec.id)) return;
    manager.togglePin(rec.id);
  };
  const handleCloseIpc = (event: GuardIpcEvent, payload: unknown): void => {
    if (!isTrustedCanvasIpc(event, view?.webContents)) return;
    const rec = asRecord(payload);
    if (!isValidCanvasId(rec?.id) || !manager.isOwner(view?.webContents, rec.id)) return;
    manager.dismiss(rec.id);
  };
  const handleStateIpc = (event: GuardIpcEvent, payload: unknown): void => {
    if (!isTrustedCanvasIpc(event, view?.webContents)) return;
    const parsed = validateCanvasStatePayload(payload, id => (manager.isOwner(view?.webContents, id) ? manager.getRecord(id) : null));
    if (!parsed) return;
    if (parsed.id === null) {
      const retired = pendingNavigation !== null;
      clearPendingNavigation();
      manager.reportAttachedState({ eligible: false, activeId: null, fromStateIpc: true, force: retired });
      return;
    }
    if (collapsed) return;
    activeId = parsed.id;
    const retiredByManualState = pendingNavigation !== null && parsed.navSeq === null;
    if (retiredByManualState || (pendingNavigation?.id === parsed.id && pendingNavigation.htmlRevision === parsed.htmlRevision
        && pendingNavigation.page === parsed.page && pendingNavigation.navSeq === parsed.navSeq)) clearPendingNavigation();
    manager.reportAttachedState({
      eligible: true,
      activeId: parsed.id,
      page: parsed.page,
      navSeq: parsed.navSeq,
      autoNarrate: parsed.autoNarrate,
      fromStateIpc: true,
      force: retiredByManualState,
    });
  };

  return Object.freeze({
    async init() {
      if (initialized || destroyed) return;
      initialized = true;
      await manager.init();
      if (destroyed) return;
      containerView = parentWindow.contentView;
      manager.setStateObserver((next, opts) => {
        if (!destroyed) emitState(next, opts);
      });
      manager.reportAttachedWindow({
        visible: typeof parentWindow.isVisible === 'function' ? parentWindow.isVisible() !== false : true,
        focused: false,
      });
      unsubscribeManager = manager.subscribe(change => {
        if (change.type === 'host-removed') return;
        if (change.type === 'render' && change.prev?.instanceId !== change.record.instanceId) clearPendingNavigation();
        if (change.type === 'render' && (!change.prev || change.prev.instanceId !== change.record.instanceId
            || change.record.htmlRevision > change.prev.htmlRevision)) {
          if (manager.isOwner(view?.webContents, change.record.id)) {
            activeId = change.record.id;
            collapsed = false;
          }
        }
        if (change.type === 'transfer-commit' && change.direction === 'reattach') {
          activeId = change.id;
          forceSelectId = change.id;
          if (change.revealMain) {
            collapsed = false;
            if (parentWindow && !parentWindow.isDestroyed?.()) {
              if (parentWindow.isMinimized?.()) parentWindow.restore?.();
              parentWindow.show?.();
              parentWindow.focus?.();
            }
          }
        }
        if (change.type === 'set-data') {
          const record = change.record;
          if (!manager.isOwner(view?.webContents, record.id)) return;
          sendToHost({ type: 'set-data', id: record.id, instanceId: record.instanceId,
            revision: record.revision, data: record.data, dataRevision: record.dataRevision });
          return;
        }
        if (change.type === 'action-status') {
          if (manager.isOwner(view?.webContents, change.status.canvasId)) {
            sendToHost({ type: 'action-status', ...change.status });
          }
          return;
        }
        publishSnapshot();
        if (change.type === 'snapshot') {
          syncedStateKey = null;
          clearStateRetry();
          stateRetryCount = 0;
          if (isCurrentStateStillValid() && currentState) emitState(currentState, { force: true });
          else if (currentState) { currentState = null; clearStateIfEmpty(); }
        } else if (change.type !== 'host' && change.type !== 'transfer-start' && change.type !== 'transfer-rollback') {
          clearStateIfEmpty();
        }
      });
      parentWindow.on('blur', cancelDrag);
      parentWindow.on('focus', onParentFocus);
      parentWindow.on('show', onParentShow);
      parentWindow.on('hide', onParentHide);
      parentWindow.on('minimize', onParentMinimize);
      parentWindow.on('restore', onParentRestore);
      voiceView.webContents.on('did-finish-load', onVoiceLoad);
      for (const name of windowEvents) parentWindow.on(name, onResize);
      for (const name of displayEvents) screen.on(name, onResize);
      mountView();
    },
    applySnapshot: manager.applySnapshot,
    applyRender: manager.applyRender,
    applyNavigate(payload: unknown): CanvasNavigateResult {
      const rec = asRecord(payload);
      if (destroyed || !rec) {
        return { ok: false, error: 'invalid_navigation' };
      }
      if (Object.keys(rec).some(key => !['id', 'htmlRevision', 'page', 'navSeq'].includes(key))) {
        return { ok: false, error: 'invalid_navigation' };
      }
      if (!isValidCanvasId(rec.id) || typeof rec.htmlRevision !== 'number' || !Number.isSafeInteger(rec.htmlRevision)) {
        return { ok: false, error: 'invalid_navigation' };
      }
      const record = manager.getRecord(rec.id);
      const presentation = manager.getPresentation(rec.id);
      if (!record || !presentation) return { ok: false, error: 'canvas_not_open' };
      if (!record.hasManifest || record.htmlRevision !== rec.htmlRevision
          || typeof rec.page !== 'number' || !Number.isSafeInteger(rec.page) || rec.page < 1 || rec.page > record.pageCount
          || typeof rec.navSeq !== 'number' || !Number.isSafeInteger(rec.navSeq) || rec.navSeq <= lastNavigationSeq) {
        return { ok: false, error: 'invalid_navigation' };
      }
      if (presentation.placement === 'detached') {
        const routed = manager.routeDetachedNavigate({
          id: record.id,
          htmlRevision: record.htmlRevision,
          page: rec.page,
          navSeq: rec.navSeq,
        });
        if (!routed) return { ok: false, error: 'canvas_not_open' };
        lastNavigationSeq = rec.navSeq;
        return { ok: true, placement: 'detached' };
      }
      if (!canvases.has(record.id)) return { ok: false, error: 'canvas_not_open' };
      lastNavigationSeq = rec.navSeq;
      clearPendingNavigation();
      pendingNavigation = { id: record.id, htmlRevision: record.htmlRevision, page: rec.page, navSeq: rec.navSeq };
      navigationDeadlineMs = now() + CANVAS_NAVIGATION_TIMEOUT_MS;
      navigationTimer = setTimer(clearPendingNavigation, CANVAS_NAVIGATION_TIMEOUT_MS);
      unrefTimer(navigationTimer);
      activeId = record.id;
      collapsed = false;
      publishSnapshot();
      sendToHost({ type: 'navigate', id: record.id, htmlRevision: record.htmlRevision, page: rec.page, navSeq: rec.navSeq });
      return { ok: true, placement: 'attached' };
    },
    applySetData: manager.applySetData,
    applyDismiss: manager.applyDismiss,
    applyClose: manager.applyClose,
    applyMissing: manager.applyMissing,
    async reloadAssets() {
      if (destroyed) return;
      await manager.reloadAssets();
      if (destroyed) return;
      const wc = view?.webContents;
      if (wc && !wc.isDestroyed?.()) { cancelDrag(); wc.reloadIgnoringCache?.(); }
    },
    checkSubframeHealth,
    clearStateForShutdown() {
      if (destroyed) return;
      if (currentState && currentState.id !== null) {
        emitState({ id: null, htmlRevision: null, page: null, navSeq: null, autoNarrate: false }, { allowRetry: false });
      }
    },
    revealCanvas(id: string): boolean {
      if (destroyed || !canvases.has(id)) return false;
      activeId = id;
      forceSelectId = id;
      collapsed = false;
      if (parentWindow && !parentWindow.isDestroyed?.()) {
        if (parentWindow.isMinimized?.()) parentWindow.restore?.();
        parentWindow.show?.();
        parentWindow.focus?.();
      }
      publishSnapshot();
      syncAttachedEligibility();
      manager.reportAttachedWindow({ visible: true, focused: true });
      return true;
    },
    getView() { return view; },
    getVoiceView() { return voiceView; },
    getSnapshot() { return snapshotPayload(); },
    getOpenCanvases() { return manager.getOpenCanvases(); },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      updateLayout({ closing: true });
      clearTimer(recoveryTimer);
      recoveryTimer = undefined;
      clearStateRetry();
      clearPendingNavigation();
      stateSyncGeneration += 1;
      stopSubframeMonitor();
      if (initialized) {
        manager.setStateObserver(null);
        parentWindow.removeListener('blur', cancelDrag);
        parentWindow.removeListener('focus', onParentFocus);
        parentWindow.removeListener('show', onParentShow);
        parentWindow.removeListener('hide', onParentHide);
        parentWindow.removeListener('minimize', onParentMinimize);
        parentWindow.removeListener('restore', onParentRestore);
        voiceView.webContents.removeListener('did-finish-load', onVoiceLoad);
        for (const name of windowEvents) parentWindow.removeListener(name, onResize);
        for (const name of displayEvents) screen.removeListener(name, onResize);
      }
      unsubscribeManager();
      detachView();
      if (!sharedManager) manager.destroy();
      if (voiceView && parentWindow && !parentWindow.isDestroyed?.()) {
        const { width, height } = getContentDimensions();
        voiceView.setBounds?.({ x: 0, y: 0, width, height });
      }
    },
  });
}
