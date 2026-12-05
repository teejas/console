import { spawn } from 'node:child_process';
import { isAbsolute, join, resolve } from 'node:path';
import type {
  PttHelperEventType,
  PttHelperPathOptions,
  PttHelperProcess,
  PttHelperStderrToken,
  PttHelperUnavailableReason,
  StartHelperOptions,
  TimerHandle,
} from './types.d.ts';

export const ALLOWED_STDERR_TOKENS: ReadonlySet<PttHelperStderrToken> = Object.freeze(new Set<PttHelperStderrToken>([
  'invalid_args', 'input_monitoring_denied', 'tap_create_failed',
  'tap_disabled_timeout', 'tap_disabled_user_input', 'permission_revoked',
]));

const ALLOWED_EVENTS: ReadonlySet<string> = new Set(['ready', 'down', 'up', 'cancel']);

function isStderrToken(value: string): value is PttHelperStderrToken {
  return (ALLOWED_STDERR_TOKENS as ReadonlySet<string>).has(value);
}

export function helperPath({ isPackaged, resourcesPath, appPath }: PttHelperPathOptions): string {
  const base = isPackaged ? resourcesPath : appPath;
  if (typeof base !== 'string' || !isAbsolute(base)) throw new Error('PTT helper requires an absolute app path');
  return isPackaged ? resolve(base, '..', 'Helpers', 'ptt-helper') : join(base, 'build', 'ptt-helper');
}

export function startHelper({
  filename,
  modifier,
  maxHoldMs,
  onEvent,
  onStatus,
  onStderr = () => {},
  spawnImpl = spawn,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
}: StartHelperOptions): () => void {
  if (!isAbsolute(filename) || !['left', 'right', 'either'].includes(modifier)
      || !Number.isInteger(maxHoldMs) || maxHoldMs < 1000 || maxHoldMs > 600000) throw new Error('Invalid PTT helper configuration');
  let child: PttHelperProcess | undefined;
  let ready = false;
  let stopped = false;
  let ended = false;
  let line = '';
  let dropping = false;
  let stderrLine = '';
  let stderrDropping = false;
  let readyTimer: TimerHandle;
  const finish = (reason: PttHelperUnavailableReason, exitCode: number | null = null): void => {
    if (ended || stopped) return;
    ended = true;
    clearTimer(readyTimer);
    onStatus({ available: false, reason, exitCode: Number.isInteger(exitCode) ? exitCode : null });
  };
  try {
    const spawned = spawnImpl(filename, ['--modifier', modifier, '--max-hold-ms', String(maxHoldMs)], {
      shell: false, stdio: ['pipe', 'pipe', 'pipe'], env: {},
    });
    if (!spawned.stdout || !spawned.stdin) throw new Error('PTT helper stdio unavailable');
    child = spawned as PttHelperProcess;
    const activeChild = child;
    activeChild.stdout.setEncoding('utf8');
    activeChild.stdout.on('data', chunk => {
      if (ended || stopped) return;
      for (const character of chunk) {
        if (character !== '\n') {
          if (!dropping && line.length < 128) line += character;
          else { dropping = true; line = ''; }
          continue;
        }
        if (!dropping) {
          let message: unknown;
          try { message = JSON.parse(line); } catch {}
          if (message && typeof message === 'object' && !Array.isArray(message)) {
            const record = message as Record<string, unknown>;
            if (Object.keys(record).length === 1 && typeof record.type === 'string' && ALLOWED_EVENTS.has(record.type)) {
              if (record.type === 'ready' && !ready) {
                ready = true; clearTimer(readyTimer); onStatus({ available: true, reason: null, exitCode: null });
              } else if (ready && record.type !== 'ready') {
                onEvent({ type: record.type as PttHelperEventType });
              }
            }
          }
        }
        line = ''; dropping = false;
      }
    });
    if (activeChild.stderr) {
      activeChild.stderr.setEncoding('utf8');
      activeChild.stderr.on('data', chunk => {
        if (stopped) return;
        for (const character of chunk) {
          if (character !== '\n') {
            if (!stderrDropping && stderrLine.length < 64) stderrLine += character;
            else { stderrDropping = true; stderrLine = ''; }
            continue;
          }
          if (!stderrDropping) {
            const token = stderrLine.trim();
            if (isStderrToken(token)) onStderr(token);
          }
          stderrLine = ''; stderrDropping = false;
        }
      });
      activeChild.stderr.on('error', () => {});
    }
    const lostOutput = (): void => {
      if (ended || stopped) return;
      finish('helper_stopped'); activeChild.kill('SIGTERM');
    };
    activeChild.stdout.once('error', lostOutput);
    activeChild.stdout.once('end', lostOutput);
    activeChild.stdout.once('close', lostOutput);
    activeChild.once('error', () => finish('helper_unavailable'));
    activeChild.once('exit', code => finish(code === 78 ? 'input_monitoring_required' : 'helper_stopped', code));
    activeChild.stdin.on('error', () => {});
    readyTimer = setTimer(() => { finish('helper_timeout'); activeChild.kill('SIGTERM'); }, 3000);
  } catch { finish('helper_unavailable'); }
  return () => {
    stopped = true; clearTimer(readyTimer);
    child?.stdin.end();
    child?.kill('SIGTERM');
  };
}
