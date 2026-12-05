import path from 'node:path';
import { createHash } from 'node:crypto';
import { containsSecret } from '../../voice/src/secret-redaction.mjs';
import { writePrivateJson } from '../../voice/src/private-state.mjs';
import { readPrivateJson } from './task-store.mjs';

export function safeKey(value) {
  const key = String(value).replace(/[^A-Za-z0-9_.:-]/g, '_').replace(/^[^A-Za-z0-9]+/, '') || 'alert';
  return key.length <= 96 ? key : `${key.slice(0, 79)}:${createHash('sha256').update(key).digest('hex').slice(0, 16)}`;
}
export function safeLabel(value) {
  return typeof value === 'string' && !containsSecret(value)
    ? value.replace(/[^A-Za-z0-9 ._-]/g, ' ').trim().slice(0, 80) || 'A managed task' : 'A managed task';
}
export function workerAlert(kind, row, key, dialogKind = null) {
  const label = safeLabel(row.name || row.address);
  const title = kind === 'worker_blocked' ? `decide: unblock ${label}`
    : kind === 'unacked_report' ? `alert: unacked report from ${label}`
    : kind === 'hc_send_refused' ? `alert: report delivery failed from ${label}` : `alert: stalled run ${label}`;
  const voice = kind === 'worker_blocked' ? (row.status?.state === 'blocked' ? null
    : `${label} ${dialogKind === 'unknown' ? 'has not started after launch' : 'is stuck on a startup prompt'}`)
    : kind === 'unacked_report' ? `${label} has an unacknowledged report waiting`
    : kind === 'hc_send_refused' ? `${label} could not deliver its report` : null;
  return { key: safeKey(key), kind, title, voice, terminal: row.address,
    // Private local duplicate check only. Never used in speech, OSC, or telemetry.
    branch: row.labels?.branch };
}

export class AlertRouter {
  /** @param {any} options */
  constructor({ dir, todoit, osc = () => {}, notify = async () => {}, telemetry = { log() {} } }) {
    this.todoit = todoit; this.osc = osc; this.notify = notify; this.telemetry = telemetry;
    this.file = path.join(dir, 'alerts.json');
    this.records = readPrivateJson(this.file, {});
    this.badge = null;
  }
  save() { writePrivateJson(this.file, this.records); }
  async reconcile(desired) {
    const wanted = new Map(desired.map(alert => [alert.key, alert]));
    for (const [key, alert] of wanted) {
      let record = this.records[key];
      if (!record) {
        record = this.records[key] = { alert, notified: false, spoken: false, row: null, syncedTitle: null };
        this.save();
        this.telemetry.log('alert.fired', { 'orch.alert_kind': alert.kind });
      }
      record.alert = alert;
      if (!record.notified) {
        record.notified = true; this.save();
        this.osc(`\x1b]9;${alert.title}\x07`);
      }
      if (!record.spoken) {
        record.spoken = true; this.save();
        // Off-call (409) is intentionally not retried on the next call.
        if (alert.voice) { try { await this.notify({ key, text: alert.voice, priority: 'urgent' }); } catch {} }
      }
      try {
        if (!record.row) { record.row = await this.todoit.open(alert); this.save(); }
        if (record.row.owned && record.syncedTitle !== alert.title) {
          await this.todoit.update(record.row.id, alert.title);
        }
        record.syncedTitle = alert.title; this.save();
      } catch { /* Durable record is replayed when the sink becomes reachable. */ }
    }
    for (const [key, record] of Object.entries(this.records)) {
      if (wanted.has(key)) continue;
      try {
        // A previous add may have succeeded before its response was lost.
        const row = record.row ?? await this.todoit.find(record.alert) ?? await this.todoit.open(record.alert);
        record.row = row; this.save();
        if (row?.owned) await this.todoit.complete(row.id);
        delete this.records[key]; this.save();
        this.telemetry.log('alert.resolved', { 'orch.alert_kind': record.alert.kind });
      } catch { /* Keep the resolution queued while the laptop is asleep. */ }
    }
    const badge = wanted.size ? 'blocked' : 'idle';
    if (badge !== this.badge) {
      this.badge = badge;
      this.osc(`\x1b]7501;app=orch-watch;state=${badge}${wanted.size ? ';kind=alert;msg=Managed work needs attention' : ''}\x07`);
    }
  }
}
