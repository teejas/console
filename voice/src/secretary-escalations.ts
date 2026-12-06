import type { TelemetryClient } from './telemetry.ts';

type EscalationRecord = z.infer<typeof recordSchema>;
interface EscalationLockOptions {
  killImpl?: typeof process.kill;
  telemetry?: Pick<TelemetryClient, 'log' | 'counter'>;
  log?: (event: { event: string }) => void;
}

import { lstatSync, mkdtempSync, readdirSync, renameSync, rmdirSync, unlinkSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createTelemetry } from './telemetry.ts';
import path from 'node:path';
import { z } from 'zod';
import { RETENTION_MS } from './inbox.ts';
import { loadPrivateFile } from './config.ts';
import { ensureStateDirectory, writePrivateJson } from './private-state.ts';

export const RESERVATION_TTL_MS = 60_000;
export const SENT_TTL_MS = 14_400_000;
const recordSchema = z.object({ id: z.string().regex(/^v-[A-Za-z0-9_-]+$/), owner: z.string().min(1).max(256),
  status: z.enum(['reserved', 'sent']), atMs: z.number().finite().nonnegative(),
  handbackAtMs: z.number().finite().nonnegative().optional() }).strict();
const stateSchema = z.object({ version: z.literal(1), records: z.array(recordSchema).max(1000) }).strict();

export function readEscalations(stateDir: string): z.infer<typeof stateSchema> {
  ensureStateDirectory(stateDir, { create: false });
  const file = path.join(stateDir, 'secretary-escalations.json');
  try { lstatSync(file); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, records: [] };
    throw error;
  }
  return stateSchema.parse(JSON.parse(loadPrivateFile(file, { exactMode: 0o600, requireOwner: true })));
}

export const STALE_LOCK_MS = 30_000;
const lockOwnerSchema = z.object({ pid: z.number().int().positive(), acquiredAtMs: z.number().finite().nonnegative() }).strict();

export function acquireEscalationLock(stateDir: string, now = Date.now(), { killImpl = process.kill,
  telemetry = createTelemetry(), log = (_event) => {} }: EscalationLockOptions = {}) {
  ensureStateDirectory(stateDir);
  const lock = path.join(stateDir, 'secretary-escalations.lock');
  const staging = mkdtempSync(path.join(stateDir, '.secretary-escalations-'));
  const owner = `owner-${randomUUID()}.json`;
  let published = false;
  try {
    writePrivateJson(path.join(staging, owner), { pid: process.pid, acquiredAtMs: now });
    try { renameSync(staging, lock); published = true; }
    catch (error) {
      if (!['EEXIST', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code!)) throw error;
      const stat = lstatSync(lock);
      if (!stat.isDirectory() || stat.uid !== process.getuid!() || (stat.mode & 0o777) !== 0o700
          || now - stat.mtimeMs <= STALE_LOCK_MS) throw new Error('escalation_lock_busy');
      const files = readdirSync(lock);
      if (files.length !== 1 || !/^owner-[a-f0-9-]+\.json$/.test(files[0])) throw new Error('escalation_lock_unsafe');
      const prior = lockOwnerSchema.parse(JSON.parse(loadPrivateFile(path.join(lock, files[0]), { exactMode: 0o600, requireOwner: true })));
      if (now - prior.acquiredAtMs <= STALE_LOCK_MS) throw new Error('escalation_lock_busy');
      try { killImpl(prior.pid, 0); throw new Error('escalation_lock_busy'); }
      catch (liveness) { if ((liveness as NodeJS.ErrnoException).code !== 'ESRCH') throw liveness; }
      unlinkSync(path.join(lock, files[0]));
      try { rmdirSync(lock); } catch (replaced) {
        if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes((replaced as NodeJS.ErrnoException).code!)) throw replaced;
      }
      const event = { event: 'secretary.escalation_lock_recovered' };
      telemetry.counter('voice_secretary_escalation_lock_recovered', 1);
      telemetry.log(event.event); log(event);
      renameSync(staging, lock); published = true;
    }
  } finally {
    if (!published) {
      try { unlinkSync(path.join(staging, owner)); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      rmdirSync(staging);
    }
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    try { unlinkSync(path.join(lock, owner)); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
    try { rmdirSync(lock); } catch (error) {
      if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code!)) throw error;
    }
  };
}

function change(stateDir: string, now: number, update: (records: EscalationRecord[]) => boolean, options: EscalationLockOptions) {
  const release = acquireEscalationLock(stateDir, now, options);
  try {
    const state = readEscalations(stateDir);
    state.records = state.records.filter(record => now - record.atMs < (record.status === 'reserved' ? RESERVATION_TTL_MS : RETENTION_MS));
    const changed = update(state.records);
    if (changed) writePrivateJson(path.join(stateDir, 'secretary-escalations.json'), stateSchema.parse(state));
    return changed;
  } finally { release(); }
}
export function reserveEscalation(stateDir: string, id: string, owner: string, now = Date.now(), options: EscalationLockOptions = {}) {
  recordSchema.parse({ id, owner, status: 'reserved', atMs: now });
  return change(stateDir, now, records => {
    const previous = records.findIndex(record => record.id === id);
    if (previous >= 0) {
      const record = records[previous];
      if (record.status === 'reserved' || now - record.atMs < SENT_TTL_MS) return false;
      records.splice(previous, 1);
    }
    records.push({ id, owner, status: 'reserved', atMs: now }); return true;
  }, options);
}
export function finishEscalation(stateDir: string, id: string, owner: string, sent: boolean, now = Date.now(), options: EscalationLockOptions = {}) {
  return change(stateDir, now, records => {
    const index = records.findIndex(record => record.id === id && record.owner === owner && record.status === 'reserved');
    if (index < 0) return false;
    if (sent) records[index] = { ...records[index], status: 'sent', atMs: now };
    else records.splice(index, 1);
    return true;
  }, options);
}
export function sentEscalations(stateDir: string, now = Date.now(), ttlMs = SENT_TTL_MS) {
  try {
    return readEscalations(stateDir).records.filter(record => record.status === 'sent'
      && now >= record.atMs && now - record.atMs < ttlMs).map(record => ({ id: record.id, atMs: record.atMs }));
  } catch { return []; }
}
export function wasEscalationSent(stateDir: string, id: string, now = Date.now(), ttlMs = SENT_TTL_MS) {
  return sentEscalations(stateDir, now, ttlMs).some(record => record.id === id);
}

export function recordEscalationHandback(stateDir: string, id: string, now = Date.now(), ttlMs = SENT_TTL_MS, options: EscalationLockOptions = {}) {
  return change(stateDir, now, records => {
    const record = records.find(record => record.id === id && record.status === 'sent'
      && now >= record.atMs && now - record.atMs < ttlMs);
    if (!record || record.handbackAtMs !== undefined) return false;
    record.handbackAtMs = now;
    return true;
  }, options);
}

export function escalationTimingDetails(stateDir: string, id: string, now = Date.now(), ttlMs = SENT_TTL_MS, observedHandbackAtMs: number | undefined = undefined) {
  try {
    const record = readEscalations(stateDir).records.find(record => record.id === id && record.status === 'sent'
      && now >= record.atMs && now - record.atMs < ttlMs);
    if (!record) return {};
    const handbackAtMs = observedHandbackAtMs ?? record.handbackAtMs;
    if (typeof handbackAtMs !== 'number' || !Number.isFinite(handbackAtMs)
        || handbackAtMs < record.atMs || handbackAtMs > now) {
      return { escalatedAtMs: record.atMs };
    }
    return {
      escalatedAtMs: record.atMs,
      handbackAtMs,
      orch_work_ms: handbackAtMs - record.atMs,
      secretary_return_ms: now - handbackAtMs,
    };
  } catch { return {}; }
}

export function escalationHandbackTiming(stateDir: string, id: string, now = Date.now(), ttlMs = SENT_TTL_MS, observedHandbackAtMs: number | undefined = undefined, createdAtMs = NaN) {
  const details = escalationTimingDetails(stateDir, id, now, ttlMs, observedHandbackAtMs);
  if (!Number.isFinite(details.handbackAtMs)) return {};
  return {
    ...(Number.isFinite(createdAtMs) ? { orch_handback_ms: Math.max(0, details.handbackAtMs! - createdAtMs) } : {}),
    orch_work_ms: details.orch_work_ms,
    secretary_return_ms: details.secretary_return_ms,
  };
}
