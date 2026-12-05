import { execFile } from 'node:child_process';

export type TodoitErrorKind = 'unavailable' | 'timeout' | 'invalid_output';

export interface TodoitItem {
  title: string;
  priority: number | null;
  due: string | null;
  when: string | null;
  urgency: 'done' | 'overdue' | 'soon' | 'later' | 'unknown';
}

export interface ReadTodoitOptions {
  bin?: string;
  timeoutMs?: number;
  execFileImpl?: typeof execFile;
}

const errors: Record<TodoitErrorKind, readonly [number, string]> = {
  unavailable: [503, 'Todoit queue is unavailable'],
  timeout: [504, 'Todoit queue timed out'],
  invalid_output: [502, 'Todoit queue returned invalid data'],
};
export class TodoitError extends Error {
  status: number;
  constructor(kind: TodoitErrorKind) {
    super(errors[kind][1]); this.status = errors[kind][0];
  }
}

export function readTodoitQueue({ bin = 'todoit', timeoutMs = 5000, execFileImpl = execFile }: ReadTodoitOptions = {}): Promise<TodoitItem[]> {
  return new Promise((resolve, reject) => {
    try {
      execFileImpl(bin, ['api', 'queue', '{"limit":10}'], {
        encoding: 'utf8', shell: false, timeout: timeoutMs, maxBuffer: 256 * 1024,
      }, (error, stdout) => {
        if (error) {
          reject(new TodoitError(error.killed || error.code === 'ETIMEDOUT' ? 'timeout' : 'unavailable')); return;
        }
        try {
          const rows: unknown = JSON.parse(stdout);
          if (!Array.isArray(rows)) throw new Error();
          resolve(rows.slice(0, 10).map((row: unknown): TodoitItem => {
            if (!row || typeof row !== 'object' || typeof (row as Record<string, unknown>).title !== 'string') throw new Error();
            const item = row as Record<string, unknown>;
            const urgency = item.urgency;
            return {
              title: item.title as string,
              priority: typeof item.priority === 'number' && Number.isInteger(item.priority) && item.priority > 0 ? item.priority : null,
              due: typeof item.due === 'string' ? item.due : null,
              when: typeof item.when === 'string' ? item.when : null,
              urgency: urgency === 'done' || urgency === 'overdue' || urgency === 'soon' || urgency === 'later' ? urgency : 'unknown',
            };
          }));
        } catch { reject(new TodoitError('invalid_output')); }
      });
    } catch { reject(new TodoitError('unavailable')); }
  });
}
