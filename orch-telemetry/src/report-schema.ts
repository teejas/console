import type { WorkerReceipt } from './types.ts';
export const MAX_REPORT_MESSAGE_BYTES = 16 * 1024;
export const MAX_RECEIPT_BYTES = 128 * 1024;
export const terminalPattern = /^(?:[A-Za-z0-9_.-]+\/)?[A-Za-z0-9_-]+$/;
export const validReportMessage = (message: unknown): message is string => typeof message === 'string' && Boolean(message.trim())
  && Buffer.byteLength(message) <= MAX_REPORT_MESSAGE_BYTES;

export function validateReceipt(value: unknown): WorkerReceipt {
  const receipt = value as WorkerReceipt | null;
  if (!receipt || Array.isArray(receipt) || (receipt.kind !== undefined && receipt.kind !== 'worker_report') || !/^tsk_[a-f0-9]{8}$/.test(receipt.taskId)
      || typeof receipt.source !== 'string' || !terminalPattern.test(receipt.source)
      || (receipt.target != null && receipt.target !== 'orch')
      || (receipt.delivered !== undefined && receipt.delivered !== true)
      || (receipt.delivered !== true && !validReportMessage(receipt.message))) throw new Error('invalid_receipt');
  return receipt;
}
