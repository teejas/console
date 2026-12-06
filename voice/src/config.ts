import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';
import os from 'node:os';
import { DEFAULT_FUTURE_MARGIN_MS } from './transcript-buffer.ts';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { parseEnv } from 'node:util';
import { fileURLToPath } from 'node:url';
import { ensureStateDirectory, PrivateStateError, writePrivateText } from './private-state.ts';
import { isTailscaleIpv4 } from './tailnet-whois.ts';
import { ORCH_TRANSPORTS } from './settings-schema.ts';
import { z } from 'zod';

export function voiceEnv(env: NodeJS.ProcessEnv = process.env) {
  const file = env.VOICE_CONFIG_FILE || (env === process.env ? fileURLToPath(new URL('../.env.local', import.meta.url)) : null);
  let local: NodeJS.ProcessEnv = {};
  if (file) {
    try { local = parseEnv(loadPrivateFile(file, { label: 'voice config', exactMode: 0o600, requireOwner: true })); }
    catch (error) {
      if (env.VOICE_CONFIG_FILE) throw error;
      try { lstatSync(file); } catch (missing) { if ((missing as NodeJS.ErrnoException).code === 'ENOENT') return { ...env }; }
      throw error;
    }
  }
  return Object.fromEntries(Object.entries({ ...local, ...env }).map(([key, value]) => [key,
    typeof value === 'string' ? value.replace(/^(?:\$HOME|\$\{HOME\}|~)(?=\/|$)/, os.homedir()) : value]));
}

function emptyToUndefined(value: unknown): unknown {
  return value === '' ? undefined : value;
}

function portSchema(allowZero: boolean) {
  const message = `PORT must be an integer from ${allowZero ? 0 : 1} to 65535`;
  return z.preprocess(value => value === undefined || value === '' ? '4791' : value,
    z.string({ error: message }).regex(/^\d+$/, { error: message }).transform(Number)
      .pipe(z.number({ error: message }).int({ error: message })
        .min(allowZero ? 0 : 1, { error: message }).max(65535, { error: message })));
}

export function parsePort(raw: string | undefined, { allowZero }: { allowZero: boolean }): number {
  const parsed = portSchema(allowZero).safeParse(raw);
  if (!parsed.success) throw new Error(parsed.error.issues[0].message);
  return parsed.data;
}

function timerSchema(fallback: number, message = 'Invalid inbox timer', emptyDefault = false) {
  return z.preprocess(value => Number(emptyDefault ? value || fallback : value ?? fallback),
    z.number({ error: message }).int({ error: message }).min(1, { error: message })
      .max(2_147_483_647, { error: message }));
}

function boundedIntegerSchema(fallback: number, min: number, max: number) {
  const message = 'Invalid tailnet TLS port or timer';
  return z.preprocess(value => value === '' ? NaN : Number(value ?? fallback),
    z.number({ error: message }).int({ error: message }).min(min, { error: message }).max(max, { error: message }));
}

function nonnegativeSchema(fallback: () => number, message: string) {
  return z.preprocess(emptyToUndefined, z.coerce.number({ error: message }).min(0, { error: message }).default(fallback));
}

export const VoiceEnvSchema = z.object({
  HOST: z.preprocess(value => value || '127.0.0.1', z.literal('127.0.0.1', { error: 'HOST must be 127.0.0.1' })),
  PORT: portSchema(true),
  VOICE_MODE: z.preprocess(value => value || 'responses', z.enum(['responses', 'client'], { error: 'VOICE_MODE must be responses or client' })),
  TAILSCALE_HOST: z.string().optional().transform(value => value || ''),
  ALLOWED_TAILSCALE_LOGIN: z.string().optional().transform(value => (value || '').toLowerCase()),
  ALLOW_TAILSCALE: z.string().optional(),
  VOICE_TAILNET_TLS: z.enum(['0', '1'], { error: 'VOICE_TAILNET_TLS must be 0 or 1' }).default('0'),
  VOICE_TYPED_TAILNET: z.enum(['0', '1'], { error: 'VOICE_TYPED_TAILNET must be 0 or 1' }).default('0'),
  VOICE_TYPED_BOX: z.preprocess(value => ((value ?? 'off') as string).toLowerCase(),
    z.enum(['0', '1', 'off', 'on'], { error: 'VOICE_TYPED_BOX must be on, off, 1, or 0' })),
  VOICE_MAX_SESSION_MS: timerSchema(10_800_000, 'VOICE_MAX_SESSION_MS must be a positive timer duration', true),
  VOICE_ORCH_TRANSPORT: z.preprocess(value => value || 'hc', z.enum(ORCH_TRANSPORTS, { error: 'Invalid orchestrator transport' })),
  VOICE_ESCALATION_UPDATE_TTL_MS: timerSchema(14_400_000).refine(value => value <= 86_400_000, { error: 'Escalation update TTL exceeds retention' }),
  VOICE_TAILNET_TLS_BIND: z.string().default(''),
  VOICE_TAILNET_TLS_PORT: boundedIntegerSchema(4792, 0, 65535),
  VOICE_TAILNET_WHOIS_TIMEOUT_MS: boundedIntegerSchema(2000, 200, 10000),
  VOICE_TAILNET_WHOIS_CACHE_TTL_MS: boundedIntegerSchema(30000, 1000, 60000),
  VOICE_USD_PER_MINUTE: nonnegativeSchema(() => 0.05, 'VOICE_USD_PER_MINUTE must be a non-negative finite number'),
  VOICE_BLOCKED_POLL_MS: timerSchema(3000, 'Invalid blocked-alert timer', true),
  VOICE_TRANSCRIPT_FUTURE_MARGIN_MS: nonnegativeSchema(() => DEFAULT_FUTURE_MARGIN_MS, 'VOICE_TRANSCRIPT_FUTURE_MARGIN_MS must be a non-negative finite number'),
  VOICE_TODOIT_TIMEOUT_MS: timerSchema(5000, 'VOICE_TODOIT_TIMEOUT_MS must be a positive timer duration'),
  VOICE_SOCKET_TIMEOUT_MS: timerSchema(5000),
  VOICE_INBOX_DELIVERED_TTL_MS: timerSchema(1_800_000),
}).superRefine((env, ctx) => {
  if ((env.ALLOW_TAILSCALE === '1' || env.VOICE_TAILNET_TLS === '1') && (!env.TAILSCALE_HOST || !env.ALLOWED_TAILSCALE_LOGIN)) {
    ctx.addIssue({ code: 'custom', message: 'TAILSCALE_HOST and ALLOWED_TAILSCALE_LOGIN are required for Tailscale access' });
  }
  if (env.TAILSCALE_HOST && !/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/i.test(env.TAILSCALE_HOST)) {
    ctx.addIssue({ code: 'custom', message: 'TAILSCALE_HOST must be a hostname' });
  }
  if (env.VOICE_TAILNET_TLS === '1' && !isTailscaleIpv4(env.VOICE_TAILNET_TLS_BIND)) {
    ctx.addIssue({ code: 'custom', message: 'VOICE_TAILNET_TLS_BIND must be a literal Tailscale IPv4 address' });
  }
});

export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  env = voiceEnv(env);
  const parsed = VoiceEnvSchema.safeParse(env);
  if (!parsed.success) throw new Error(parsed.error.issues[0].message);
  const values = parsed.data;
  const stateDir = voiceStateDir(env);
  const tailnetTls = {
    enabled: values.VOICE_TAILNET_TLS === '1', bindHost: values.VOICE_TAILNET_TLS_BIND,
    port: values.VOICE_TAILNET_TLS_PORT,
    certPath: env.VOICE_TAILNET_TLS_CERT || path.join(stateDir, 'tls/leaf.pem'),
    keyPath: env.VOICE_TAILNET_TLS_KEY || path.join(stateDir, 'tls/leaf.key'),
    tailscaleBin: env.VOICE_TAILSCALE_BIN || 'tailscale',
    whoisTimeoutMs: values.VOICE_TAILNET_WHOIS_TIMEOUT_MS,
    whoisCacheTtlMs: values.VOICE_TAILNET_WHOIS_CACHE_TTL_MS,
  };
  const logPath = path.resolve(env.VOICE_LOG_FILE || path.join(stateDir, 'server.jsonl'));
  if (path.dirname(logPath) !== path.resolve(stateDir)) throw new Error('VOICE_LOG_FILE must be in VOICE_STATE_DIR');
  return {
    host: '127.0.0.1', port: values.PORT, mode: values.VOICE_MODE, tailnetTls,
    todoitBin: env.VOICE_TODOIT_BIN || 'todoit',
    todoitTimeoutMs: values.VOICE_TODOIT_TIMEOUT_MS,
    voice: env.VOICE_NAME || 'meridian',
    responsesModel: env.VOICE_RESPONSES_MODEL || 'gpt-6-luna',
    keyPath: env.OPENAI_KEY_FILE || path.join(os.homedir(), '.config/console-voice/openai-key'),
    allowTailscale: env.ALLOW_TAILSCALE === '1',
    typedTailnet: values.VOICE_TYPED_TAILNET === '1',
    typedBox: values.VOICE_TYPED_BOX === '1' || values.VOICE_TYPED_BOX === 'on',
    allowedTailscaleLogin: values.ALLOWED_TAILSCALE_LOGIN,
    orchTransport: values.VOICE_ORCH_TRANSPORT, escalationUpdateTtlMs: values.VOICE_ESCALATION_UPDATE_TTL_MS,
    socketTimeoutMs: values.VOICE_SOCKET_TIMEOUT_MS,
    orchestratorTerminal: env.VOICE_ORCH_TERMINAL || 'orch',
    blockedTerminal: env.VOICE_BLOCKED_TERMINAL || 'orch', hcBin: env.VOICE_HC_BIN || 'hc',
    tailscaleHost: values.TAILSCALE_HOST.toLowerCase(),
    settingsPath: voiceSettingsPath(env),
    removedSettingsEnv: Object.fromEntries(Object.entries({
      VOICE_REPLY_TIMEOUT_MS: 'answerTimeoutMs', VOICE_INBOX_PENDING_TTL_MS: 'pendingTtlMs',
    }).filter(([key]) => Object.hasOwn(env, key))),
    stateDir, maxSessionMs: values.VOICE_MAX_SESSION_MS, logPath, liveUsdPerMinute: values.VOICE_USD_PER_MINUTE,
    blockedPollMs: values.VOICE_BLOCKED_POLL_MS, transcriptFutureMarginMs: values.VOICE_TRANSCRIPT_FUTURE_MARGIN_MS,
    inboxDeliveredTtlMs: values.VOICE_INBOX_DELIVERED_TTL_MS,
  };
}

export type VoiceConfig = ReturnType<typeof loadConfig>;

interface PrivateFileOptions {
  label?: string;
  exactMode?: number;
  requireOwner?: boolean;
  validate?: (content: string) => boolean;
}

export function loadPrivateFile(filePath: string, { label = 'private file', exactMode, requireOwner = false,
  validate = () => true }: PrivateFileOptions = {}) {
  let fd;
  let mode;
  try {
    const stat = lstatSync(filePath);
    mode = stat.mode & 0o777;
    if (!stat.isFile() || (stat.mode & 0o077) !== 0) throw new Error();
    if (exactMode !== undefined && mode !== exactMode) throw new Error();
    if (requireOwner && stat.uid !== process.getuid!()) throw new Error();
    fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const opened = fstatSync(fd);
    mode = opened.mode & 0o777;
    if (!opened.isFile() || (opened.mode & 0o077) !== 0
        || opened.dev !== stat.dev || opened.ino !== stat.ino) throw new Error();
    if (exactMode !== undefined && mode !== exactMode) throw new Error();
    if (requireOwner && opened.uid !== process.getuid!()) throw new Error();
    const content = readFileSync(fd, 'utf8');
    if (!validate(content)) throw new Error();
    return content;
  } catch {
    throw new Error(`Cannot load ${label}: ${filePath}${mode === undefined ? '' : ` (mode ${mode.toString(8).padStart(4, '0')})`}`);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function loadApiKey(keyPath: string) {
  return loadPrivateFile(keyPath, { label: 'API key',
    validate: content => /^[\x21-\x7e]+$/.test(content.trim()) }).trim();
}

export function loadHookToken(tokenPath: string) {
  return loadPrivateFile(tokenPath, { label: 'hook token', exactMode: 0o600, requireOwner: true,
    validate: content => /^[\x21-\x7e]+$/.test(content.trim()) }).trim();
}

export function voiceSettingsPath(env: NodeJS.ProcessEnv = process.env) {
  env = voiceEnv(env);
  return env.VOICE_SETTINGS_PATH || path.join(os.homedir(), '.config/console-voice/settings.json');
}

export function voiceStateDir(env: NodeJS.ProcessEnv = process.env) {
  env = voiceEnv(env);
  return env.VOICE_STATE_DIR || path.join(os.homedir(), '.config/console-voice');
}

export function ensureHookToken(stateDir: string) {
  ensureStateDirectory(stateDir);
  const file = path.join(stateDir, 'hook-token');
  try { lstatSync(file); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new PrivateStateError('hook_token_unreadable');
    try { writePrivateText(file, `${randomBytes(32).toString('hex')}\n`, { exclusive: true }); }
    catch (error) {
      if (error instanceof PrivateStateError) throw error;
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw new PrivateStateError('hook_token_create_failed');
    }
  }
  try { return loadHookToken(file); }
  catch { throw new PrivateStateError('hook_token_invalid'); }
}
