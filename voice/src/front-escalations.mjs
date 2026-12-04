import { closeSync, constants, lstatSync, openSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { RETENTION_MS } from './inbox.mjs';
import { loadPrivateFile } from './config.mjs';
import { ensureStateDirectory, writePrivateJson } from './private-state.mjs';

export const RESERVATION_TTL_MS = 60_000;
export const SENT_TTL_MS = 14_400_000;
const recordSchema = z.object({ id: z.string().regex(/^v-[A-Za-z0-9_-]+$/), owner: z.string().min(1).max(256),
  status: z.enum(['reserved', 'sent']), atMs: z.number().finite().nonnegative() }).strict();
const stateSchema = z.object({ version: z.literal(1), records: z.array(recordSchema).max(1000) }).strict();

export function readEscalations(stateDir) {
  ensureStateDirectory(stateDir, { create: false });
  const file = path.join(stateDir, 'front-escalations.json');
  try { lstatSync(file); } catch (error) {
    if (error.code === 'ENOENT') return { version: 1, records: [] };
    throw error;
  }
  return stateSchema.parse(JSON.parse(loadPrivateFile(file, { exactMode: 0o600, requireOwner: true })));
}

// Sent provenance remains available for the full configurable update window;
// its send-dedupe validity is still four hours.
// The synchronous read/modify/rename is protected across hook processes. A
// leftover operation lock fails closed and requires explicit operator recovery.
function change(stateDir, now, update) {
  ensureStateDirectory(stateDir);
  const lock = path.join(stateDir, 'front-escalations.lock');
  const fd = openSync(lock, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    const state = readEscalations(stateDir);
    state.records = state.records.filter(record => now - record.atMs < (record.status === 'reserved' ? RESERVATION_TTL_MS : RETENTION_MS));
    const changed = update(state.records);
    if (changed) writePrivateJson(path.join(stateDir, 'front-escalations.json'), stateSchema.parse(state));
    return changed;
  } finally { closeSync(fd); unlinkSync(lock); }
}
export function reserveEscalation(stateDir, id, owner, now = Date.now()) {
  recordSchema.parse({ id, owner, status: 'reserved', atMs: now });
  return change(stateDir, now, records => {
    const previous = records.findIndex(record => record.id === id);
    if (previous >= 0) {
      const record = records[previous];
      if (record.status === 'reserved' || now - record.atMs < SENT_TTL_MS) return false;
      records.splice(previous, 1);
    }
    records.push({ id, owner, status: 'reserved', atMs: now }); return true;
  });
}
export function finishEscalation(stateDir, id, owner, sent, now = Date.now()) {
  return change(stateDir, now, records => {
    const index = records.findIndex(record => record.id === id && record.owner === owner && record.status === 'reserved');
    if (index < 0) return false;
    if (sent) records[index] = { ...records[index], status: 'sent', atMs: now };
    else records.splice(index, 1);
    return true;
  });
}
export function wasEscalationSent(stateDir, id, now = Date.now(), ttlMs = SENT_TTL_MS) {
  try {
    return readEscalations(stateDir).records.some(record => record.id === id && record.status === 'sent'
      && now >= record.atMs && now - record.atMs < ttlMs);
  } catch { return false; }
}
