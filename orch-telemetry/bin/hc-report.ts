#!/usr/bin/env node
import path from 'node:path';
import type { ExecCommand } from '../src/hc-client.ts';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { exec } from '../src/hc-client.ts';
import { validReportMessage, terminalPattern } from '../src/report-schema.ts';
import { queueReceipt } from '../src/report-queue.ts';
import { watcherPost } from '../src/client.ts';

export async function hcReport(args: string[], { env = process.env, execImpl = exec, post = watcherPost, queue = queueReceipt }: { env?: NodeJS.ProcessEnv; execImpl?: ExecCommand; post?: typeof watcherPost; queue?: typeof queueReceipt } = {}) {
  try {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { task: { type: 'string' }, source: { type: 'string' } } });
    if (!/^tsk_[a-f0-9]{8}$/.test(values.task || '') || !terminalPattern.test(values.source || '') || positionals.length !== 1 || !validReportMessage(positionals[0])) return 2;
    let delivered = false;
    try {
      const result = await execImpl(env.ORCH_HC_BIN || 'hc', ['send', '--json', 'orch', positionals[0]],
        { encoding: 'utf8', timeout: 10_000, maxBuffer: 64 * 1024, shell: false });
      const send = JSON.parse(result.stdout);
      delivered = Number.isInteger(send.turn) && !send.error;
    } catch {}
    if (delivered) {
      try { await post('report-delivered', { taskId: values.task }, { env }); }
      catch { queue({ taskId: values.task, source: values.source, delivered: true }, { env }); }
      return 0;
    }
    const receipt = { taskId: values.task, source: values.source, target: 'orch', message: positionals[0] };
    try { await post('spool-enqueue', receipt, { env }); }
    catch { queue(receipt, { env }); }
    return 3;
  } catch { return 1; }
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = await hcReport(process.argv.slice(2));
  if (process.exitCode === 2) process.stderr.write('report_invalid: check task/source and message (maximum 16384 UTF-8 bytes)\n');
  if (process.exitCode === 1) process.stderr.write('report_delivery_unavailable\n');
}
