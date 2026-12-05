import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';
import os from 'node:os';
import { DEFAULT_FUTURE_MARGIN_MS } from './transcript-buffer.mjs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { parseEnv } from 'node:util';
import { fileURLToPath } from 'node:url';
import { ensureStateDirectory, PrivateStateError, writePrivateText } from './private-state.ts';
import { isTailscaleIpv4 } from './tailnet-whois.ts';

export function voiceEnv(env = process.env) {
  const file = env.VOICE_CONFIG_FILE || (env === process.env ? fileURLToPath(new URL('../.env.local', import.meta.url)) : null);
  let local = {};
  if (file) {
    try { local = parseEnv(loadPrivateFile(file, { label: 'voice config', exactMode: 0o600, requireOwner: true })); }
    catch (error) {
      if (env.VOICE_CONFIG_FILE) throw error;
      try { lstatSync(file); } catch (missing) { if (missing.code === 'ENOENT') return { ...env }; }
      throw error;
    }
  }
  return Object.fromEntries(Object.entries({ ...local, ...env }).map(([key, value]) => [key,
    typeof value === 'string' ? value.replace(/^(?:\$HOME|\$\{HOME\}|~)(?=\/|$)/, os.homedir()) : value]));
}

export function loadConfig(env = process.env) {
  env = voiceEnv(env);
  if (env.HOST && env.HOST !== '127.0.0.1') {
    throw new Error('HOST must be 127.0.0.1');
  }
  const port = Number(env.PORT || 4791);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('PORT must be an integer from 0 to 65535');
  }
  const mode = env.VOICE_MODE || 'responses';
  if (!['responses', 'client'].includes(mode)) {
    throw new Error('VOICE_MODE must be responses or client');
  }
  const tailscaleHost = env.TAILSCALE_HOST || '';
  const allowedTailscaleLogin = (env.ALLOWED_TAILSCALE_LOGIN || '').toLowerCase();
  const tlsFlag = env.VOICE_TAILNET_TLS ?? '0';
  if (!['0', '1'].includes(tlsFlag)) throw new Error('VOICE_TAILNET_TLS must be 0 or 1');
  const typedTailnetFlag = env.VOICE_TYPED_TAILNET ?? '0';
  if (!['0', '1'].includes(typedTailnetFlag)) throw new Error('VOICE_TYPED_TAILNET must be 0 or 1');
  const typedBoxFlag = (env.VOICE_TYPED_BOX ?? 'off').toLowerCase();
  if (!['0', '1', 'off', 'on'].includes(typedBoxFlag)) throw new Error('VOICE_TYPED_BOX must be on, off, 1, or 0');
  if ((env.ALLOW_TAILSCALE === '1' || tlsFlag === '1') && (!tailscaleHost || !allowedTailscaleLogin)) {
    throw new Error('TAILSCALE_HOST and ALLOWED_TAILSCALE_LOGIN are required for Tailscale access');
  }
  if (tailscaleHost && !/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/i.test(tailscaleHost)) {
    throw new Error('TAILSCALE_HOST must be a hostname');
  }
  const maxSessionMs = Number(env.VOICE_MAX_SESSION_MS || 3 * 60 * 60 * 1000);
  if (!Number.isInteger(maxSessionMs) || maxSessionMs < 1 || maxSessionMs > 2_147_483_647) {
    throw new Error('VOICE_MAX_SESSION_MS must be a positive timer duration');
  }
  const orchTransport = env.VOICE_ORCH_TRANSPORT || 'hc';
  if (!['hc', 'auto', 'socket'].includes(orchTransport)) throw new Error('Invalid orchestrator transport');
  const escalationUpdateTtlMs = positiveTimer(env.VOICE_ESCALATION_UPDATE_TTL_MS, 14_400_000);
  if (escalationUpdateTtlMs > 86_400_000) throw new Error('Escalation update TTL exceeds retention');
  const stateDir = voiceStateDir(env);
  const tailnetTls = {
    enabled: tlsFlag === '1', bindHost: env.VOICE_TAILNET_TLS_BIND ?? '',
    port: boundedInteger(env.VOICE_TAILNET_TLS_PORT, 4792, 0, 65535),
    certPath: env.VOICE_TAILNET_TLS_CERT || path.join(stateDir, 'tls/leaf.pem'),
    keyPath: env.VOICE_TAILNET_TLS_KEY || path.join(stateDir, 'tls/leaf.key'),
    tailscaleBin: env.VOICE_TAILSCALE_BIN || 'tailscale',
    whoisTimeoutMs: boundedInteger(env.VOICE_TAILNET_WHOIS_TIMEOUT_MS, 2000, 200, 10000),
    whoisCacheTtlMs: boundedInteger(env.VOICE_TAILNET_WHOIS_CACHE_TTL_MS, 30000, 1000, 60000),
  };
  if (tailnetTls.enabled && !isTailscaleIpv4(tailnetTls.bindHost)) {
    throw new Error('VOICE_TAILNET_TLS_BIND must be a literal Tailscale IPv4 address');
  }
  const logPath = path.resolve(env.VOICE_LOG_FILE || path.join(stateDir, 'server.jsonl'));
  if (path.dirname(logPath) !== path.resolve(stateDir)) throw new Error('VOICE_LOG_FILE must be in VOICE_STATE_DIR');
  const liveUsdPerMinute = Number(env.VOICE_USD_PER_MINUTE ?? 0.05);
  if (!Number.isFinite(liveUsdPerMinute) || liveUsdPerMinute < 0) {
    throw new Error('VOICE_USD_PER_MINUTE must be a non-negative finite number');
  }
  const blockedPollMs = Number(env.VOICE_BLOCKED_POLL_MS || 3000);
  for (const value of [blockedPollMs]) {
    if (!Number.isInteger(value) || value < 1 || value > 2_147_483_647) throw new Error('Invalid blocked-alert timer');
  }
  const transcriptFutureMarginMs = Number(env.VOICE_TRANSCRIPT_FUTURE_MARGIN_MS ?? DEFAULT_FUTURE_MARGIN_MS);
  if (!Number.isFinite(transcriptFutureMarginMs) || transcriptFutureMarginMs < 0) {
    throw new Error('VOICE_TRANSCRIPT_FUTURE_MARGIN_MS must be a non-negative finite number');
  }
  return {
    host: '127.0.0.1', port, mode, tailnetTls,
    todoitBin: env.VOICE_TODOIT_BIN || 'todoit',
    todoitTimeoutMs: positiveTimer(env.VOICE_TODOIT_TIMEOUT_MS, 5000),
    voice: env.VOICE_NAME || 'meridian',
    responsesModel: env.VOICE_RESPONSES_MODEL || 'gpt-6-luna',
    keyPath: env.OPENAI_KEY_FILE || path.join(os.homedir(), '.config/console-voice/openai-key'),
    allowTailscale: env.ALLOW_TAILSCALE === '1',
    typedTailnet: typedTailnetFlag === '1',
    typedBox: typedBoxFlag === '1' || typedBoxFlag === 'on',
    allowedTailscaleLogin,
    orchTransport, escalationUpdateTtlMs,
    socketTimeoutMs: positiveTimer(env.VOICE_SOCKET_TIMEOUT_MS, 5000),
    orchestratorTerminal: env.VOICE_ORCH_TERMINAL || 'orch',
    blockedTerminal: env.VOICE_BLOCKED_TERMINAL || 'orch', hcBin: env.VOICE_HC_BIN || 'hc',
    tailscaleHost: tailscaleHost.toLowerCase(),
    settingsPath: voiceSettingsPath(env),
    removedSettingsEnv: Object.fromEntries(Object.entries({
      VOICE_REPLY_TIMEOUT_MS: 'answerTimeoutMs', VOICE_INBOX_PENDING_TTL_MS: 'pendingTtlMs',
    }).filter(([key]) => Object.hasOwn(env, key))),
    stateDir, maxSessionMs, logPath, liveUsdPerMinute, blockedPollMs, transcriptFutureMarginMs,
    inboxDeliveredTtlMs: positiveTimer(env.VOICE_INBOX_DELIVERED_TTL_MS, 1_800_000),
  };
}

function boundedInteger(value, fallback, min, max) {
  const number = Number(value ?? fallback);
  if (value === '' || !Number.isInteger(number) || number < min || number > max) throw new Error('Invalid tailnet TLS port or timer');
  return number;
}

function positiveTimer(value, fallback) {
  const duration = Number(value ?? fallback);
  if (!Number.isInteger(duration) || duration < 1 || duration > 2_147_483_647) throw new Error('Invalid inbox timer');
  return duration;
}

/** @param {string} filePath @param {{ label?: string, exactMode?: number, requireOwner?: boolean, validate?: (content: string) => boolean }} [options] */
export function loadPrivateFile(filePath, { label = 'private file', exactMode, requireOwner = false,
  validate = () => true } = {}) {
  let fd;
  let mode;
  try {
    const stat = lstatSync(filePath);
    mode = stat.mode & 0o777;
    if (!stat.isFile() || (stat.mode & 0o077) !== 0) throw new Error();
    if (exactMode !== undefined && mode !== exactMode) throw new Error();
    if (requireOwner && stat.uid !== process.getuid()) throw new Error();
    fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const opened = fstatSync(fd);
    mode = opened.mode & 0o777;
    if (!opened.isFile() || (opened.mode & 0o077) !== 0
        || opened.dev !== stat.dev || opened.ino !== stat.ino) throw new Error();
    if (exactMode !== undefined && mode !== exactMode) throw new Error();
    if (requireOwner && opened.uid !== process.getuid()) throw new Error();
    const content = readFileSync(fd, 'utf8');
    if (!validate(content)) throw new Error();
    return content;
  } catch {
    throw new Error(`Cannot load ${label}: ${filePath}${mode === undefined ? '' : ` (mode ${mode.toString(8).padStart(4, '0')})`}`);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function loadApiKey(keyPath) {
  return loadPrivateFile(keyPath, { label: 'API key',
    validate: content => /^[\x21-\x7e]+$/.test(content.trim()) }).trim();
}

export function loadHookToken(tokenPath) {
  return loadPrivateFile(tokenPath, { label: 'hook token', exactMode: 0o600, requireOwner: true,
    validate: content => /^[\x21-\x7e]+$/.test(content.trim()) }).trim();
}

export function voiceSettingsPath(env = process.env) {
  env = voiceEnv(env);
  return env.VOICE_SETTINGS_PATH || path.join(os.homedir(), '.config/console-voice/settings.json');
}

export function voiceStateDir(env = process.env) {
  env = voiceEnv(env);
  return env.VOICE_STATE_DIR || path.join(os.homedir(), '.config/console-voice');
}

export function ensureHookToken(stateDir) {
  ensureStateDirectory(stateDir);
  const file = path.join(stateDir, 'hook-token');
  try { lstatSync(file); } catch (error) {
    if (error.code !== 'ENOENT') throw new PrivateStateError('hook_token_unreadable');
    try { writePrivateText(file, `${randomBytes(32).toString('hex')}\n`, { exclusive: true }); }
    catch (error) {
      if (error instanceof PrivateStateError) throw error;
      if (error.code !== 'EEXIST') throw new PrivateStateError('hook_token_create_failed');
    }
  }
  try { return loadHookToken(file); }
  catch { throw new PrivateStateError('hook_token_invalid'); }
}
