#!/usr/bin/env node
import type { CanvasArgs, CanvasCliOptions, CanvasListPayload, ClaudeSettings, DeliveryPathOptions, SettingsPathsOptions } from './types.d.ts';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { loadHookToken, parsePort, voiceEnv, voiceStateDir } from '../src/config.ts';
import {
  CANVAS_ID_RE,
  canvasTokenPath,
  loadCanvasToken,
  MAX_MANIFEST_BYTES,
  MAX_RENDER_HTML_BYTES,
  MAX_SET_DATA_BYTES,
} from '../src/canvas.mjs';
import { CANVAS_ACTION_ID_RE } from '../src/canvas-actions.mjs';
import { heartbeatStale } from '../src/orch-watch.mjs';
import { interactiveClaude } from '../hooks/hook-client.ts';

const execFileAsync = promisify(execFile);
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const GAME_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const SESSION_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

const USAGE = `Usage:
  canvas render <id> <file.html|-> [--title "..."] [--pin] [--manifest <walkthrough.json>] [--data <file.json|->] [--interactions <file.json|->]
  canvas set-data <id> <file.json|-> [--expected-data-revision <N>] [--instance-id <uuid>]
  canvas wait <id> [--timeout <1-25>] [--instance-id <uuid>] [--game-id <gameId>] [--after-action-id <actionId>] [--session-id <sessionId>]
  canvas close <id>
  canvas navigate <id> <page>
  canvas list

Notes:
  To cancel or reject an unresolved move on an interactive canvas, commit canonical
  data via set-data --expected-data-revision <N> --instance-id <uuid> with
  canceledEventId/canceledActionId (cancels), rejectedEventId (rejects), or a new
  gameId (cancels). A canceled move still in the watcher spool may still arrive in
  the next hook context and should be ignored.
`;

function parseFlagValue(rest: string[], index: number, flag: string) {
  const arg = rest[index];
  if (arg === flag) {
    if (index + 1 >= rest.length || !rest[index + 1]) throw new Error(`${flag} requires a value`);
    return { value: rest[index + 1], nextIndex: index + 1 };
  }
  const value = arg.slice(flag.length + 1);
  if (!value) throw new Error(`${flag} requires a value`);
  return { value, nextIndex: index };
}

function expandHomePath(value: string, homeDir: string) {
  if (typeof value !== 'string' || !value) return value;
  if (value === '~') return homeDir;
  if (value.startsWith('~/')) return path.join(homeDir, value.slice(2));
  if (value.startsWith('$HOME/')) return path.join(homeDir, value.slice(6));
  if (value.startsWith('${HOME}/')) return path.join(homeDir, value.slice(8));
  return value;
}

export function extractCommandEnvVar(command: string, name: string, homeDir = os.homedir()) {
  if (typeof command !== 'string' || !command) return null;
  const re = new RegExp(`(?:^|[\\s;|&])${name}=(?:'([^']*)'|"([^"]*)"|([^\\s;|&]+))`);
  const match = re.exec(command);
  if (!match) return null;
  const raw = match[1] ?? match[2] ?? match[3] ?? '';
  return raw ? expandHomePath(raw, homeDir) : null;
}

function findPostToolUseCanvasHookCommand(settings: ClaudeSettings) {
  const entries = settings?.hooks?.PostToolUse;
  if (!Array.isArray(entries)) return null;
  for (const entry of entries) {
    const list = Array.isArray(entry?.hooks) ? entry.hooks : [entry];
    for (const hook of list) {
      if (typeof hook?.command === 'string' && hook.command.includes('inject-voice-inbox')) {
        return hook.command;
      }
    }
  }
  return null;
}

export function candidateClaudeSettingsPaths({ env = process.env, cwd = process.cwd(), homeDir = env.HOME || os.homedir() }: SettingsPathsOptions = {}) {
  if (env.CLAUDE_SETTINGS_PATH) return [env.CLAUDE_SETTINGS_PATH];
  const out: string[] = [];
  const seen = new Set();
  const add = (filePath: string) => {
    const resolved = path.resolve(filePath);
    if (!seen.has(resolved)) { seen.add(resolved); out.push(resolved); }
  };
  const walkFrom = (startDir: string) => {
    let dir = path.resolve(startDir);
    for (let depth = 0; depth < 32; depth++) {
      add(path.join(dir, '.claude', 'settings.local.json'));
      add(path.join(dir, '.claude', 'settings.json'));
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  };
  if (env.CLAUDE_PROJECT_DIR) walkFrom(env.CLAUDE_PROJECT_DIR);
  walkFrom(cwd);
  add(path.join(homeDir, '.claude', 'settings.local.json'));
  add(path.join(homeDir, '.claude', 'settings.json'));
  return out;
}

export async function verifyCanvasWaitDeliveryPath({
  env = process.env,
  cwd = process.cwd(),
  homeDir = env.HOME || os.homedir(),
  now = Date.now,
  execImpl = execFileAsync,
  interactiveImpl = interactiveClaude,
  readFileImpl = readFile,
  loadHookTokenImpl = loadHookToken,
  heartbeatStaleImpl = heartbeatStale,
}: DeliveryPathOptions = {}) {
  if (env.CLAUDE_AGENT_ID || env.AGENT_ID) {
    return { ok: false, reason: 'delivery_unavailable', detail: 'subagent_not_eligible' };
  }
  if (!env.HC_TERMINAL_ID) {
    return { ok: false, reason: 'delivery_unavailable', detail: 'missing_terminal_id' };
  }
  try {
    const { stdout } = await execImpl(env.VOICE_HC_BIN || 'hc', ['get', env.VOICE_ORCH_TERMINAL || 'orch', '--json'], {
      timeout: 700,
      maxBuffer: 64 * 1024,
    });
    const orch = JSON.parse(stdout);
    if (orch?.address !== env.HC_TERMINAL_ID || orch?.state !== 'live' || orch?.status?.app !== 'claude-code') {
      return { ok: false, reason: 'delivery_unavailable', detail: 'not_top_level_coordinator' };
    }
  } catch {
    return { ok: false, reason: 'delivery_unavailable', detail: 'coordinator_lookup_failed' };
  }
  try {
    const pid = await interactiveImpl({ execImpl });
    if (!pid) return { ok: false, reason: 'delivery_unavailable', detail: 'non_interactive_coordinator' };
  } catch {
    return { ok: false, reason: 'delivery_unavailable', detail: 'coordinator_identity_failed' };
  }

  const settingsPaths = candidateClaudeSettingsPaths({ env, cwd, homeDir });
  let hookCommand = null;
  let parsedAnySettings = false;
  for (const candidate of settingsPaths) {
    try {
      const rawSettings = await readFileImpl(candidate, 'utf8');
      const parsedSettings = JSON.parse(rawSettings);
      parsedAnySettings = true;
      const found = findPostToolUseCanvasHookCommand(parsedSettings);
      if (found) { hookCommand = found; break; }
    } catch {}
  }
  if (!hookCommand) {
    return {
      ok: false,
      reason: 'delivery_unavailable',
      detail: parsedAnySettings ? 'post_tool_use_hook_missing' : 'hook_config_unreadable',
    };
  }

  const watcherDir = env.ORCH_WATCH_STATE_DIR
    || extractCommandEnvVar(hookCommand, 'ORCH_WATCH_STATE_DIR', homeDir)
    || path.join(homeDir, '.local/state/console-orch');
  const watcherPort = Number(env.ORCH_WATCH_PORT
    || extractCommandEnvVar(hookCommand, 'ORCH_WATCH_PORT', homeDir)
    || 4792);
  if (!Number.isInteger(watcherPort) || watcherPort < 1 || watcherPort > 65535) {
    return { ok: false, reason: 'delivery_unavailable', detail: 'invalid_watcher_port' };
  }
  const heartbeatPath = env.ORCH_WATCH_HEARTBEAT_PATH
    || extractCommandEnvVar(hookCommand, 'ORCH_WATCH_HEARTBEAT_PATH', homeDir)
    || path.join(watcherDir, 'watcher-heartbeat.json');
  if (!heartbeatPath || heartbeatStaleImpl(heartbeatPath, now())) {
    return { ok: false, reason: 'delivery_unavailable', detail: 'watcher_heartbeat_missing_or_stale' };
  }
  try {
    loadHookTokenImpl(path.join(watcherDir, 'hook-token'));
  } catch {
    return { ok: false, reason: 'delivery_unavailable', detail: 'watcher_token_missing' };
  }
  return { ok: true };
}

async function readStreamBounded(stream: AsyncIterable<string | Buffer>, maxBytes: number) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    size += buf.length;
    if (size > maxBytes) throw new Error(`Input exceeds ${maxBytes} byte limit`);
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function readSource(source: string, { stdin, readFileImpl, maxBytes }: { stdin: AsyncIterable<string | Buffer>; readFileImpl: (file: string, encoding: 'utf8') => Promise<string>; maxBytes: number }) {
  if (source === '-') return readStreamBounded(stdin, maxBytes);
  const content = await readFileImpl(source, 'utf8');
  if (Buffer.byteLength(content, 'utf8') > maxBytes) {
    throw new Error(`Input exceeds ${maxBytes} byte limit`);
  }
  return content;
}

export function parseCanvasArgs(argv: string[]): CanvasArgs {
  const [command, ...rest] = argv;
  if (!command || command === '-h' || command === '--help') {
    return { command: 'help' };
  }
  if (command === 'list') {
    if (rest.length > 0) throw new Error('list takes no arguments');
    return { command: 'list' };
  }
  if (command === 'navigate') {
    if (rest.length !== 2) throw new Error('Usage: canvas navigate <id> <page>');
    const [id, rawPage] = rest;
    if (!CANVAS_ID_RE.test(id)) throw new Error('Invalid canvas id');
    const page = Number(rawPage);
    if (!/^[1-9][0-9]*$/.test(rawPage) || !Number.isSafeInteger(page) || page > 200) {
      throw new Error('Page must be an integer from 1 to 200');
    }
    return { command: 'navigate', id, page };
  }
  if (command === 'close') {
    if (rest.length !== 1) throw new Error('Usage: canvas close <id>');
    const [id] = rest;
    if (!CANVAS_ID_RE.test(id)) throw new Error('Invalid canvas id');
    return { command: 'close', id };
  }
  if (command === 'set-data') {
    const positional = [];
    let expectedDataRevision;
    let instanceId;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === '--expected-data-revision' || arg.startsWith('--expected-data-revision=')) {
        const parsedFlag = parseFlagValue(rest, i, '--expected-data-revision');
        i = parsedFlag.nextIndex;
        if (!/^(?:0|[1-9][0-9]*)$/.test(parsedFlag.value)) {
          throw new Error('--expected-data-revision must be a nonnegative integer');
        }
        const rev = Number(parsedFlag.value);
        if (!Number.isSafeInteger(rev)) throw new Error('--expected-data-revision must be a nonnegative integer');
        expectedDataRevision = rev;
      } else if (arg === '--instance-id' || arg.startsWith('--instance-id=')) {
        const parsedFlag = parseFlagValue(rest, i, '--instance-id');
        i = parsedFlag.nextIndex;
        if (!UUID_V4_RE.test(parsedFlag.value)) throw new Error('--instance-id must be a UUID v4');
        instanceId = parsedFlag.value.toLowerCase();
      } else if (arg.startsWith('--')) {
        throw new Error(`Unknown option: ${arg}`);
      } else {
        positional.push(arg);
      }
    }
    if (positional.length !== 2) {
      throw new Error('Usage: canvas set-data <id> <file.json|-> [--expected-data-revision <N>] [--instance-id <uuid>]');
    }
    const [id, source] = positional;
    if (!CANVAS_ID_RE.test(id)) throw new Error('Invalid canvas id');
    return { command: 'set-data', id, source, expectedDataRevision, instanceId };
  }
  if (command === 'wait') {
    const positional = [];
    let timeoutSec = 25;
    let instanceId;
    let gameId;
    let afterActionId;
    let sessionId;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === '--timeout' || arg.startsWith('--timeout=')) {
        const parsedFlag = parseFlagValue(rest, i, '--timeout');
        i = parsedFlag.nextIndex;
        const val = Number(parsedFlag.value);
        if (!Number.isFinite(val) || val <= 0 || val > 25) {
          throw new Error('--timeout must be a number between 0 and 25');
        }
        timeoutSec = val;
      } else if (arg === '--instance-id' || arg.startsWith('--instance-id=')) {
        const parsedFlag = parseFlagValue(rest, i, '--instance-id');
        i = parsedFlag.nextIndex;
        if (!UUID_V4_RE.test(parsedFlag.value)) throw new Error('--instance-id must be a UUID v4');
        instanceId = parsedFlag.value.toLowerCase();
      } else if (arg === '--game-id' || arg.startsWith('--game-id=')) {
        const parsedFlag = parseFlagValue(rest, i, '--game-id');
        i = parsedFlag.nextIndex;
        if (!GAME_ID_RE.test(parsedFlag.value)) throw new Error('--game-id is invalid');
        gameId = parsedFlag.value;
      } else if (arg === '--after-action-id' || arg.startsWith('--after-action-id=')) {
        const parsedFlag = parseFlagValue(rest, i, '--after-action-id');
        i = parsedFlag.nextIndex;
        if (!CANVAS_ACTION_ID_RE.test(parsedFlag.value)) throw new Error('--after-action-id is invalid');
        afterActionId = parsedFlag.value;
      } else if (arg === '--session-id' || arg.startsWith('--session-id=')) {
        const parsedFlag = parseFlagValue(rest, i, '--session-id');
        i = parsedFlag.nextIndex;
        if (!SESSION_ID_RE.test(parsedFlag.value)) throw new Error('--session-id is invalid');
        sessionId = parsedFlag.value;
      } else if (arg.startsWith('--')) {
        throw new Error(`Unknown option: ${arg}`);
      } else {
        positional.push(arg);
      }
    }
    if (positional.length !== 1) {
      throw new Error('Usage: canvas wait <id> [--timeout <1-25>] [--instance-id <uuid>] [--game-id <gameId>] [--after-action-id <actionId>] [--session-id <sessionId>]');
    }
    const [id] = positional;
    if (!CANVAS_ID_RE.test(id)) throw new Error('Invalid canvas id');
    return { command: 'wait', id, timeoutSec, instanceId, gameId, afterActionId, sessionId };
  }
  if (command === 'render') {
    const positional = [];
    let title;
    let pinned;
    let manifest;
    let data;
    let interactions;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === '--pin') {
        pinned = true;
      } else if (arg === '--title') {
        if (i + 1 >= rest.length) throw new Error('--title requires a value');
        title = rest[++i];
      } else if (arg.startsWith('--title=')) {
        title = arg.slice('--title='.length);
      } else if (arg === '--manifest' || arg.startsWith('--manifest=')) {
        const parsedFlag = parseFlagValue(rest, i, '--manifest');
        i = parsedFlag.nextIndex;
        manifest = parsedFlag.value;
      } else if (arg === '--data' || arg.startsWith('--data=')) {
        const parsedFlag = parseFlagValue(rest, i, '--data');
        i = parsedFlag.nextIndex;
        data = parsedFlag.value;
      } else if (arg === '--interactions' || arg.startsWith('--interactions=')) {
        const parsedFlag = parseFlagValue(rest, i, '--interactions');
        i = parsedFlag.nextIndex;
        interactions = parsedFlag.value;
      } else if (arg.startsWith('--')) {
        throw new Error(`Unknown option: ${arg}`);
      } else {
        positional.push(arg);
      }
    }
    if (positional.length !== 2) {
      throw new Error('Usage: canvas render <id> <file.html|-> [--title "..."] [--pin] [--manifest <walkthrough.json>] [--data <file.json|->] [--interactions <file.json|->]');
    }
    const [id, source] = positional;
    if (!CANVAS_ID_RE.test(id)) throw new Error('Invalid canvas id');
    if (source === '-' && manifest === '-') {
      throw new Error('Cannot read both HTML and manifest from stdin (-)');
    }
    const stdinCount = [source, manifest, data, interactions].filter(v => v === '-').length;
    if (stdinCount > 1) {
      throw new Error('Cannot read multiple inputs from stdin (-)');
    }
    return { command: 'render', id, source, title, pinned, manifest, data, interactions };
  }
  throw new Error(`Unknown command: ${command}`);
}

export async function runCanvasCli({
  argv = process.argv.slice(2),
  env = process.env,
  cwd = process.cwd(),
  homeDir = undefined,
  stdin = process.stdin,
  stdout = process.stdout,
  stderr = process.stderr,
  fetchImpl = fetch,
  readFileImpl = readFile,
  verifyDeliveryPathImpl = verifyCanvasWaitDeliveryPath,
  execImpl = execFileAsync,
  interactiveImpl = interactiveClaude,
  loadHookTokenImpl = loadHookToken,
  heartbeatStaleImpl = heartbeatStale,
  now = Date.now,
}: CanvasCliOptions = {}) {
  try {
    env = voiceEnv(env);
    const parsed = parseCanvasArgs(argv);
    if (parsed.command === 'help') {
      stdout.write(USAGE);
      return 0;
    }

    const port = parsePort(env.PORT, { allowZero: false });
    const tokenFile = env.CANVAS_TOKEN_FILE || canvasTokenPath(voiceStateDir(env));
    const token = loadCanvasToken(tokenFile);
    const baseUrl = `http://127.0.0.1:${port}`;
    const headers: Record<string, string> = { Authorization: `Bearer ${token}` };

    let url;
    let method = 'POST';
    let body;
    let requestTimeoutMs = 10_000;

    if (parsed.command === 'list') {
      url = `${baseUrl}/internal/canvas`;
      method = 'GET';
    } else if (parsed.command === 'close') {
      url = `${baseUrl}/internal/canvas/close`;
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify({ id: parsed.id });
    } else if (parsed.command === 'navigate') {
      url = `${baseUrl}/internal/canvas/navigate`;
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify({ id: parsed.id, page: parsed.page });
    } else if (parsed.command === 'set-data') {
      const rawJson = await readSource(parsed.source, {
        stdin,
        readFileImpl,
        maxBytes: MAX_SET_DATA_BYTES,
      });
      let data;
      try { data = JSON.parse(rawJson); }
      catch { throw new Error('set-data input must be valid JSON'); }
      url = `${baseUrl}/internal/canvas/set-data`;
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify({
        id: parsed.id,
        data,
        ...(parsed.expectedDataRevision !== undefined ? { expectedDataRevision: parsed.expectedDataRevision } : {}),
        ...(parsed.instanceId !== undefined ? { instanceId: parsed.instanceId } : {}),
      });
    } else if (parsed.command === 'wait') {
      const delivery = await verifyDeliveryPathImpl({
        env,
        cwd,
        homeDir: homeDir ?? env.HOME ?? os.homedir(),
        now,
        execImpl,
        interactiveImpl,
        readFileImpl,
        loadHookTokenImpl,
        heartbeatStaleImpl,
      });
      if (!delivery?.ok) {
        const detail = delivery?.detail ? ` (${delivery.detail})` : '';
        stderr.write(`Error: delivery_unavailable${detail}\n`);
        return 1;
      }
      const listRes = await fetchImpl(`${baseUrl}/internal/canvas`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
        redirect: 'error',
        signal: AbortSignal.timeout(5_000),
      });
      let listPayload: CanvasListPayload | null = null;
      try { listPayload = await listRes.json() as CanvasListPayload; } catch {}
      if (!listRes.ok || !Array.isArray(listPayload?.canvases)) {
        stderr.write(`Error (${listRes.status}): delivery_unavailable\n`);
        return 1;
      }
      const target = listPayload.canvases.find(item => item.id === parsed.id);
      if (!target) {
        stderr.write('Error (404): Canvas not found\n');
        return 1;
      }
      if (!target.interactions?.enabled) {
        stderr.write('Error (403): Canvas interactions are not enabled for this canvas\n');
        return 1;
      }
      if (parsed.instanceId && target.instanceId?.toLowerCase() !== parsed.instanceId) {
        stderr.write('Error (409): stale_instance\n');
        return 1;
      }
      if (parsed.gameId && typeof target.data?.gameId === 'string' && target.data.gameId !== parsed.gameId) {
        stderr.write('Error (409): stale_game\n');
        return 1;
      }
      url = `${baseUrl}/internal/canvas/wait`;
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify({
        id: parsed.id,
        timeoutSec: parsed.timeoutSec,
        ...(parsed.instanceId !== undefined ? { instanceId: parsed.instanceId } : {}),
        ...(parsed.gameId !== undefined ? { gameId: parsed.gameId } : {}),
        ...(parsed.afterActionId !== undefined ? { afterActionId: parsed.afterActionId } : {}),
        ...(parsed.sessionId !== undefined ? { sessionId: parsed.sessionId } : {}),
      });
      requestTimeoutMs = Math.ceil(parsed.timeoutSec * 1000) + 5_000;
    } else if (parsed.command === 'render') {
      const html = await readSource(parsed.source, {
        stdin,
        readFileImpl,
        maxBytes: MAX_RENDER_HTML_BYTES,
      });
      let manifest;
      if (parsed.manifest !== undefined) {
        const rawManifest = await readSource(parsed.manifest, {
          stdin,
          readFileImpl,
          maxBytes: MAX_MANIFEST_BYTES * 2,
        });
        try { manifest = JSON.parse(rawManifest); }
        catch { throw new Error('manifest input must be valid JSON'); }
        if (Buffer.byteLength(JSON.stringify(manifest), 'utf8') > MAX_MANIFEST_BYTES) {
          throw new Error(`Manifest exceeds ${MAX_MANIFEST_BYTES} byte limit`);
        }
      }
      let data;
      if (parsed.data !== undefined) {
        const rawData = await readSource(parsed.data, {
          stdin,
          readFileImpl,
          maxBytes: MAX_SET_DATA_BYTES,
        });
        try { data = JSON.parse(rawData); }
        catch { throw new Error('data input must be valid JSON'); }
      }
      let interactions;
      if (parsed.interactions !== undefined) {
        const rawInteractions = await readSource(parsed.interactions, {
          stdin,
          readFileImpl,
          maxBytes: 4 * 1024,
        });
        try { interactions = JSON.parse(rawInteractions); }
        catch { throw new Error('interactions input must be valid JSON'); }
      }
      url = `${baseUrl}/internal/canvas/render`;
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify({
        id: parsed.id,
        html,
        ...(parsed.title !== undefined ? { title: parsed.title } : {}),
        ...(parsed.pinned !== undefined ? { pinned: parsed.pinned } : {}),
        ...(manifest !== undefined ? { manifest } : {}),
        ...(data !== undefined ? { data } : {}),
        ...(interactions !== undefined ? { interactions } : {}),
      });
    }

    const response = await fetchImpl(url!, {
      method,
      headers,
      ...(body !== undefined ? { body } : {}),
      redirect: 'error',
      signal: AbortSignal.timeout(requestTimeoutMs),
    });

    const text = await response.text();
    let payload = null;
    try { payload = JSON.parse(text); } catch {}
    if (!response.ok) {
      const message = typeof payload?.error === 'string' ? payload.error : `HTTP ${response.status}`;
      stderr.write(`Error (${response.status}): ${message}\n`);
      return 1;
    }

    if (parsed.command === 'list') {
      const list = Array.isArray(payload?.canvases) ? payload.canvases : [];
      for (const item of list) {
        const pinMark = item.pinned ? ' [pinned]' : '';
        stdout.write(`${item.id}\t${item.title}${pinMark}\n`);
      }
    } else {
      stdout.write(`${JSON.stringify(payload)}\n`);
    }
    return 0;
  } catch (error) {
    stderr.write(`${error instanceof Error ? error.message : 'Canvas CLI failed'}\n`);
    return 1;
  }
}

if (process.argv[1] && [import.meta.url, new URL('./canvas.mjs', import.meta.url).href].includes(pathToFileURL(path.resolve(process.argv[1])).href)) {
  process.exitCode = await runCanvasCli();
}
