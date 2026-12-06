import type { AddressInfo } from 'node:net';
import type { IncomingMessage } from 'node:http';
import type { HcDiagnostics, TransportProgress, TransportRequest, TransportResult } from '../src/orchestrator-transport.ts';
interface SpikePayload { id: string; message: string; hookEvent: string; matchedBy: string; failed: boolean; error: null }
interface SpikeTransport { send: (request: TransportRequest & { signal: AbortSignal; onProgress: (event: TransportProgress) => void }) => Promise<TransportResult>; close?: () => unknown }
interface SpikeOptions { stateDir?: string; port?: number; transportMode?: string; transport?: SpikeTransport; timeoutMs?: number; onListening?: (address: AddressInfo) => void }
import path from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { ensureHookToken, voiceStateDir } from '../src/config.ts';
import { PrivateStateError } from '../src/private-state.ts';
import { VoiceInbox } from '../src/inbox.mjs';
import { OrchestratorTransport, sanitizeHcStderr } from '../src/orchestrator-transport.ts';

export class SpikeError extends Error {
  declare code: string;
  declare hc?: HcDiagnostics;
  declare terminalState?: string;
  constructor(code: string, hc?: HcDiagnostics, terminalState?: string) { super(code); this.code = code; this.hc = hc; this.terminalState = terminalState; }
}

const transportFailures = new Map([
  'invalid_request', 'orchestrator_unavailable', 'orchestrator_not_deliverable',
  'hc_delivery_unconfirmed', 'cancelled_or_timed_out', 'busy_timeout', 'presend_timeout', 'send_timeout',
].map(reason => [reason, `transport_${reason}`]));

export function formatSpikeFailure(error: unknown) {
  const known = new Set(['invalid_options', 'listener_unavailable',
    'listener_address_in_use', 'listener_permission_denied', 'pending_request_exists', 'pending_request_write_failed',
    'transport_failed', 'hook_timeout', 'hook_token_unreadable', 'hook_token_create_failed', 'hook_token_invalid',
    'state_directory_not_directory', 'state_directory_unavailable', 'state_directory_wrong_owner',
    'state_directory_insecure_mode', ...transportFailures.values()]);
  const code = (error instanceof SpikeError || error instanceof PrivateStateError) && known.has(error.code)
    ? error.code : 'unexpected_failure';
  const hints: Record<string, string> = {
    state_directory_insecure_mode: 'State directory must have mode 0700. For the default location run: chmod 700 ~/.config/console-voice. If VOICE_STATE_DIR is set, apply chmod 700 to that directory instead.',
    state_directory_wrong_owner: 'Choose a state directory owned by the current user with VOICE_STATE_DIR.',
    state_directory_not_directory: 'VOICE_STATE_DIR must name a real directory, not a file or symlink.',
    hook_token_invalid: 'hook-token must be an owner-only regular file with mode 0600 and valid token contents.',
  };
  const hc = error instanceof SpikeError && ['get', 'send'].includes(error.hc?.command as string) ? error.hc : null;
  const diagnostic = hc ? `hc ${hc.command} exit_code=${Number.isInteger(hc.exitCode) ? hc.exitCode : 'unavailable'}`
    + (typeof hc.errorCode === 'string' && /^(?:E[A-Z0-9_]+|ABORT_ERR)$/.test(hc.errorCode) ? ` error_code=${hc.errorCode}` : '')
    + (['idle', 'working', 'done', 'blocked', 'error', 'status_mismatch'].includes((error as SpikeError).terminalState as string) ? ` last_state=${(error as SpikeError).terminalState}` : '')
    + ` stderr=${JSON.stringify(sanitizeHcStderr(hc.stderr))}\n` : '';
  return `Voice round-trip spike failed: ${code}\n${diagnostic}${hints[code] ? `${hints[code]}\n` : ''}`;
}

function authorized(req: IncomingMessage, token: string) {
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress as string)) return false;
  if (Object.keys(req.headers).some(name => name.startsWith('tailscale-user-') || name.startsWith('x-forwarded-'))) return false;
  const expected = Buffer.from(`Bearer ${token}`);
  const supplied = Buffer.from(req.headers.authorization || '');
  return expected.length === supplied.length && timingSafeEqual(expected, supplied);
}

export async function runSpike({ stateDir = voiceStateDir(), port = Number(process.env.PORT || 4791),
  transportMode = 'hc', transport, timeoutMs = 60_000, onListening = () => {} }: SpikeOptions = {}) {
  if (transportMode !== 'hc' || !Number.isInteger(port) || port < 0 || port > 65535
      || !Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new SpikeError('invalid_options');
  const token = ensureHookToken(stateDir);
  const selected = transport || new OrchestratorTransport({ requestTimeoutMs: timeoutMs, redactValues: [token, stateDir] });
  const controller = new AbortController();
  const pending = { id: 'spike-1', sentAtMs: Date.now() };
  let inbox!: VoiceInbox, timer: ReturnType<typeof setTimeout> | undefined, matched!: (payload: SpikePayload) => void;
  const hook = new Promise<SpikePayload>(resolve => { matched = resolve; });
  const server = http.createServer(async (req, res) => {
    const reply = (status: number, body: unknown) => { res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(body)); };
    if (!authorized(req, token)) { req.resume(); reply(403, { error: 'forbidden' }); return; }
    if (!['/internal/hook/stop', '/internal/hook/ack', '/internal/hook/claim'].includes(req.url as string)) { req.resume(); reply(404, { error: 'not found' }); return; }
    if (req.method !== 'POST') { req.resume(); res.setHeader('Allow', 'POST'); reply(405, { error: 'method not allowed' }); return; }
    try {
      let body = '', bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 64 * 1024) { reply(413, { error: 'body too large' }); return; }
        body += chunk;
      }
      const value = JSON.parse(body);
      if (Object.hasOwn(value, 'agent_id')) { reply(403, { error: 'top-level hook required' }); return; }
      if (req.url === '/internal/hook/claim') { reply(200, { entry: null }); return; }
      if (req.url === '/internal/hook/ack') {
        if (value.hookEvent !== 'UserPromptSubmit') { reply(400, { error: 'invalid hook event' }); return; }
        const result = inbox.ack(value.id, value);
        reply(result.valid ? 200 : 409, result); return;
      }
      if (value?.id !== pending.id || value?.message !== 'pong' || value.hookEvent !== 'Stop' || value.failed === true) {
        reply(200, { ok: true, accepted: false }); return;
      }
      const payload = { id: value.id, message: value.message, hookEvent: 'Stop', matchedBy: 'tag', failed: false, error: null };
      const result = inbox.answer(pending.id, { replyText: value.message, spokenText: value.message, replySpoken: false });
      if (!result.accepted) { reply(409, result); return; }
      reply(200, { ok: true, accepted: true }); matched(payload);
    } catch { if (!res.writableEnded && !res.destroyed) reply(400, { error: 'invalid body' }); }
  });
  server.requestTimeout = 10_000;
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', error => reject(new SpikeError((error as NodeJS.ErrnoException).code === 'EADDRINUSE' ? 'listener_address_in_use'
        : ['EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code as string) ? 'listener_permission_denied' : 'listener_unavailable')));
      server.listen(port, '127.0.0.1', resolve);
    });
    onListening(server.address() as AddressInfo);
    inbox = new VoiceInbox({ stateDir });
    if ([...inbox.entries.values()].some(entry => ['pending', 'delivered', 'acked'].includes(inbox.state(entry)))) {
      throw new SpikeError('pending_request_exists');
    }
    if (inbox.entries.has(pending.id)) pending.id = `spike-${Date.now()}`;
    const instruction = `Reply with exactly "[voice-reply:${pending.id}] pong" and nothing else.`;
    inbox.create({ id: pending.id, sessionId: 'diagnostic', transcript: instruction });
    const started = performance.now();
    const deadlineMs = Date.now() + timeoutMs;
    let delivered = false, progress: TransportProgress = { phase: 'checking' };
    const timeout = new Promise<never>((resolve, reject) => {
      timer = setTimeout(() => {
        reject(new SpikeError(delivered ? 'hook_timeout' : progress.phase === 'busy' ? 'transport_busy_timeout' : 'transport_send_timeout', progress.hc, progress.terminalState));
        controller.abort(new DOMException('Spike deadline expired', 'TimeoutError'));
      }, timeoutMs);
    });
    const delivery = (async () => {
      let result: TransportResult | undefined = await selected.send({ requestId: pending.id, signal: controller.signal, deadlineMs,
        onProgress: event => {
          if (event.phase === 'sending') inbox.deliver(pending.id, 'hc-send');
          progress = event;
        },
        text: `[voice:${pending.id}] ${instruction}` });
      if (result.status === 'busy') result = await result.completion;
      if (result?.status !== 'sent') throw new SpikeError(transportFailures.get(result?.reason as string) || 'transport_failed', result?.hc, result?.terminalState);
      delivered = true; inbox.deliver(pending.id, 'hc-send');
      return result;
    })();
    const [result, payload] = await Promise.race([Promise.all([delivery, hook]), timeout]);
    return { latencyMs: Math.round(performance.now() - started), transport: result.transport, payload };
  } finally {
    clearTimeout(timer); controller.abort(); selected.close?.();
    await new Promise<Error | undefined>(resolve => { server.close(resolve); server.closeAllConnections(); });
    inbox?.withdraw(pending.id, 'diagnostic_finished');
  }
}

async function main(args: string[]) {
  if (args.length === 1 && args[0] === '--help') {
    process.stdout.write('Usage: node scripts/spike-orch-roundtrip.ts --transport hc\n');
    return;
  }
  const options: SpikeOptions = {};
  for (let i = 0; i < args.length; i += 2) {
    if (args[i] === '--transport' && args[i + 1]) options.transportMode = args[i + 1];
    else throw new SpikeError('invalid_options');
  }
  if (!options.transportMode) throw new SpikeError('invalid_options');
  process.stdout.write(`${JSON.stringify(await runSpike(options))}\n`);
}

if (process.argv[1] && [import.meta.url, new URL('./spike-orch-roundtrip.mjs', import.meta.url).href].includes(pathToFileURL(path.resolve(process.argv[1])).href)) {
  try { await main(process.argv.slice(2)); } catch (error) {
    process.stderr.write(formatSpikeFailure(error));
    process.exitCode = 1;
  }
}
