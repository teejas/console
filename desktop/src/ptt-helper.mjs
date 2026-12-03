import { spawn } from 'node:child_process';
import { isAbsolute, join, resolve } from 'node:path';

export const ALLOWED_STDERR_TOKENS = Object.freeze(new Set([
  'invalid_args', 'input_monitoring_denied', 'tap_create_failed',
  'tap_disabled_timeout', 'tap_disabled_user_input', 'permission_revoked',
]));

export function helperPath({ isPackaged, resourcesPath, appPath }) {
  const base = isPackaged ? resourcesPath : appPath;
  if (!isAbsolute(base)) throw new Error('PTT helper requires an absolute app path');
  return isPackaged ? resolve(base, '..', 'Helpers', 'ptt-helper') : join(base, 'build', 'ptt-helper');
}

export function startHelper({ filename, modifier, maxHoldMs, onEvent, onStatus, onStderr = () => {}, spawnImpl = spawn,
  setTimer = setTimeout, clearTimer = clearTimeout }) {
  if (!isAbsolute(filename) || !['left', 'right', 'either'].includes(modifier)
      || !Number.isInteger(maxHoldMs) || maxHoldMs < 1000 || maxHoldMs > 600000) throw new Error('Invalid PTT helper configuration');
  let child, ready = false, stopped = false, ended = false, line = '', dropping = false, stderrLine = '', stderrDropping = false, readyTimer;
  const finish = (reason, exitCode = null) => {
    if (ended || stopped) return;
    ended = true;
    clearTimer(readyTimer);
    onStatus({ available: false, reason, exitCode: Number.isInteger(exitCode) ? exitCode : null });
  };
  try {
    child = spawnImpl(filename, ['--modifier', modifier, '--max-hold-ms', String(maxHoldMs)], {
      shell: false, stdio: ['pipe', 'pipe', 'pipe'], env: {},
    });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      if (ended || stopped) return;
      for (const character of chunk) {
        if (character !== '\n') {
          if (!dropping && line.length < 128) line += character;
          else { dropping = true; line = ''; }
          continue;
        }
        if (!dropping) {
          let message;
          try { message = JSON.parse(line); } catch {}
          if (message && Object.keys(message).length === 1 && ['ready', 'down', 'up', 'cancel'].includes(message.type)) {
            if (message.type === 'ready' && !ready) {
              ready = true; clearTimer(readyTimer); onStatus({ available: true, reason: null, exitCode: null });
            } else if (ready && message.type !== 'ready') onEvent({ type: message.type });
          }
        }
        line = ''; dropping = false;
      }
    });
    if (child.stderr) {
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', chunk => {
        if (stopped) return;
        for (const character of chunk) {
          if (character !== '\n') {
            if (!stderrDropping && stderrLine.length < 64) stderrLine += character;
            else { stderrDropping = true; stderrLine = ''; }
            continue;
          }
          if (!stderrDropping) {
            const token = stderrLine.trim();
            if (ALLOWED_STDERR_TOKENS.has(token)) onStderr(token);
          }
          stderrLine = ''; stderrDropping = false;
        }
      });
      child.stderr.on('error', () => {});
    }
    const lostOutput = () => {
      if (ended || stopped) return;
      finish('helper_stopped'); child.kill('SIGTERM');
    };
    child.stdout.once('error', lostOutput);
    child.stdout.once('end', lostOutput);
    child.stdout.once('close', lostOutput);
    child.once('error', () => finish('helper_unavailable'));
    child.once('exit', code => finish(code === 78 ? 'input_monitoring_required' : 'helper_stopped', code));
    child.stdin.on('error', () => {});
    readyTimer = setTimer(() => { finish('helper_timeout'); child.kill('SIGTERM'); }, 3000);
  } catch { finish('helper_unavailable'); }
  return () => {
    stopped = true; clearTimer(readyTimer);
    child?.stdin.end();
    child?.kill('SIGTERM');
  };
}
