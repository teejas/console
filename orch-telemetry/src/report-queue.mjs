import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { readdirSync, unlinkSync } from 'node:fs';
import { ensureStateDirectory, writePrivateJson } from '../../voice/src/private-state.mjs';
import { stateDirectory, readPrivateJson } from './task-store.mjs';

export function queueReceipt(receipt, { env = process.env } = {}) {
  const dir = stateDirectory(env); ensureStateDirectory(dir, { create: false });
  const inbox = path.join(dir, 'report-inbox'); ensureStateDirectory(inbox);
  writePrivateJson(path.join(inbox, `${randomBytes(12).toString('hex')}.json`), receipt, { exclusive: true });
}
export function drainReceipts(watcher) {
  const inbox = path.join(watcher.store.dir, 'report-inbox'); ensureStateDirectory(inbox);
  for (const name of readdirSync(inbox).filter(name => /^[a-f0-9]{24}\.json$/.test(name)).slice(0, 100)) {
    const file = path.join(inbox, name), receipt = readPrivateJson(file);
    const task = watcher.store.get(receipt.taskId);
    if (task && !task.closed && receipt.source === task.terminal) {
      if (receipt.delivered === true) watcher.ack(task.id, 'hc_send_delivered');
      else watcher.enqueue(receipt);
    }
    unlinkSync(file);
  }
}
