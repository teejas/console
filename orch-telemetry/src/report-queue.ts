import type { TaskStore } from './task-store.ts';
import type { WorkerReceipt } from './types.ts';
export type ReceiptLog = (event: { event: string; reason: string }) => unknown;
export interface ReceiptWatcher { store: Pick<TaskStore, 'dir' | 'get'>; ack?: (id: string, source: string) => unknown; enqueue?: (receipt: WorkerReceipt) => unknown }
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { readdirSync, unlinkSync, renameSync, chmodSync, lstatSync } from 'node:fs';
import { ensureStateDirectory, writePrivateJson } from '../../voice/src/private-state.ts';
import { stateDirectory, readPrivateJson } from './task-store.ts';
import { MAX_RECEIPT_BYTES, validateReceipt } from './report-schema.ts';

const receiptReasons = new Map([['invalid_receipt', 'invalid_receipt'], ['invalid_receipt_source', 'invalid_source'],
  ['invalid_spool_item', 'invalid_spool_item'], ['insecure_state_file', 'insecure_file'],
  ['state_file_too_large', 'receipt_too_large']]);
const logReceiptEvent = (event: { event: string; reason: string }) => process.stderr.write(`${JSON.stringify(event)}\n`);
function receiptReason(value: unknown) {
  const error = value as NodeJS.ErrnoException | null;
  if ((error as NodeJS.ErrnoException | null)?.code === 'LOCK_BUSY') return 'task_lock_busy';
  if ((error as NodeJS.ErrnoException | null)?.code === 'state_directory_insecure_mode') return 'insecure_directory';
  if (error instanceof SyntaxError) return 'invalid_json';
  return receiptReasons.get(error?.message!) ?? 'io_error';
}
function logReason(log: ReceiptLog, event: string, error: unknown) {
  try { log({ event, reason: receiptReason(error) }); } catch {}
}

export function queueReceipt(receipt: unknown, { env = process.env } = {}) {
  const dir = stateDirectory(env); ensureStateDirectory(dir, { create: false });
  const inbox = path.join(dir, 'report-inbox'); ensureStateDirectory(inbox);
  if (Buffer.byteLength(JSON.stringify(receipt)) > MAX_RECEIPT_BYTES) throw new Error('receipt_too_large');
  writePrivateJson(path.join(inbox, `${randomBytes(12).toString('hex')}.json`), receipt, { exclusive: true });
}
export function drainReceipts(watcher: ReceiptWatcher, { log = logReceiptEvent }: { log?: ReceiptLog } = {}) {
  const inbox = path.join(watcher.store.dir, 'report-inbox');
  const result = { processed: 0, quarantined: 0, failed: 0 };
  let names;
  try {
    ensureStateDirectory(inbox);
    names = readdirSync(inbox).filter(name => /^[a-f0-9]{24}\.json$/.test(name)).sort().slice(0, 100);
  } catch (error) {
    result.failed++; logReason(log, 'receipt.inbox_unavailable', error); return result;
  }
  for (const name of names) {
    const file = path.join(inbox, name);
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const receipt = validateReceipt(readPrivateJson(file, null, { maxBytes: MAX_RECEIPT_BYTES }));
        const task = watcher.store.get(receipt.taskId);
        if (!task || receipt.source !== task.terminal) throw new Error('invalid_receipt_source');
        if (!task.closed) {
          if (receipt.delivered === true) watcher.ack!(task.id, 'hc_send_delivered');
          else watcher.enqueue!(receipt);
        }
        unlinkSync(file); result.processed++; break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException | null)?.code === 'LOCK_BUSY' && attempt === 0) continue;
        try {
          const quarantine = path.join(watcher.store.dir, 'report-quarantine'); ensureStateDirectory(quarantine);
          const stat = lstatSync(file);
          if (stat.isFile() && stat.uid === process.getuid!()) chmodSync(file, 0o600);
          renameSync(file, path.join(quarantine, `${randomBytes(12).toString('hex')}.json`));
          result.quarantined++; logReason(log, 'receipt.quarantined', error);
        } catch (quarantineError) {
          result.failed++; logReason(log, 'receipt.quarantine_failed', quarantineError);
        }
        break;
      }
    }
  }
  return result;
}
