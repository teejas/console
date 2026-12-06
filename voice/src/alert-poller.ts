import type { Notice } from './notices.ts';

interface AlertHistoryRow {
  timestamp: number;
  org?: string;
  alert_name: string;
  status?: string;
  is_silenced?: boolean;
  [key: string]: unknown;
}
interface DeliveredAlert { name: string; timestamp: number }
interface AlertState { version: number; cursorUs: number; delivered: DeliveredAlert[] }
type PollerTimer = { unref?: () => void };
export interface AlertPollerOptions {
  stateDir: string;
  routeNotice: (notice: Notice) => { status: number };
  routeOrch: (notice: Notice, options: { signal: AbortSignal }) => Promise<{ status: number }>;
  enabled?: () => boolean;
  credentialsFile?: string;
  fetchImpl?: (url: URL, init: RequestInit) => Promise<Response>;
  now?: () => number;
  setIntervalImpl?: (fn: () => void, ms: number) => PollerTimer;
  clearIntervalImpl?: (timer: PollerTimer | null) => void;
  log?: (entry: Record<string, unknown>) => void;
}

import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ALERT_ROUTING_POLICY } from '../../observability/alert-policy.ts';
import { loadPrivateFile } from './config.ts';
import { ensureStateDirectory, writePrivateJson } from './private-state.ts';

const routes = new Map<string, 'spoken' | 'orch'>(ALERT_ROUTING_POLICY.map(policy => [policy.name, policy.route]));
const validName = (value: unknown) => typeof value === 'string' && /^[a-z][a-z0-9_]{0,127}(?![\s\S])/.test(value);
const lookbackUs = 24 * 60 * 60 * 1_000_000;
const overlapUs = 5 * 60 * 1_000_000;
const maxRows = 1000;
const maxNotices = 5;
const maxResponseBytes = 1024 * 1024;
const defaultCredentialsFile = path.join(os.homedir(), '.config/console-observability/openobserve.env');
const validTime = (value: number) => Number.isSafeInteger(value) && value >= 0;
const eventKey = (name: string, timestamp: number) => `alert-${createHash('sha256').update(`${name}:${timestamp}`).digest('hex')}`;

export function loadAlertAuthorization(file = defaultCredentialsFile) {
  try {
    if (lstatSync(file).size > 16_384) throw new Error();
    const text = loadPrivateFile(file, { exactMode: 0o600, requireOwner: true });
    const values = new Map();
    for (const line of text.split(/\r?\n/)) {
      const match = line.match(/^ZO_ROOT_USER_(EMAIL|PASSWORD)=(.*)$/);
      if (match) {
        if (values.has(match[1])) throw new Error();
        values.set(match[1], match[2]);
      }
    }
    const email = values.get('EMAIL'), password = values.get('PASSWORD');
    if (typeof email !== 'string' || !/^[^\s:'"]+@[^\s:'"]+$/.test(email)
        || typeof password !== 'string' || !/^[\x21-\x7e]{8,128}$/.test(password)
        || /^(?:REPLACE_|['"])/.test(password)) throw new Error();
    return `Basic ${Buffer.from(`${email}:${password}`).toString('base64')}`;
  } catch { throw new Error('alert_credentials_unavailable'); }
}

async function readHistory(response: Response): Promise<{ hits: AlertHistoryRow[]; total: number }> {
  if (!response.ok || Number(response.headers.get('content-length')) > maxResponseBytes) {
    await response.body?.cancel();
    throw new Error();
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error();
  const chunks = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxResponseBytes) { await reader.cancel(); throw new Error(); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!Array.isArray(body.hits) || body.hits.length > maxRows
      || !Number.isSafeInteger(body.total) || body.total < body.hits.length) throw new Error();
  return body;
}

export class AlertPoller {
  declare stateDir: string;
  declare stateFile: string;
  declare routeNotice: AlertPollerOptions['routeNotice'];
  declare routeOrch: AlertPollerOptions['routeOrch'];
  declare enabled: () => boolean;
  declare credentialsFile: string;
  declare fetch: NonNullable<AlertPollerOptions['fetchImpl']>;
  declare now: () => number;
  declare setInterval: NonNullable<AlertPollerOptions['setIntervalImpl']>;
  declare clearInterval: NonNullable<AlertPollerOptions['clearIntervalImpl']>;
  declare log: NonNullable<AlertPollerOptions['log']>;
  declare controller: AbortController;
  declare closed: boolean;
  declare running: Promise<void> | null;
  declare timer: PollerTimer | null;
  declare state: AlertState | null;
  constructor({ stateDir, routeNotice, routeOrch, enabled = () => true, credentialsFile = defaultCredentialsFile,
    fetchImpl = fetch, now = Date.now, setIntervalImpl = setInterval, clearIntervalImpl = clearInterval as NonNullable<AlertPollerOptions['clearIntervalImpl']>,
    log = (_entry) => {} }: AlertPollerOptions) {
    this.stateDir = stateDir;
    this.stateFile = path.join(stateDir, 'alert-poller.json');
    this.routeNotice = routeNotice;
    this.routeOrch = routeOrch;
    this.enabled = enabled;
    this.credentialsFile = credentialsFile;
    this.fetch = fetchImpl;
    this.now = now;
    this.setInterval = setIntervalImpl;
    this.clearInterval = clearIntervalImpl;
    this.log = log;
    this.controller = new AbortController();
    this.closed = false;
    this.running = null;
    this.timer = null;
    this.state = null;
  }

  start() {
    if (this.closed || this.timer) return;
    this.timer = this.setInterval(() => { void this.poll(); }, 60_000);
    this.timer.unref?.();
  }

  loadState(nowUs: number) {
    if (this.state) return;
    ensureStateDirectory(this.stateDir, { create: false });
    try {
      const stat = lstatSync(this.stateFile);
      if (stat.size > 256 * 1024) throw new Error();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      this.state = { version: 1, cursorUs: Math.max(0, nowUs - lookbackUs), delivered: [] };
      return;
    }
    const state = JSON.parse(loadPrivateFile(this.stateFile, { exactMode: 0o600, requireOwner: true }));
    if (state.version !== 1 || !validTime(state.cursorUs) || state.cursorUs > nowUs
        || !Array.isArray(state.delivered) || state.delivered.length > maxRows
        || state.delivered.some((item: DeliveredAlert) => !validName(item?.name) || !validTime(item?.timestamp)
          || item.timestamp > nowUs)) throw new Error();
    this.state = state;
  }

  persist() {
    this.state!.delivered = this.state!.delivered.filter(item => item.timestamp >= this.state!.cursorUs - overlapUs);
    writePrivateJson(this.stateFile, this.state);
  }

  poll() {
    if (this.running) return this.running;
    if (this.closed || !this.enabled()) return Promise.resolve();
    this.running = this.run().catch(() => {
      if (!this.closed) this.log({ event: 'alert.poll_failed', reason: 'unavailable' });
    }).finally(() => { this.running = null; });
    return this.running;
  }

  async run() {
    const endUs = this.now() * 1000;
    this.loadState(endUs);
    const cursorFloorUs = this.state!.cursorUs;
    const authorization = loadAlertAuthorization(this.credentialsFile);
    const startUs = Math.max(0, endUs - lookbackUs, this.state!.cursorUs - overlapUs);
    const url = new URL('http://127.0.0.1:5080/api/v2/default/alerts/history');
    for (const [key, value] of Object.entries({ start_time: startUs, end_time: endUs,
      from: 0, size: maxRows, sort_by: 'timestamp', sort_order: 'asc', status: 'firing' })) {
      url.searchParams.set(key, String(value));
    }
    const signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(3000)]);
    const body = await readHistory(await this.fetch(url, {
      method: 'GET', headers: { Authorization: authorization }, redirect: 'error', signal,
    }));
    if (this.closed || !this.enabled()) return;
    if (body.hits.some(row => !row || !validTime(row.timestamp) || row.timestamp < startUs || row.timestamp > endUs)) throw new Error();
    body.hits.sort((a, b) => a.timestamp - b.timestamp);
    const seen = new Set(this.state!.delivered.map(item => eventKey(item.name, item.timestamp)));
    let admitted = 0, cursorCeilingUs = endUs;
    const failedRoutes = new Set<'spoken' | 'orch'>();
    for (const row of body.hits) {
      if (this.closed || !this.enabled()) return;
      if (row.org === 'default' && validName(row.alert_name) && row.status === 'firing' && row.is_silenced === false) {
        const key = eventKey(row.alert_name, row.timestamp);
        if (!seen.has(key)) {
          const route = routes.get(row.alert_name) ?? 'orch';
          if (failedRoutes.has(route)) continue;
          if (admitted >= maxNotices) {
            this.state!.cursorUs = Math.min(this.state!.cursorUs, Math.max(cursorFloorUs, row.timestamp - 1));
            this.persist(); return;
          }
          if (this.state!.delivered.length >= maxRows) throw new Error();
          const notice: Notice = { key, priority: 'normal',
            text: `Console alert ${row.alert_name} fired. Check local OpenObserve Alert History.` };
          const result = route === 'spoken' ? this.routeNotice(notice)
            : await this.routeOrch(notice, { signal: this.controller.signal });
          this.log({ event: 'alert.routed', name: row.alert_name, route, status: result.status });
          if (result.status !== 200) {
            failedRoutes.add(route);
            cursorCeilingUs = Math.min(cursorCeilingUs, Math.max(cursorFloorUs, row.timestamp - 1));
            this.state!.cursorUs = Math.min(this.state!.cursorUs, cursorCeilingUs);
            this.persist();
            continue;
          }
          admitted++;
          seen.add(key);
          this.state!.delivered.push({ name: row.alert_name, timestamp: row.timestamp });
          this.state!.cursorUs = Math.min(cursorCeilingUs, Math.max(this.state!.cursorUs, row.timestamp));
          this.persist();
        }
      }
      this.state!.cursorUs = Math.min(cursorCeilingUs, Math.max(this.state!.cursorUs, row.timestamp));
    }
    if (body.total <= body.hits.length) this.state!.cursorUs = Math.max(this.state!.cursorUs, cursorCeilingUs);
    this.persist();
  }

  async close() {
    this.closed = true;
    this.clearInterval(this.timer);
    this.timer = null;
    this.controller.abort();
    await this.running;
  }
}
