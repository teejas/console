import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { readdirSync, unlinkSync, renameSync, chmodSync, lstatSync } from 'node:fs';
import { ensureStateDirectory, writePrivateJson } from '../../voice/src/private-state.mjs';
import { stateDirectory, readPrivateJson } from './task-store.mjs';
import { MAX_RECEIPT_BYTES, validateReceipt } from './report-schema.mjs';

export function queueReceipt(receipt, { env = process.env } = {}) {
  const dir = stateDirectory(env); ensureStateDirectory(dir, { create: false });
  const inbox = path.join(dir, 'report-inbox'); ensureStateDirectory(inbox);
  if (Buffer.byteLength(JSON.stringify(receipt)) > MAX_RECEIPT_BYTES) throw new Error('receipt_too_large');
  writePrivateJson(path.join(inbox, `${randomBytes(12).toString('hex')}.json`), receipt, { exclusive: true });
}
export function drainReceipts(watcher) {
  const inbox = path.join(watcher.store.dir, 'report-inbox'); ensureStateDirectory(inbox);
  const result = { processed: 0, quarantined: 0, failed: 0 };
  for (const name of readdirSync(inbox).filter(name => /^[a-f0-9]{24}\.json$/.test(name)).sort().slice(0, 100)) {
    const file = path.join(inbox, name);
    try {
      const receipt = validateReceipt(readPrivateJson(file, null, { maxBytes: MAX_RECEIPT_BYTES }));
      const task = watcher.store.get(receipt.taskId);
      if (!task || receipt.source !== task.terminal) throw new Error('invalid_receipt_source');
      if (!task.closed) {
        if (receipt.delivered === true) watcher.ack(task.id, 'hc_send_delivered');
        else watcher.enqueue(receipt);
      }
      unlinkSync(file); result.processed++;
    } catch {
      // A malformed, insecure, or rejected receipt cannot starve later receipts,
      // reconciliation, or heartbeat writes. Preserve its bytes locally for review.
      try {
        const quarantine = path.join(watcher.store.dir, 'report-quarantine'); ensureStateDirectory(quarantine);
        const stat = lstatSync(file);
        if (stat.isFile() && stat.uid === process.getuid()) chmodSync(file, 0o600);
        renameSync(file, path.join(quarantine, `${randomBytes(12).toString('hex')}.json`));
        result.quarantined++;
      } catch { result.failed++; }
    }
  }
  return result;
}
