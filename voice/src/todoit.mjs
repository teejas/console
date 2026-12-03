import { execFile } from 'node:child_process';

const errors = {
  unavailable: [503, 'Todoit queue is unavailable'],
  timeout: [504, 'Todoit queue timed out'],
  invalid_output: [502, 'Todoit queue returned invalid data'],
};
export class TodoitError extends Error {
  constructor(kind) {
    super(errors[kind][1]); this.status = errors[kind][0];
  }
}

export function readTodoitQueue({ bin = 'todoit', timeoutMs = 5000, execFileImpl = execFile } = {}) {
  return new Promise((resolve, reject) => {
    try {
      execFileImpl(bin, ['api', 'queue', '{"limit":10}'], {
        encoding: 'utf8', shell: false, timeout: timeoutMs, maxBuffer: 256 * 1024,
      }, (error, stdout) => {
        if (error) {
          reject(new TodoitError(error.killed || error.code === 'ETIMEDOUT' ? 'timeout' : 'unavailable')); return;
        }
        try {
          const rows = JSON.parse(stdout);
          if (!Array.isArray(rows)) throw new Error();
          resolve(rows.slice(0, 10).map(row => {
            if (!row || typeof row.title !== 'string') throw new Error();
            return {
              title: row.title,
              priority: Number.isInteger(row.priority) && row.priority > 0 ? row.priority : null,
              due: typeof row.due === 'string' ? row.due : null,
              when: typeof row.when === 'string' ? row.when : null,
              urgency: ['done', 'overdue', 'soon', 'later'].includes(row.urgency) ? row.urgency : 'unknown',
            };
          }));
        } catch { reject(new TodoitError('invalid_output')); }
      });
    } catch { reject(new TodoitError('unavailable')); }
  });
}
