import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { notify } from '../../voice/bin/notify.mjs';

const exec = promisify(execFile);
export function todoitSink({ bin = process.env.ORCH_TODOIT_BIN || 'todoit', machine = process.env.ORCH_TODOIT_MACHINE,
  hcBin = process.env.ORCH_HC_BIN || 'hc', execImpl = exec } = {}) {
  async function api(op, body) {
    const args = ['api', op, JSON.stringify(body)];
    const result = await execImpl(machine ? hcBin : bin, machine ? ['exec', '--on', machine, bin, ...args] : args,
      { encoding: 'utf8', timeout: 3000, maxBuffer: 256 * 1024, shell: false });
    return JSON.parse(result.stdout);
  }
  const marker = alert => `[console-orch:${alert.key}]`;
  async function find(alert) {
    const rows = await api('list', { done: false });
    if (!Array.isArray(rows)) throw new Error('invalid_todoit_rows');
    const own = rows.find(row => row.description?.includes(marker(alert)));
    if (own) return { id: own.id, owned: true };
    if (alert.kind === 'worker_blocked') {
      const existing = rows.find(row => /^decide:/i.test(row.title) && [alert.terminal, alert.branch]
        .filter(Boolean).some(value => row.title.includes(value)));
      if (existing) return { id: existing.id, owned: false };
    }
    return null;
  }
  return {
    find,
    async open(alert) {
      const existing = await find(alert);
      if (existing) return existing;
      const row = await api('add', { kind: 'todo', title: alert.title, due: 'tomorrow 00:00', priority: 1, description: marker(alert) });
      if (typeof row?.id !== 'string' || !row.id) throw new Error('invalid_todoit_result');
      return { id: row.id, owned: true };
    },
    async update(id, title) { await api('update', { id, title }); },
    async complete(id) { await api('complete', { id }); },
  };
}

export async function voiceSink(notice) {
  // Reuse the deployed loopback notice client and its independent voice token.
  await notify(['--key', notice.key, '--urgent', notice.text]);
}
