import { createHash } from 'node:crypto';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';

export const MANAGED_ROLES = ['implementation', 'pr-review', 'pr-watch', 'planning'];
export const SCREEN_POLL_MS = 20_000;
export const STARTUP_WINDOW_MAX_MS = 1_800_000;
export const knownStates = new Set(['working', 'blocked', 'idle', 'done', 'finished', 'error']);
export const quietStates = new Set(['idle', 'done', 'finished']);
export const stateOf = row => knownStates.has(row?.status?.state)
  ? row.status.state === 'finished' ? 'done' : row.status.state : 'unknown';

export function harnessOf(row, task) {
  if (task?.harness) return task.harness;
  const app = row.status?.app;
  if (row.status != null && app) return ({ codex: 'codex', claude: 'claude', 'claude-code': 'claude', opencode: 'opencode' })[app] ?? 'shell';
  return ({ codex: 'codex', claude: 'claude', opencode: 'opencode' })[path.basename(row.foreground?.argv?.[0] ?? '')] ?? 'shell';
}

export function cleanScreen(text) {
  return stripVTControlCharacters(String(text)).replace(/\r/g, '').slice(-128 * 1024);
}

export function screenHash(text) {
  // Same background-agent timer normalization as the existing voice transport.
  const normalized = cleanScreen(text)
    .replace(/^(\s*◯\b[^\n]*?)\b(?:\d+m\s+)?\d+s(?:\s*·\s*[↓↑]\s*[\d.]+k?\s*tokens?)?/gm, '$1')
    .replace(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/g, '')
    .replace(/\b\d+(?:\.\d+)?s\b/g, '<timer>');
  return createHash('sha256').update(normalized).digest('hex');
}

export function startupDialog(text, harness) {
  if (!['codex', 'claude'].includes(harness)) return null;
  // Accept TUI box edges, retaining whole-line heading/selector anchors.
  const lines = cleanScreen(text).split('\n').filter(line => line.trim()).slice(-12)
    .map(line => line.replace(/^\s*[│┃║]\s?/, '').replace(/\s*[│┃║]\s*$/, ''));
  const has = regex => lines.some(line => regex.test(line));
  if (harness === 'codex') {
    if (has(/^\s*Trust this folder\?/i) && has(/^\s*[›>❯]?\s*(?:\d+\.\s*)?Trust and continue\b/i)) return 'trust_prompt';
    // No Codex confirmation pattern: approval wording is not a startup contract.
    // Binary strings embedded in prompt prose are not evidence of a UI heading.
  } else {
    if (has(/^\s*Quick safety check:\s*is this a project you created or one you trust\?/i)
        && has(/^\s*[›>❯]?\s*\d+\.\s*Yes,\s*I trust this folder\b/i)) return 'trust_prompt';
    if (has(/^\s*Do you want to proceed\??\s*$/i) && has(/^\s*[›>❯]?\s*\d+\.\s*Yes\b/i)) return 'confirm_prompt';
  }
  return null;
}
