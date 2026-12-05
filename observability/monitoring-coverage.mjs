// Monitoring coverage: enumerate instrumentable points from source, compare them with
// observability/instrumentation.json, and prove every `covered` entry emits through an
// in-memory OTLP/HTTP receiver. Offline: loopback only, no collector or live service.
import net from 'node:net';
import { createJsonlLogger } from '../voice/src/log.mjs';
import { ORCH_SIGNALS } from '../orch-telemetry/src/telemetry.mjs';
import { COLLECTOR_ALLOWED_KEYS } from './safe-attributes.ts';
import { orchLifecycleScenario, orchFaultScenario, watcherStaleScenario } from './orch-scenarios.mjs';
import { chmodSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { InboxDelivery } from '../voice/src/inbox-delivery.mjs';
import { SessionSocketTransport } from '../voice/src/session-socket-transport.mjs';
import { registerSecretarySocket } from '../voice/hooks/register-secretary-socket.mjs';
import { recordHandback } from '../voice/hooks/record-escalation-handback.mjs';
import { acquireEscalationLock, reserveEscalation, finishEscalation } from '../voice/src/secretary-escalations.mjs';
import { gateSecretarySendMessage, recordSecretarySendMessage, clearSecretarySendMessage } from '../voice/hooks/gate-secretary-send-message.mjs';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import os from 'node:os';
import http from 'node:http';
import https from 'node:https';
import { initCa } from '../voice/scripts/tailnet-tls.mjs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createTelemetry } from '../voice/src/telemetry.ts';
import { VoiceBridge } from '../voice/src/bridge.mjs';
import { BlockedAlerts } from '../voice/src/blocked-alerts.ts';
import { createAppServer } from '../voice/src/server.mjs';
import { loadConfig } from '../voice/src/config.mjs';
import { DEFAULT_SETTINGS } from '../voice/src/settings-schema.ts';
import { VoiceInbox, readInbox } from '../voice/src/inbox.mjs';
import { OrchestratorTransport } from '../voice/src/orchestrator-transport.mjs';
import { CanvasStore, createCanvasHandler } from '../voice/src/canvas.mjs';
import { stopVoiceReply } from '../voice/hooks/stop-voice-reply.mjs';
import { injectVoiceInbox } from '../voice/hooks/inject-voice-inbox.mjs';
import { voiceAsk } from '../voice/hooks/voice-ask.mjs';

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const manifestPath = 'observability/instrumentation.json';
export const alertsPath = 'observability/definitions/alerts.json';

const SQL_KEYWORDS = new Set([
  'SELECT', 'FROM', 'WHERE', 'AND', 'OR', 'NOT', 'IN', 'IS', 'NULL', 'AS', 'BY', 'GROUP', 'ORDER',
  'HAVING', 'LIMIT', 'DESC', 'ASC', 'DISTINCT', 'OVER', 'PARTITION', 'CASE', 'WHEN', 'THEN', 'ELSE',
  'END', 'CAST', 'BIGINT', 'INTEGER', 'DOUBLE', 'TEXT', 'VARCHAR', 'EPOCH', 'TRUE', 'FALSE', 'UNION', 'ALL',
]);
const SYSTEM_SQL_COLUMNS = new Set([
  'console', '_timestamp', 'body', 'trace_id', 'span_id', 'severity_text', 'severity_number',
]);
export const ALLOWED_SQL_COLUMNS = new Set([
  ...COLLECTOR_ALLOWED_KEYS.map(key => key.replace(/\./g, '_')),
  ...SYSTEM_SQL_COLUMNS,
]);

/** @param {string} sql */
export function extractSqlEventNames(sql) {
  const names = new Set();
  for (const match of sql.matchAll(/\bevent_name\s*(?:=|<>|!=)\s*'([^']+)'/gi)) names.add(match[1]);
  for (const match of sql.matchAll(/\bevent_name\s+(?:NOT\s+)?IN\s*\(([^)]+)\)/gi)) {
    for (const item of match[1].matchAll(/'([^']+)'/g)) names.add(item[1]);
  }
  return [...names].sort();
}

/** @param {string} sql */
export function extractSqlColumns(sql) {
  const withoutStrings = sql.replace(/'(?:''|[^'])*'/g, "''");
  const aliases = new Set();
  for (const match of withoutStrings.matchAll(/\bAS\s+([A-Za-z_][A-Za-z0-9_]*)\b/gi)) {
    aliases.add(match[1].toLowerCase());
  }
  const cols = new Set();
  for (const match of withoutStrings.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\b(?!\s*\()/g)) {
    const token = match[1];
    const upper = token.toUpperCase();
    if (SQL_KEYWORDS.has(upper) || aliases.has(token.toLowerCase())) continue;
    cols.add(token);
  }
  return [...cols].sort();
}

/** @param {Manifest} manifest @param {Record<string, string>} [sources] */
export function collectLiveProducerEvents(manifest, sources = {}) {
  const src = file => sources[file] ?? read(file);
  const events = new Set();
  for (const entry of manifest.entries) {
    if (entry.status === 'covered' && entry.signal?.type === 'log' && typeof entry.signal.name === 'string') {
      events.add(entry.signal.name);
    }
  }
  const producerFiles = [
    resolveVoiceFile('voice/src/server', sources),
    resolveVoiceFile('voice/src/bridge', sources),
    resolveVoiceFile('voice/src/blocked-alerts', sources),
    resolveVoiceFile('voice/src/telemetry', sources),
    'observability/telemetry-core.ts',
    'orch-telemetry/src/lifecycle.mjs',
  ];
  for (const file of producerFiles) {
    const text = src(file);
    for (const match of text.matchAll(/(?:\btelemetry\??\.log(?:\?\.)?|\bthis\.log)\(\s*['"]([a-zA-Z][a-zA-Z0-9_.-]{0,63})['"]/g)) {
      events.add(match[1]);
    }
  }
  return events;
}

/**
 * @param {Array<Record<string, any>>} alerts
 * @param {Manifest} manifest
 * @param {{ sources?: Record<string, string> }} [options]
 * @returns {string[]}
 */
export function checkAlertProducers(alerts, manifest, { sources = {} } = {}) {
  const errors = [];
  if (!Array.isArray(alerts) || alerts.length === 0) return ['alerts.json must be a non-empty array'];
  const liveEvents = collectLiveProducerEvents(manifest, sources);
  const seenNames = new Set();
  for (const alert of alerts) {
    const label = typeof alert?.name === 'string' && alert.name ? alert.name : '<unnamed>';
    if (seenNames.has(label)) errors.push(`alert ${label}: duplicate alert name`);
    seenNames.add(label);
    if (alert?.enabled !== false) errors.push(`alert ${label}: must ship with enabled: false`);
    if (!Array.isArray(alert?.destinations) || alert.destinations.length === 0
        || alert.destinations.some(d => d !== 'REPLACE_WITH_LOCAL_DESTINATION')) {
      errors.push(`alert ${label}: destinations must only contain REPLACE_WITH_LOCAL_DESTINATION`);
    }
    if (!Number.isFinite(alert?.trigger_condition?.threshold) || alert.trigger_condition.threshold < 1) {
      errors.push(`alert ${label}: trigger_condition.threshold must be >= 1`);
    }
    const sql = alert?.query_condition?.sql;
    if (typeof sql !== 'string' || !sql.trim()) {
      errors.push(`alert ${label}: missing SQL query`);
      continue;
    }
    if (/\bSELECT\s+\*/i.test(sql)) errors.push(`alert ${label}: SELECT * is forbidden in OpenObserve alerts`);
    if (/\bUNION\b/i.test(sql)) errors.push(`alert ${label}: UNION/UNION ALL is forbidden; use one single query per alert`);
    const eventNames = extractSqlEventNames(sql);
    if (eventNames.length === 0) errors.push(`alert ${label}: SQL must filter on at least one explicit event_name`);
    for (const eventName of eventNames) {
      if (!liveEvents.has(eventName)) {
        errors.push(`alert ${label}: references unwired event_name "${eventName}"`);
      }
    }
    for (const column of extractSqlColumns(sql)) {
      if (!ALLOWED_SQL_COLUMNS.has(column)) {
        errors.push(`alert ${label}: references un-allowlisted SQL column "${column}"`);
      }
    }
  }
  return errors;
}
/**
 * @typedef {{ id: string, component: string, kind: string, source: string }} Point
 * @typedef {{ type: 'span' | 'counter' | 'log', name: string, attributes?: Record<string, string | number | boolean> }} Signal
 * @typedef {Point & { status: 'covered' | 'pending' | 'exempt', scenario?: string, signal?: Signal, reason?: string, target?: Signal }} Entry
 * @typedef {{ version: number, description?: string, allowed_downgrades?: { id: string, reason: string }[], entries: Entry[] }} Manifest
 * @typedef {{ states: string[], phases: string[], quarantine: string[] }} ExecutorPoints
 * @typedef {{ type: string, name: string | undefined, record: any }} Received
 */

/** @param {string} file */
const read = file => readFileSync(path.join(repoRoot, file), 'utf8');

/** @param {string} stem @param {Record<string, string>} [sources] @returns {string} */
export function resolveVoiceFile(stem, sources = {}) {
  const tsFile = `${stem}.ts`;
  if (Object.hasOwn(sources, tsFile) || existsSync(path.join(repoRoot, tsFile))) return tsFile;
  return `${stem}.mjs`;
}

/** @param {string} src @returns {string} */
function stripTypeDeclarations(src) {
  const out = [];
  let skipDepth = 0;
  for (const line of src.split('\n')) {
    if (skipDepth > 0 || /^\s*(?:export\s+)?(?:interface|type)\s+\w+/.test(line)) {
      const opens = (line.match(/\{/g) ?? []).length;
      const closes = (line.match(/\}/g) ?? []).length;
      skipDepth = Math.max(0, skipDepth + opens - closes);
      continue;
    }
    out.push(line);
  }
  return out.join('\n');
}

// --- Enumeration -----------------------------------------------------------------

// HTTP routes are declared by the server's method map, hook allowlist, method
// guards and session regex. Canvas delegates have their own operation map.
/** @param {string} src @returns {{ method: string, route: string }[]} */
export function enumerateCanvasRoutes(src) {
  const result = new Map();
  const operations = /const routes = \{([\s\S]*?)\n\s*\};/.exec(src);
  const writes = new Set([...(operations?.[1] ?? '').matchAll(/'([^']+)':/g)].map(m => m[1]));
  if (!writes.size || !src.includes("req.method !== 'GET'") || !src.includes("req.method !== 'POST'")) {
    throw new Error('Canvas routing declarations changed; update the monitoring enumerator');
  }
  if (!src.includes("pathname === '/api/canvas/state'")) {
    throw new Error('Canvas state routing changed; update the monitoring enumerator');
  }
  writes.add('/api/canvas/state');
  writes.add('/api/canvas/open');
  for (const match of src.matchAll(/'(\/(?:internal|api)\/canvas(?:\/[a-z-]+)*)'/g)) {
    const route = match[1];
    const method = writes.has(route) ? 'POST' : 'GET';
    result.set(`${method} ${route}`, { method, route });
  }
  if (!src.includes(String.raw`pathname.match(/^\/api\/canvas\/([^/]+)\/action$/)`)) {
    throw new Error('Canvas action routing changed; update the monitoring enumerator');
  }
  result.set('POST /api/canvas/:id/action', { method: 'POST', route: '/api/canvas/:id/action' });
  return [...result.values()];
}

/** @param {string} segment @returns {string[]} */
function guardedMethods(segment) {
  const list = /\[([^\]]+)\]\.includes\(req\.method\)/.exec(segment);
  if (list) return [...list[1].matchAll(/'([A-Z]+)'/g)].map(m => m[1]);
  const single = /req\.method !== '([A-Z]+)'/.exec(segment);
  return single ? [single[1]] : [];
}

/** @param {string} src @param {string} canvasSrc @returns {{ method: string, route: string }[]} */
export function enumerateVoiceRoutes(src, canvasSrc) {
  const routes = new Map();
  const add = (method, route) => routes.set(`${method} ${route}`, { method, route });
  for (const r of enumerateCanvasRoutes(canvasSrc)) add(r.method, r.route);
  const mapBody = /const methods = \{([^}]*)\}/.exec(src)?.[1] ?? '';
  for (const m of mapBody.matchAll(/'([^']+)':\s*'([A-Z]+)'/g)) add(m[2], m[1]);
  for (const m of src.matchAll(/\[([^\]]+)\]\.includes\(pathname\)/g)) {
    const methods = guardedMethods(src.slice(m.index + m[0].length, m.index + m[0].length + 600));
    for (const literal of m[1].matchAll(/'(\/[^']+)'/g)) {
      if (!methods.length) throw new Error(`No method guard for ${literal[1]}`);
      for (const method of methods) add(method, literal[1]);
    }
  }
  for (const m of src.matchAll(/pathname === '([^']+)'/g)) {
    if ([...routes.values()].some(r => r.route === m[1])) continue;
    const methods = guardedMethods(src.slice(m.index, m.index + 600));
    if (!methods.length) throw new Error(`No method guard for ${m[1]}`);
    for (const method of methods) add(method, m[1]);
  }
  for (const m of src.matchAll(/pathname\.match\(\/\^(.+?)\$\/\)/g)) {
    if (m[1] === String.raw`\/internal\/question\/(q-[a-f0-9-]{36})\/wait`) {
      add('POST', '/internal/question/:qid/wait'); continue;
    }
    const pattern = m[1].replace(/\\\//g, '/').replace(/\(\[\^\/\]\+\)/g, ':id');
    const group = /\(([a-z|]+)\)/.exec(pattern);
    const ternary = /=== '([a-z]+)' \? '([A-Z]+)' : '([A-Z]+)'/.exec(src.slice(m.index, m.index + 400));
    if (!group || !ternary) throw new Error('Session routing declarations changed; update the monitoring enumerator');
    for (const option of group[1].split('|')) add(option === ternary[1] ? ternary[2] : ternary[3], pattern.replace(group[0], option));
  }
  return [...routes.values()];
}

/** @param {string} src @returns {string[]} */
export function enumerateInboxStates(src) {
  const code = stripTypeDeclarations(src);
  const states = new Set([...code.matchAll(/state:\s*'([a-z_]+)'/g)].map(m => m[1]));
  for (const m of code.matchAll(/\.transition\([^,]+,\s*'([a-z_]+)'/g)) states.add(m[1]);
  return [...states].sort();
}

/** @param {string} src @returns {string[]} */
export function enumerateCanvasEvents(src) {
  return [...new Set([...src.matchAll(/(?:this|store)\.emit\('([a-z-]+)'/g)].map(m => m[1]))].sort();
}

/** @param {string} src @returns {string[]} */
export function enumerateTransportPhases(src) {
  return [...new Set([...src.matchAll(/this\.progress\([^,]+,\s*'([a-z_]+)'/g)].map(m => m[1]))].sort();
}

// Structured lifecycle events: every string literal in the first argument of
// record(...)/this.record(...) plus `event: '...'` properties.
/** @param {string} src @returns {string[]} */
export function enumerateEvents(src) {
  const code = stripTypeDeclarations(src);
  const names = new Set();
  for (const m of code.matchAll(/(?<![\w.])(?:this\.)?record(?:ReplyEvent)?\(([^,)]+)[,)]/g)) {
    for (const s of m[1].matchAll(/'([a-z][a-z0-9_.]*)'/g)) names.add(s[1]);
  }
  for (const m of code.matchAll(/event: '([a-z][a-z0-9_.]*)'/g)) names.add(m[1]);
  return [...names].sort();
}

/** @param {string} src @returns {{ method: string, route: string }[]} */
export function enumerateCloudWorkerRoutes(src) {
  const routes = [];
  let method = null;
  for (const line of src.split('\n')) {
    const def = /def do_([A-Z]+)\(/.exec(line);
    if (def) method = def[1];
    for (const m of line.matchAll(/self\.path [!=]= '([^']+)'/g)) if (method) routes.push({ method, route: m[1] });
  }
  return routes;
}

/** @param {string} src @returns {string[]} */
export function enumerateExports(src) {
  return [...new Set([...src.matchAll(/^export (?:async )?function (\w+)/gm)].map(m => m[1]))];
}

/** @param {NodeJS.ProcessEnv} [env] @returns {string} */
export function resolvePython(env = process.env) {
  const candidates = [env.PYTHON, 'python3.12'];
  try {
    candidates.push(execFileSync('uv', ['python', 'find', '--offline', '3.12'],
      { encoding: 'utf8', env: { ...env, UV_NO_CACHE: '1' }, stdio: ['ignore', 'pipe', 'ignore'] }).trim());
  } catch {}
  candidates.push('python3');
  for (const bin of candidates.filter(Boolean)) {
    try {
      execFileSync(bin, ['-c', 'import sys; assert sys.version_info >= (3, 11)'], { stdio: 'ignore' });
      return bin;
    } catch {}
  }
  throw new Error('Python 3.11+ required for executor enumeration; set PYTHON=/absolute/path/to/python');
}

// Executor phases come from the real classes, not text: run state values, the
// abstract transport API, and the quarantine's public methods.
/** @param {string} [python] @returns {ExecutorPoints} */
export function enumerateExecutor(python = resolvePython()) {
  const script = `import sys, json, inspect
sys.path.insert(0, sys.argv[1])
from executors.contract import RunState, ExecutorTransport
from executors.quarantine import QuarantineApply
print(json.dumps({'states': [s.value for s in RunState], 'phases': sorted(ExecutorTransport.__abstractmethods__),
  'quarantine': sorted(n for n, _ in inspect.getmembers(QuarantineApply, inspect.isfunction) if not n.startswith('_'))}))`;
  return JSON.parse(execFileSync(python, ['-I', '-c', script, repoRoot], { encoding: 'utf8', cwd: repoRoot }));
}

/** @returns {string[]} */
export function telemetryPrimitives() {
  return Object.keys(createTelemetry({ env: {} })).filter(name => !['close', 'flush', 'enabled'].includes(name)).sort();
}

/** @param {Record<string, string>} [sources] */
export function enumerateOrchTelemetry(sources = {}) {
  const orchTelemetryFile = resolveVoiceFile('orch-telemetry/src/telemetry', sources);
  const points = new Map(ORCH_SIGNALS.map(signal => [`${signal.type}:${signal.name}`, {
    id: `orch.${signal.type}.${signal.name}`, component: signal.name.startsWith('task.') ? 'orch.task' : 'orch.telemetry',
    kind: signal.type, source: orchTelemetryFile,
  }]));
  for (const stem of ['orch-telemetry/src/lifecycle', 'orch-telemetry/src/hc-watcher', 'orch-telemetry/src/alert-router', 'orch-telemetry/src/canvas-spool']) {
    const file = resolveVoiceFile(stem, sources);
    const source = sources[file] ?? read(file);
    for (const match of source.matchAll(/(?:\.log|\.safeLog|diagnostic)\(\s*'([a-zA-Z][a-zA-Z0-9_.-]+)'/g)) {
      const name = match[1], key = `log:${name}`;
      if (!points.has(key)) points.set(key, { id: `orch.log.${name}`, component: 'orch.telemetry', kind: 'log', source: file });
    }
    for (const match of source.matchAll(/\.effect\(\s*'counter',\s*'([a-zA-Z][a-zA-Z0-9_.-]+)'/g)) {
      const name = match[1], key = `counter:${name}`;
      if (!points.has(key)) points.set(key, { id: `orch.counter.${name}`, component: 'orch.telemetry', kind: 'counter', source: file });
    }
    for (const match of source.matchAll(/\.span\(\s*'([a-zA-Z][a-zA-Z0-9_.-]+)'/g)) {
      const name = match[1], key = `span:${name}`;
      if (!points.has(key)) points.set(key, { id: `orch.span.${name}`, component: 'orch.task', kind: 'span', source: file });
    }
  }
  return [...points.values()];
}

/**
 * @param {{ executor?: ExecutorPoints, sources?: Record<string, string> }} [options]
 * @returns {Point[]}
 */
export function enumerateAll({ executor = enumerateExecutor(), sources = {} } = {}) {
  const src = file => sources[file] ?? read(file);
  const voiceFile = stem => resolveVoiceFile(stem, sources);
  const points = [];
  const add = (id, component, kind, source) => points.push({ id, component, kind, source });
  const group = (list, label) => {
    if (!list.length) throw new Error(`Enumerator found no ${label}; update observability/monitoring-coverage.mjs`);
    return list;
  };
  for (const point of enumerateOrchTelemetry(sources)) add(point.id, point.component, point.kind, point.source);
  const logFile = voiceFile('voice/src/log');
  if (src(logFile).includes("log('server.log'")) add('voice.log.jsonl', 'voice.logging', 'log', logFile);
  const orchWatchFile = voiceFile('voice/src/orch-watch');
  if (src(orchWatchFile).includes("log('watcher.stale'")) add('voice.watcher.stale', 'voice.watcher', 'log', orchWatchFile);
  const serverFile = voiceFile('voice/src/server');
  const canvasFile = voiceFile('voice/src/canvas');
  for (const r of group(enumerateVoiceRoutes(src(serverFile), src(canvasFile)), 'voice HTTP routes')) {
    add(`voice.http.${r.method} ${r.route}`, 'voice.http', 'route',
      /^\/(?:api|internal)\/canvas(?:\/|$)/.test(r.route) ? canvasFile : serverFile);
  }
  const bridgeFile = voiceFile('voice/src/bridge');
  for (const e of group(enumerateEvents(src(bridgeFile)), 'bridge delivery events')) {
    add(`voice.delivery.${e}`, 'voice.delivery', 'delivery_transition', bridgeFile);
  }
  if (src(bridgeFile).includes("log('voice.transcript'")) {
    add('voice.transcript', 'voice.transcript', 'transcript_log', bridgeFile);
  }
  const questionSessionFile = voiceFile('voice/src/question-session');
  for (const e of enumerateEvents(src(questionSessionFile))) {
    add(`voice.question.${e}`, 'voice.question', 'question_transition', questionSessionFile);
  }
  for (const e of group(enumerateEvents(src(serverFile)), 'server session events')) {
    add(`voice.session.${e}`, 'voice.session', 'session_transition', serverFile);
  }
  if (src(serverFile).includes("log('server.heartbeat'")) {
    add('voice.session.server.heartbeat', 'voice.session', 'session_transition', serverFile);
  }
  if (src(serverFile).includes("startSpan('voice.reply.update'")) add('voice.reply.update', 'voice.reply', 'span', serverFile);
  const blockedAlertsFile = voiceFile('voice/src/blocked-alerts');
  for (const e of group(enumerateEvents(src(blockedAlertsFile)), 'blocked-alert events')) {
    add(`voice.alerts.${e}`, 'voice.alerts', 'alert_transition', blockedAlertsFile);
  }
  const secretaryEscalationsFile = voiceFile('voice/src/secretary-escalations');
  for (const e of enumerateEvents(src(secretaryEscalationsFile))) {
    add(`voice.secretary.${e}`, 'voice.secretary', 'lock_recovery', secretaryEscalationsFile);
  }
  for (const stem of ['voice/hooks/stop-voice-reply', 'voice/hooks/inject-voice-inbox', 'voice/hooks/register-secretary-socket', 'voice/hooks/gate-secretary-send-message', 'voice/hooks/record-escalation-handback', 'voice/hooks/voice-ask']) {
    const file = voiceFile(stem);
    for (const name of group(enumerateExports(src(file)), 'hook exports')) add(`voice.hook.${name}`, 'voice.hook', 'hook', file);
  }
  const registerSocketFile = voiceFile('voice/hooks/register-secretary-socket');
  for (const e of enumerateEvents(src(registerSocketFile))) add(`voice.session.${e}`, 'voice.session', 'session_transition', registerSocketFile);
  const inboxFile = voiceFile('voice/src/inbox');
  for (const name of group(enumerateInboxStates(src(inboxFile)), 'inbox states')) {
    add(`voice.inbox.state.${name}`, 'voice.inbox.state', 'state_entered', inboxFile);
  }
  const inboxDeliveryFile = voiceFile('voice/src/inbox-delivery');
  for (const name of group(enumerateEvents(src(inboxDeliveryFile)), 'inbox delivery events')) {
    add(`voice.inbox.delivery.${name}`, 'voice.inbox.delivery', 'delivery_transition', inboxDeliveryFile);
  }
  for (const name of group(enumerateCanvasEvents(src(canvasFile)), 'canvas transitions')) {
    add(`voice.canvas.${name}`, 'voice.canvas', 'canvas_transition', canvasFile);
  }
  const transportFile = voiceFile('voice/src/orchestrator-transport');
  for (const name of group(enumerateTransportPhases(src(transportFile)), 'transport phases')) {
    add(`voice.transport.${name}`, 'voice.transport', 'delivery_phase', transportFile);
  }
  const settingsFile = voiceFile('voice/src/settings');
  for (const name of group(enumerateEvents(src(settingsFile)), 'settings events')) {
    add(`voice.settings.${name}`, 'voice.settings', 'settings_transition', settingsFile);
  }
  const telemetryFile = voiceFile('voice/src/telemetry');
  for (const name of group(telemetryPrimitives(), 'telemetry primitives')) {
    add(`voice.telemetry.${name}`, 'voice.telemetry', 'export_primitive', telemetryFile);
  }
  for (const s of group(executor.states, 'executor run states')) {
    add(`executor.state.${s}`, 'executor.state', 'state_entered', 'executors/contract.py');
  }
  for (const p of group(executor.phases, 'executor transport phases')) {
    add(`executor.phase.${p}`, 'executor.phase', 'phase', 'executors/contract.py');
  }
  for (const p of group(executor.quarantine, 'quarantine phases')) {
    add(`executor.quarantine.${p}`, 'executor.quarantine', 'phase', 'executors/quarantine.py');
  }
  for (const r of group(enumerateCloudWorkerRoutes(src('cloud-worker/server.py')), 'cloud-worker routes')) {
    add(`cloud_worker.http.${r.method} ${r.route}`, 'cloud_worker.http', 'route', 'cloud-worker/server.py');
  }
  return points;
}

// --- Manifest checks ----------------------------------------------------------------

const SIGNAL_TYPES = new Set(['span', 'counter', 'log']);
const signalName = /^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/;

/** @param {Manifest} manifest @returns {string[]} */
export function checkSchema(manifest) {
  const errors = [];
  if (manifest?.version !== 1 || !Array.isArray(manifest.entries)) return ['manifest must have version 1 and entries[]'];
  const seen = new Set();
  for (const e of manifest.entries) {
    const at = `entry ${JSON.stringify(e?.id)}`;
    if (typeof e?.id !== 'string' || !e.id) { errors.push('entry without id'); continue; }
    if (seen.has(e.id)) errors.push(`${at}: duplicate id`);
    seen.add(e.id);
    for (const key of ['component', 'kind', 'source']) if (typeof e[key] !== 'string' || !e[key]) errors.push(`${at}: missing ${key}`);
    if (e.status === 'covered') {
      if (!SIGNAL_TYPES.has(e.signal?.type) || !signalName.test(e.signal?.name ?? '')) errors.push(`${at}: covered needs signal {type, name}`);
      if (!Object.hasOwn(scenarios, e.scenario ?? '')) errors.push(`${at}: covered needs a known scenario`);
    } else if (e.status === 'pending') {
      if (typeof e.reason !== 'string' || e.reason.length < 10) errors.push(`${at}: pending needs a reason`);
      if (e.scenario || e.signal) errors.push(`${at}: pending must not claim a scenario or signal; use target`);
      if (e.target && (!SIGNAL_TYPES.has(e.target.type) || !signalName.test(e.target.name ?? ''))) errors.push(`${at}: invalid target`);
    } else if (e.status === 'exempt') {
      if (typeof e.reason !== 'string' || e.reason.length < 10) errors.push(`${at}: exempt needs a reason`);
      if (e.scenario || e.signal || e.target) errors.push(`${at}: exempt must not claim a scenario, signal, or target`);
    } else errors.push(`${at}: status must be covered, pending, or exempt`);
  }
  for (const d of manifest.allowed_downgrades ?? []) {
    if (typeof d?.id !== 'string' || typeof d?.reason !== 'string' || d.reason.length < 10) errors.push('allowed_downgrades needs {id, reason}');
  }
  return errors;
}

/** @param {Point[]} points @param {Manifest} manifest @returns {string[]} */
export function checkCompleteness(points, manifest) {
  const errors = [];
  const byId = new Map(manifest.entries.map(e => [e.id, e]));
  const found = new Set(points.map(p => p.id));
  for (const p of points) {
    const entry = byId.get(p.id);
    if (!entry) errors.push(`missing manifest entry: ${p.id} (${p.source})`);
    else for (const key of ['component', 'kind', 'source']) {
      if (entry[key] !== p[key]) errors.push(`${p.id}: ${key} is ${JSON.stringify(entry[key])}, code says ${JSON.stringify(p[key])}`);
    }
  }
  for (const e of manifest.entries) if (!found.has(e.id)) errors.push(`stale manifest entry (not found in code): ${e.id}`);
  return errors;
}

// A covered entry may not become pending or disappear while its code still exists,
// unless the change is acknowledged in allowed_downgrades with a reason.
/** @param {Manifest | null} base @param {Manifest} current @param {Point[]} points @returns {string[]} */
export function checkDowngrades(base, current, points) {
  if (!base) return [];
  const allowed = new Set((current.allowed_downgrades ?? []).map(d => d.id));
  const now = new Map(current.entries.map(e => [e.id, e]));
  const live = new Set(points.map(p => p.id));
  const errors = [];
  for (const e of base.entries ?? []) {
    if (e.status !== 'covered' || allowed.has(e.id)) continue;
    const after = now.get(e.id);
    if (after?.status === 'pending' || after?.status === 'exempt') errors.push(`downgrade covered -> ${after.status}: ${e.id}`);
    else if (!after && live.has(e.id)) errors.push(`covered entry removed while code still exists: ${e.id}`);
  }
  return errors;
}

/** @param {string[]} args @returns {string} */
const runGit = args => execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
const ZERO_REF = '0'.repeat(40);

/**
 * Baseline for the downgrade ratchet. Fails closed: an explicit MONITORING_BASE_REF
 * must resolve to a commit, and a manifest present at the base must be valid JSON.
 * Skips only for the exact all-zero ref (initial push), a valid base without the
 * manifest (first addition), or an unset ref when no default base branch exists.
 * @param {NodeJS.ProcessEnv} [env]
 * @param {(args: string[]) => string} [git]
 * @returns {{ ref: string | null, manifest: Manifest | null, note: string }}
 */
export function loadBaseManifest(env = process.env, git = runGit) {
  const explicit = env.MONITORING_BASE_REF;
  if (explicit === ZERO_REF) return { ref: null, manifest: null, note: 'all-zero base ref (initial push); ratchet skipped' };
  const isCommit = (/** @type {string} */ ref) => {
    try { git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]); return true; } catch { return false; }
  };
  let ref;
  if (explicit) {
    if (!isCommit(explicit)) throw new Error(`MONITORING_BASE_REF ${JSON.stringify(explicit)} does not resolve to a commit`);
    ref = explicit;
  } else {
    ref = ['origin/main', 'main'].find(isCommit);
    if (!ref) return { ref: null, manifest: null, note: 'MONITORING_BASE_REF unset and no origin/main or main; ratchet skipped' };
  }
  try { git(['cat-file', '-e', `${ref}:${manifestPath}`]); } catch {
    return { ref, manifest: null, note: `${ref} has no ${manifestPath} (first addition); ratchet skipped` };
  }
  let manifest;
  try { manifest = JSON.parse(git(['show', `${ref}:${manifestPath}`])); } catch {
    throw new Error(`baseline ${manifestPath} at ${ref} is not valid JSON`);
  }
  if (manifest?.version !== 1 || !Array.isArray(manifest.entries)) {
    throw new Error(`baseline ${manifestPath} at ${ref} is malformed (needs version 1 and entries[])`);
  }
  return { ref, manifest, note: `ratchet against ${ref}` };
}

// --- In-memory OTLP/HTTP receiver and covered scenarios -------------------------------

/** @param {string} signal @param {any} body @returns {[string, string | undefined, any][]} */
function namesFrom(signal, body) {
  const out = [];
  const each = (list, fn) => { for (const item of list ?? []) fn(item); };
  if (signal === 'traces') each(body.resourceSpans, r => each(r.scopeSpans, s => each(s.spans, x => out.push(['span', x.name, x]))));
  if (signal === 'metrics') each(body.resourceMetrics, r => each(r.scopeMetrics, s => each(s.metrics, x => out.push(['counter', x.name, x]))));
  if (signal === 'logs') each(body.resourceLogs, r => each(r.scopeLogs, s => each(s.logRecords, x => out.push(['log',
    x.attributes?.find(a => a.key === 'event.name')?.value?.stringValue, x]))));
  return out;
}

/** @returns {Promise<{ endpoint: string, received: Received[], close: () => Promise<void> }>} */
export async function startReceiver() {
  /** @type {Received[]} */
  const received = [];
  const server = http.createServer((req, res) => {
    /** @type {Buffer[]} */
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const signal = /\/v1\/(traces|metrics|logs)$/.exec(req.url)?.[1];
      try { if (signal) for (const [type, name, record] of namesFrom(signal, JSON.parse(Buffer.concat(chunks).toString('utf8')))) received.push({ type, name, record }); } catch {}
      res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}');
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
  return { endpoint: `http://127.0.0.1:${port}`, received,
    close: () => new Promise(resolve => { server.closeAllConnections(); server.close(() => resolve()); }) };
}

// These scenarios drive production paths; only external IO and clocks are fake.
async function escalationWatchdogScenario(env) {
  const telemetry = createTelemetry({ env });
  let now = 0;
  /** @type {() => void} */
  let check = () => { throw new Error('the watchdog did not arm'); };
  const bridge = new VoiceBridge({ sessionId: 'live_watchdog', telemetry, now: () => now,
    sendSideband: () => {}, sendToOrchestrator: () => ({ status: 'sent' }),
    setTimer: (fn, ms) => { assert.equal(ms, 10_000); check = fn; return 1; }, clearTimer: () => {} });
  bridge.watchEscalation('v-monitoring', () => false);
  now = 10_000; check();
  await telemetry.flush();
  return async () => { bridge.onSidebandEvent({ type: 'session.closed' }); await telemetry.close(); };
}

/** @param {NodeJS.ProcessEnv} env @param {string} outcome */
async function bridgeScenario(env, outcome) {
  const telemetry = createTelemetry({ env });
  let now = 0;
  const timers = new Map();
  const bridge = new VoiceBridge(/** @type {any} */ ({
    sessionId: 'fake-monitoring-session', telemetry, now: () => now,
    setTimer: (fn, ms) => { timers.set(fn, ms); return fn; }, clearTimer: fn => timers.delete(fn),
    sendSideband: () => {}, sendToOrchestrator: () => ({ status: outcome === 'failed' ? 'error' : 'sent' }),
  }));
  if (outcome === 'transcript') {
    bridge.onSidebandEvent({ type: 'session.input_transcript.delta', start_ms: 100, end_ms: 200, delta: 'Synthetic blue square question.' });
    bridge.onSidebandEvent({ type: 'session.input_transcript.done' });
    bridge.onSidebandEvent({ type: 'session.output_transcript.delta', start_ms: 300, end_ms: 400, delta: 'Synthetic blue square reply.' });
    bridge.onSidebandEvent({ type: 'session.output_transcript.done' });
  } else if (outcome === 'empty') {
    bridge.dispatch({ delegationId: 'fake-empty', offsetMs: 0, afterMs: -Infinity, settings: DEFAULT_SETTINGS });
  } else {
    bridge.start({ requestId: 'v-monitoring', delegationId: 'fake-delegation', promptText: 'User: fake request',
      transcriptEndMs: 0, settings: DEFAULT_SETTINGS });
    if (outcome === 'answered') bridge.onHookReply({ id: 'v-monitoring', message: 'Fake answer.' });
    if (outcome === 'delivered') bridge.onSidebandEvent({ type: 'session.closed' });
    if (outcome === 'superseded') bridge.retire('superseded');
    if (outcome === 'timed_out') {
      now = DEFAULT_SETTINGS.answerTimeoutMs;
      const callback = [...timers].find(([, ms]) => ms === DEFAULT_SETTINGS.answerTimeoutMs)?.[0];
      assert.ok(callback, 'the real answer deadline must be armed'); callback();
    }
  }
  await telemetry.flush();
  return async () => { await telemetry.close(); bridge.onSidebandEvent({ type: 'session.closed' }); };
}

/** @param {() => boolean} predicate */
async function waitFor(predicate) {
  const deadline = Date.now() + 2000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('Mock voice scenario did not complete');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

/** @param {NodeJS.ProcessEnv} env @param {'join' | 'invalid' | 'late' | 'socket' | 'socket-version' | 'fallback' | 'unacked' | 'update' | 'direct-update' | 'notice'} mode */
async function hookScenario(env, mode) {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'console-monitoring-'));
  const token = 'fake-monitoring-hook-token';
  writeFileSync(path.join(stateDir, 'hook-token'), token, { mode: 0o600 });
  const identity = { sessionId: 'fake-orch-session', terminalId: 'fake-terminal', interactivePid: process.pid };
  const isSocket = ['socket', 'socket-version', 'fallback', 'unacked'].includes(mode);
  const socketFrames = [];
  const udsPath = path.join(stateDir, 'secretary.sock');
  const uds = net.createServer(connection => { let text = ''; connection.on('data', data => text += data); connection.on('end', () => socketFrames.push(JSON.parse(text))); });
  if (['socket', 'socket-version', 'unacked'].includes(mode)) {
    uds.listen(udsPath); await once(uds, 'listening'); chmodSync(udsPath, 0o600);
  }
  let now = 1000;
  /** @type {FakeSideband} */
  let socket;
  /** @type {any[]} */
  const requests = [];
  /** @type {any[]} */
  const logs = [];
  class FakeSideband extends EventTarget {
    readyState = 0;
    constructor() {
      super(); socket = this;
      queueMicrotask(() => { this.readyState = 1; this.dispatchEvent(new Event('open')); this.emit({ type: 'session.started' }); });
    }
    emit(event) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(event) })); }
    send(text) { if (JSON.parse(text).type === 'session.close') queueMicrotask(() => this.emit({ type: 'session.closed' })); }
    close() { this.readyState = 3; }
  }
  const telemetry = createTelemetry({ env });
  const server = createAppServer({ readManagedTerminalsImpl: async () => [],
    config: { ...loadConfig({ PORT: '0', VOICE_MODE: 'client', VOICE_STATE_DIR: stateDir,
      VOICE_SETTINGS_PATH: path.join(stateDir, 'settings.json'), VOICE_ORCH_TERMINAL: 'secretary', VOICE_ORCH_TRANSPORT: isSocket ? 'auto' : 'hc' }), transcriptGraceMs: 0, transcriptMaxGraceMs: 0 },
    apiKey: 'fake-monitoring-api-key', hookToken: token, telemetry, now: () => now,
    WebSocketImpl: /** @type {typeof WebSocket} */ (/** @type {unknown} */ (FakeSideband)),
    readTargetImpl: async () => ({ state: 'live', address: identity.terminalId, status: { app: 'claude-code', state: 'idle' } }),
    log: entry => logs.push(entry), readOrchestratorStatus: async () => ({ state: 'idle' }),
    ...(mode === 'unacked' ? { socketTransport: { send: async request => { request.onWriting(identity, 'idle'); return { status: 'post_write' }; } } } : {}),
    transport: { send: async request => { requests.push(request); return { status: 'sent' }; } },
    fetchImpl: async () => new Response(JSON.stringify({ session: { id: 'live_monitoring' },
      transport: { type: 'webrtc', sdp: 'v=0\r\ns=fake-answer\r\n' } }), { status: 201 }),
  });
  const cleanup = async () => {
    await server.shutdown();
    await new Promise(resolve => { server.close(() => resolve(undefined)); server.closeAllConnections(); });
    if (uds.listening) await new Promise(resolve => uds.close(() => resolve(undefined)));
    rmSync(stateDir, { recursive: true, force: true });
  };
  try {
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
    const origin = `http://127.0.0.1:${port}`;
    if (['socket', 'socket-version', 'unacked'].includes(mode)) {
      await registerSecretarySocket({ input: { session_id: identity.sessionId, source: 'startup' },
        env: { VOICE_ORCH_TERMINAL: 'secretary', VOICE_STATE_DIR: stateDir, PORT: String(port), CLAUDE_CODE_MESSAGING_SOCKET: udsPath },
        identityImpl: async () => identity, execImpl: async () => ({ stdout: mode === 'socket-version' ? '99.0.0' : '2.1.336' }) });
    }
    const created = await fetch(`${origin}/api/session`, { method: 'POST', headers: { Origin: origin },
      body: JSON.stringify({ sdp: 'v=0\r\ns=fake-offer\r\n' }) });
    assert.equal(created.status, 201); await created.arrayBuffer();
    if (mode === 'notice') {
      const response = await fetch(`${origin}/internal/notice`, { method: 'POST', headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ key: 'worker-review', text: 'A task needs a decision.', priority: 'urgent' }) });
      assert.equal(response.status, 200); await response.arrayBuffer();
      await telemetry.flush(); return cleanup;
    }
    socket.emit({ type: 'session.input_transcript.delta', start_ms: 1000, end_ms: 1000, delta: 'Fake request.' });
    socket.emit({ type: 'session.delegation.created', offset_ms: 1000, delegation: { id: 'fake-delegation', target: 'client' } });
    if (mode === 'unacked') {
      await waitFor(() => logs.some(row => row.event === 'inbox.socket_unacked'));
      // A second request proves the production breaker's OPEN transition and counter.
      socket.emit({ type: 'session.input_transcript.delta', start_ms: 3000, end_ms: 3000, delta: 'Second fake request.' });
      socket.emit({ type: 'session.delegation.created', offset_ms: 3000, delegation: { id: 'fake-second', target: 'client' } });
      await waitFor(() => logs.some(row => row.event === 'inbox.socket_circuit_open'));
      await telemetry.flush();
      return cleanup;
    }
    if (mode === 'socket' || mode === 'socket-version') {
      await waitFor(() => socketFrames.length === 1);
      const id = [...readInbox(stateDir).keys()][0];
      const ack = await fetch(`${origin}/internal/hook/ack`, { method: 'POST', headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ ...identity, id, hookEvent: 'UserPromptSubmit' }) });
      assert.equal(ack.status, 200);
    }
    await waitFor(() => (['socket', 'socket-version'].includes(mode) || requests.length === 1) && logs.some(row => row.event === 'sent'));
    const id = [...readInbox(stateDir).keys()][0];
    if (mode === 'late') now += DEFAULT_SETTINGS.answerTimeoutMs + 1;
    if (mode === 'invalid') {
      const response = await fetch(`${origin}/internal/hook/stop`, { method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, message: 'Fake answer.', ...identity, orch_session_id: null }) });
      assert.equal(response.status, 200); assert.equal((await response.json()).accepted, true);
      assert.ok(logs.some(row => row.event === 'hook.orch_session_id_invalid'));
    } else {
      assert.equal(await stopVoiceReply({ input: { session_id: identity.sessionId, hook_event_name: 'Stop',
        stop_hook_active: true, last_assistant_message: `[voice-reply:${id}] Fake answer.` },
        env: { VOICE_STATE_DIR: stateDir, PORT: String(port) }, identityImpl: async () => identity }), true);
    }
    if (mode === 'update' || mode === 'direct-update') {
      reserveEscalation(stateDir, id, 'monitoring', now); finishEscalation(stateDir, id, 'monitoring', true, now);
      now += 2000;
      if (mode === 'update') {
        assert.equal(recordHandback({ input: { session_id: identity.sessionId, hook_event_name: 'PostToolUse', tool_name: 'SendMessage',
          tool_input: { to: 'secretary', message: `[voice-escalation-result:${id}] Synthetic outcome.` } },
          env: { VOICE_STATE_DIR: stateDir }, now: () => now }), true);
        now += 1000;
      }
      const response = await fetch(`${origin}${mode === 'direct-update' ? '/internal/escalation-result' : '/internal/hook/stop'}`,
        { method: 'POST', headers: { Authorization: `Bearer ${token}` },
          body: JSON.stringify(mode === 'direct-update' ? { id, message: 'A fake update.' }
            : { ...identity, id, message: 'A fake update.', update: true }) });
      assert.equal(response.status, 200);
      socket.emit({ type: 'session.closed' });
    }
    const entry = readInbox(stateDir).get(id);
    assert.equal(entry.state, 'answered');
    assert.equal(entry.orch_session_id, mode === 'invalid' ? undefined : identity.sessionId);
    assert.equal(entry.late, mode === 'late');
    await telemetry.flush();
    return cleanup;
  } catch (error) { await cleanup(); throw error; }
}

/** @param {NodeJS.ProcessEnv} env @param {'queued' | 'draining' | 'requeued' | 'spoken' | 'dropped'} mode */
async function replyOutboxScenario(env, mode) {
  const telemetry = createTelemetry({ env });
  let now = 0, seq = 0;
  /** @type {Map<number, { at: number, fn: () => void }>} */
  const timers = new Map();
  const advance = (/** @type {number} */ ms) => {
    const target = now + ms;
    while (true) {
      const next = [...timers.entries()].filter(([, timer]) => timer.at <= target)
        .sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
      if (!next) break;
      timers.delete(next[0]); now = next[1].at; next[1].fn();
    }
    now = target;
  };
  const bridge = new VoiceBridge(/** @type {any} */ ({
    sessionId: 'fake-monitoring-session', telemetry, now: () => now,
    setTimer: (fn, ms) => { timers.set(++seq, { at: now + ms, fn }); return seq; },
    clearTimer: id => timers.delete(id),
    sendSideband: () => {}, sendToOrchestrator: () => ({ status: 'sent' }),
  }));
  const settle = () => new Promise(resolve => setTimeout(resolve, 25));
  bridge.onSidebandEvent({ type: 'session.input_transcript.delta', start_ms: 0, end_ms: 100, delta: 'Fake request.' });
  bridge.start({ requestId: 'v-outbox-mon', delegationId: 'fake-delegation', promptText: 'User: fake request',
    transcriptEndMs: 100, settings: DEFAULT_SETTINGS });
  bridge.onHookReply({ id: 'v-outbox-mon', message: 'Staging deploy succeeded on branch alpha.' });
  await settle();
  if (mode === 'dropped') {
    bridge.dropOutboxReplyById('v-outbox-mon', 'withdrawn');
  } else if (mode !== 'queued') {
    advance(DEFAULT_SETTINGS.userHoldOffMs);
    await settle();
    if (mode === 'requeued') {
      bridge.onSidebandEvent({ type: 'session.input_transcript.delta', start_ms: 2000, end_ms: 2100, delta: 'Hold on.' });
    } else if (mode === 'spoken') {
      bridge.onSidebandEvent({ type: 'session.output_transcript.delta', start_ms: 2000, end_ms: 2400,
        delta: 'Staging deploy succeeded on branch alpha.' });
    }
  }
  await telemetry.flush();
  return async () => { await telemetry.close(); bridge.onSidebandEvent({ type: 'session.closed' }); };
}

/** @param {NodeJS.ProcessEnv} env @param {'denied' | 'failed' | 'expiring'} mode */
async function tailnetScenario(env, mode) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'voice-monitoring-tls-'));
  let server;
  const cleanup = async () => {
    if (server) {
      await server.shutdown();
      await new Promise(resolve => { server.close(() => resolve(undefined)); server.closeAllConnections(); });
    }
    rmSync(dir, { recursive: true, force: true });
  };
  try {
    const host = 'voice.example.test', ip = '100.64.0.1';
    initCa({ dir, host, ip, encryptCaKey: false, leafDays: mode === 'expiring' ? 5 : 90 });
    const config = loadConfig({ PORT: '0', VOICE_STATE_DIR: dir, VOICE_SETTINGS_PATH: path.join(dir, 'settings.json'),
      VOICE_TAILNET_TLS: '1', VOICE_TAILNET_TLS_BIND: ip, VOICE_TAILNET_TLS_PORT: '0',
      TAILSCALE_HOST: host, ALLOWED_TAILSCALE_LOGIN: 'user@example.com',
      VOICE_TAILNET_TLS_KEY: path.join(dir, 'leaf.key'), VOICE_TAILNET_TLS_CERT: path.join(dir, 'leaf.pem') });
    config.tailnetTls.bindHost = '127.0.0.1';
    const telemetry = createTelemetry({ env });
    server = createAppServer({ readManagedTerminalsImpl: async () => [], config, apiKey: 'fake-monitoring-api-key', log: () => {},
      telemetry, allowLoopbackTlsForTest: true,
      tailnetWhois: { lookup: async () => mode === 'denied'
        ? { ok: false, kind: 'denied', reason: 'whois_login_mismatch' }
        : { ok: false, kind: 'whois_failed', reason: 'whois_exec_error' }, clearCache: () => {} } });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    server.tlsServer.listen(0, '127.0.0.1'); await once(server.tlsServer, 'listening');
    const port = server.tlsServer.address().port;
    if (mode !== 'expiring') await new Promise((resolve, reject) => {
      const request = https.get({ hostname: '127.0.0.1', port, path: '/api/health', servername: host,
        ca: readFileSync(path.join(dir, 'ca.pem')), rejectUnauthorized: true, agent: false,
        headers: { Host: `${host}:${port}` } }, response => {
        response.resume();
        response.once('end', () => { try { assert.equal(response.statusCode, 403); resolve(undefined); } catch (error) { reject(error); } });
      });
      request.once('error', reject);
    });
    await telemetry.flush();
    return cleanup;
  } catch (error) { await cleanup(); throw error; }
}

/** @param {NodeJS.ProcessEnv} env */
async function socketRecoveryScenario(env) {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'monitoring-socket-recovery-'));
  const telemetry = createTelemetry({ env });
  let now = 1000;
  /** @type {() => void} */
  let timer = () => { throw new Error('mock ack timer was not armed'); };
  const identity = { terminalId: 'secretary', sessionId: 'session', interactivePid: 42 };
  const inbox = new VoiceInbox({ stateDir, now: () => now });
  const queue = new InboxDelivery({ inbox, telemetry, now: () => now,
    getSettings: () => ({ ...DEFAULT_SETTINGS, orchTransport: 'auto' }),
    setTimer: fn => { timer = fn; return 1; }, clearTimer: () => {},
    readTarget: async () => ({ state: 'live', status: { app: 'claude-code', state: 'working' } }),
    socketTransport: { send: async request => { request.onWriting(identity, 'working'); return { status: 'written', terminalState: 'working' }; } },
    transport: { send: () => { throw new Error('must not fall back'); } },
  });
  try {
    inbox.create({ id: 'recovery', sessionId: 'call', targetName: 'secretary', transcript: 'Fake request' });
    const pending = queue.poll(); await new Promise(resolve => setImmediate(resolve));
    now += DEFAULT_SETTINGS.requestTimeoutMs; assert.ok(timer); timer(); await pending;
    queue.breaker.recordUnacked();
    queue.ack('recovery', identity); // Production late-ack path closes the open breaker.
    now++; queue.onTargetStop(identity.terminalId, now); now += 5000; timer();
    await telemetry.flush();
    return async () => { queue.close(); await telemetry.close(); rmSync(stateDir, { recursive: true, force: true }); };
  } catch (error) { queue.close(); await telemetry.close(); rmSync(stateDir, { recursive: true, force: true }); throw error; }
}

/** @param {NodeJS.ProcessEnv} env */
async function secretaryMessageLifecycle(env) {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'monitoring-secretary-policy-'));
  const telemetry = createTelemetry({ env });
  const inbox = new VoiceInbox({ stateDir });
  const identity = { sessionId: 'secretary-session', terminalId: 'secretary-terminal', interactivePid: 42 };
  const input = { session_id: identity.sessionId, hook_event_name: 'PreToolUse', tool_name: 'SendMessage', tool_use_id: 'monitoring',
    tool_input: { to: 'orch', message: '[voice-escalation:v-monitoring] Fake request.' } };
  const options = { env: { ...env, VOICE_STATE_DIR: stateDir }, telemetry };
  try {
    inbox.create({ id: 'v-monitoring', targetName: 'secretary', sessionId: 'call', transcript: 'Fake request' });
    inbox.deliver('v-monitoring', 'session-socket', identity); inbox.ack('v-monitoring', identity);
    assert.equal((await gateSecretarySendMessage({ ...options, input })).hookSpecificOutput.permissionDecision, 'allow');
    assert.equal(await clearSecretarySendMessage({ ...options, input: { ...input, hook_event_name: 'PostToolUseFailure' } }), true);
    await gateSecretarySendMessage({ ...options, input });
    assert.equal(await recordSecretarySendMessage({ ...options, input: { ...input, hook_event_name: 'PostToolUse' } }), true);
    await telemetry.flush();
    return async () => { await telemetry.close(); rmSync(stateDir, { recursive: true, force: true }); };
  } catch (error) { await telemetry.close(); rmSync(stateDir, { recursive: true, force: true }); throw error; }
}

/** @param {NodeJS.ProcessEnv} env */
async function secretaryStaleLockScenario(env) {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'monitoring-secretary-lock-'));
  const telemetry = createTelemetry({ env });
  const now = Date.now();
  try {
    const oldRelease = acquireEscalationLock(stateDir, now);
    const release = acquireEscalationLock(stateDir, now + 31_000, { telemetry,
      killImpl: () => { throw Object.assign(new Error('mock dead PID'), { code: 'ESRCH' }); } });
    oldRelease(); release();
    await telemetry.flush();
    return async () => { await telemetry.close(); rmSync(stateDir, { recursive: true, force: true }); };
  } catch (error) { await telemetry.close(); rmSync(stateDir, { recursive: true, force: true }); throw error; }
}

/** @param {NodeJS.ProcessEnv} env */
async function serverLifecycleScenario(env) {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'console-monitoring-lifecycle-'));
  const telemetry = createTelemetry({ env });
  const server = createAppServer({
    readManagedTerminalsImpl: async () => [],
    config: loadConfig({
      PORT: '0', VOICE_MODE: 'client', VOICE_STATE_DIR: stateDir,
      VOICE_SETTINGS_PATH: path.join(stateDir, 'settings.json'),
      VOICE_ORCH_TERMINAL: 'secretary', VOICE_BLOCKED_TERMINAL: 'orch',
    }),
    apiKey: 'fake-monitoring-api-key', hookToken: 'fake-monitoring-hook-token',
    telemetry, serverHeartbeatMs: 25, log: () => {},
    readTargetImpl: async () => ({ state: 'down' }),
    transport: { send: async () => ({ status: 'sent' }) },
  });
  const cleanup = async () => {
    await server.shutdown();
    await new Promise(resolve => { server.close(() => resolve(undefined)); server.closeAllConnections(); });
    rmSync(stateDir, { recursive: true, force: true });
  };
  try {
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
    const response = await fetch(`http://127.0.0.1:${port}/api/settings`);
    assert.equal(response.status, 200); await response.arrayBuffer();
    await new Promise((resolve, reject) => {
      const req = http.get({ host: '127.0.0.1', port, path: '/api/health', headers: { Host: 'evil.example' } }, res => {
        res.resume();
        res.once('end', () => { try { assert.equal(res.statusCode, 403); resolve(undefined); } catch (error) { reject(error); } });
      });
      req.once('error', reject);
    });
    await new Promise(resolve => setTimeout(resolve, 60));
    await telemetry.flush();
    return cleanup;
  } catch (error) { await cleanup(); throw error; }
}

/** @param {NodeJS.ProcessEnv} env */
async function serverCrashScenario(env) {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'console-monitoring-crash-'));
  writeFileSync(path.join(stateDir, 'inbox.jsonl'), '{corrupt-json\n', { mode: 0o600 });
  const telemetry = createTelemetry({ env });
  const server = createAppServer({
    readManagedTerminalsImpl: async () => [],
    config: loadConfig({
      PORT: '0', VOICE_MODE: 'client', VOICE_STATE_DIR: stateDir,
      VOICE_SETTINGS_PATH: path.join(stateDir, 'settings.json'),
    }),
    apiKey: 'fake-monitoring-api-key', hookToken: 'fake-monitoring-hook-token',
    telemetry, log: () => {},
    readTargetImpl: async () => ({ state: 'down' }),
    transport: { send: async () => ({ status: 'sent' }) },
  });
  try {
    const failed = new Promise(resolve => server.once('error', resolve));
    server.listen(0, '127.0.0.1');
    await failed;
    await server.shutdown();
    return () => { rmSync(stateDir, { recursive: true, force: true }); };
  } catch (error) {
    await server.shutdown();
    rmSync(stateDir, { recursive: true, force: true });
    throw error;
  }
}

/** @param {NodeJS.ProcessEnv} env */
async function sessionLifecycleScenario(env) {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'console-monitoring-session-'));
  const token = 'fake-monitoring-session-token';
  writeFileSync(path.join(stateDir, 'hook-token'), token, { mode: 0o600 });
  const identity = { sessionId: 'fake-orch-session', terminalId: 'fake-terminal', interactivePid: process.pid };
  let sessionCount = 0;
  let autoClose = true;
  /** @type {any} */
  let socket;
  class FakeSideband extends EventTarget {
    readyState = 0;
    constructor() {
      super(); socket = this;
      queueMicrotask(() => { this.readyState = 1; this.dispatchEvent(new Event('open')); this.emit({ type: 'session.started' }); });
    }
    emit(event) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(event) })); }
    emitRaw(text) { this.dispatchEvent(new MessageEvent('message', { data: text })); }
    send(text) {
      if (JSON.parse(text).type === 'session.close' && autoClose) {
        queueMicrotask(() => this.emit({ type: 'session.closed', reason: 'close_requested', usage: { seconds: 30 } }));
      }
    }
    close() { this.readyState = 3; }
  }
  const telemetry = createTelemetry({ env });
  const server = createAppServer({
    readManagedTerminalsImpl: async () => [],
    config: { ...loadConfig({ PORT: '0', VOICE_MODE: 'client', VOICE_STATE_DIR: stateDir,
      VOICE_SETTINGS_PATH: path.join(stateDir, 'settings.json'), VOICE_ORCH_TERMINAL: 'secretary' }), transcriptGraceMs: 0, transcriptMaxGraceMs: 0 },
    apiKey: 'fake-monitoring-api-key', hookToken: token, telemetry,
    sessionHeartbeatMs: 25, statusRetentionMs: 25, closeTimeoutMs: 30, closeRetryMs: 1000,
    WebSocketImpl: /** @type {typeof WebSocket} */ (/** @type {unknown} */ (FakeSideband)),
    readTargetImpl: async () => ({ state: 'live', address: identity.terminalId, status: { app: 'claude-code', state: 'idle' } }),
    todoitExecFileImpl: (_bin, _args, _opts, cb) => cb(null, '[]', ''),
    log: () => {}, readOrchestratorStatus: async () => ({ state: 'idle' }),
    transport: { send: async () => ({ status: 'sent' }) },
    fetchImpl: async () => new Response(JSON.stringify({ session: { id: `live_mon_sess_${++sessionCount}` },
      transport: { type: 'webrtc', sdp: 'v=0\r\ns=fake-answer\r\n' } }), { status: 201 }),
  });
  const cleanup = async () => {
    await server.shutdown();
    await new Promise(resolve => { server.close(() => resolve(undefined)); server.closeAllConnections(); });
    rmSync(stateDir, { recursive: true, force: true });
  };
  try {
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
    const origin = `http://127.0.0.1:${port}`;
    // Session 1: open, heartbeat, sideband parse error, hook state transition, clean close, usage, prune.
    const created1 = await fetch(`${origin}/api/session`, { method: 'POST', headers: { Origin: origin }, body: JSON.stringify({ sdp: 'v=0\r\ns=fake-offer\r\n' }) });
    assert.equal(created1.status, 201); await created1.arrayBuffer();
    await new Promise(resolve => setTimeout(resolve, 60));
    socket.emitRaw('{not-json');
    await (await fetch(`${origin}/internal/hook/state`, { method: 'POST', headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ ...identity, hookEvent: 'UserPromptSubmit' }) })).arrayBuffer();
    await (await fetch(`${origin}/internal/hook/state`, { method: 'POST', headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ ...identity, hookEvent: 'Stop' }) })).arrayBuffer();
    await (await fetch(`${origin}/internal/hook/claim`, { method: 'POST', headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ ...identity, hookEvent: 'Stop' }) })).arrayBuffer();
    await (await fetch(`${origin}/api/history`)).arrayBuffer();
    await (await fetch(`${origin}/api/todoit`)).arrayBuffer();
    // Non-200 checks for quiet routes so every route emits http.request cleanly.
    for (const quietPath of ['/', '/api/inbox', '/api/assets/version', '/api/assets/events']) {
      const resp = await fetch(`${origin}${quietPath}`, { method: 'POST', headers: { Origin: origin } });
      assert.equal(resp.status, 405); await resp.arrayBuffer();
    }
    assert.equal((await fetch(`${origin}/api/session/missing/status`)).status, 404);
    assert.equal((await fetch(`${origin}/internal/hook/state`, { method: 'POST', body: '{}' })).status, 403);
    const closed1 = await fetch(`${origin}/api/session/live_mon_sess_1/close`, { method: 'POST', headers: { Origin: origin } });
    assert.equal(closed1.status, 200); await closed1.arrayBuffer();
    await new Promise(resolve => setTimeout(resolve, 50));

    // Session 2: sideband error + unconfirmed close.
    autoClose = false;
    const created2 = await fetch(`${origin}/api/session`, { method: 'POST', headers: { Origin: origin }, body: JSON.stringify({ sdp: 'v=0\r\ns=fake-offer\r\n' }) });
    assert.equal(created2.status, 201); await created2.arrayBuffer();
    socket.dispatchEvent(new Event('error'));
    await new Promise(resolve => setTimeout(resolve, 80));
    await telemetry.flush();
    return cleanup;
  } catch (error) { await cleanup(); throw error; }
}

/** @param {NodeJS.ProcessEnv} env */
async function bridgeEventsScenario(env) {
  const telemetry = createTelemetry({ env });
  let now = 1000;
  let throwSideband = false;
  let writePendingCalls = 0;
  let throwClearPending = true;
  /** @type {(() => void)[]} */
  const dueTimers = [];
  const bridge = new VoiceBridge(/** @type {any} */ ({
    sessionId: 'fake-bridge-events', telemetry, now: () => now, config: { sessionStartMs: 0, transcriptGraceMs: 0, transcriptMaxGraceMs: 0 },
    setTimer: (fn, ms) => { if (ms === 0) dueTimers.push(fn); return fn; }, clearTimer: fn => { const i = dueTimers.indexOf(fn); if (i >= 0) dueTimers.splice(i, 1); },
    writePendingRequest: () => { if (++writePendingCalls >= 2) throw new Error('write fail'); },
    clearPendingRequest: () => { if (throwClearPending) throw new Error('clear fail'); },
    sendSideband: () => { if (throwSideband) throw new Error('sideband fail'); },
    sendToOrchestrator: request => {
      request.onProgress?.({ phase: 'blocked', kind: 'permission' });
      return { status: 'busy', reason: 'working', completion: Promise.resolve({ status: 'sent' }) };
    },
  }));
  const runZeroTimers = () => { while (dueTimers.length) dueTimers.shift()(); };
  // transcript_rejected + empty_transcript + transcript_stalled (fires on 3rd empty delegation)
  bridge.onSidebandEvent({ type: 'session.input_transcript.delta', event_id: 'bad-ts', start_ms: -1, end_ms: 10, delta: 'bad' });
  bridge.dispatch({ delegationId: 'd-empty-1', offsetMs: 0, afterMs: -Infinity, settings: DEFAULT_SETTINGS });
  bridge.dispatch({ delegationId: 'd-empty-2', offsetMs: 100, afterMs: -Infinity, settings: DEFAULT_SETTINGS });
  bridge.dispatch({ delegationId: 'd-empty-3', offsetMs: 150, afterMs: -Infinity, settings: DEFAULT_SETTINGS });
  // delegation_received -> sent, busy, blocked, pending_write_failed, follow_up_queued, hook_rejected, withdrawn, pending_clear_failed, sideband_send_failed
  bridge.onSidebandEvent({ type: 'session.input_transcript.delta', event_id: 'u1', start_ms: 100, end_ms: 200, delta: 'Check build status.' });
  bridge.onSidebandEvent({ type: 'session.delegation.created', event_id: 'del1', offset_ms: 200, delegation: { id: 'del1', target: 'client' } });
  runZeroTimers();
  await new Promise(resolve => setImmediate(resolve));
  bridge.onSidebandEvent({ type: 'session.input_transcript.delta', event_id: 'u2', start_ms: 300, end_ms: 400, delta: 'Also check logs.' });
  bridge.onSidebandEvent({ type: 'session.delegation.created', event_id: 'del2', offset_ms: 400, delegation: { id: 'del2', target: 'client' } });
  runZeroTimers();
  bridge.onHookReply({ id: 'v-unknown', message: 'Unknown reply.' });
  bridge.onSidebandEvent({ type: 'session.input_transcript.delta', event_id: 'u3', start_ms: 500, end_ms: 600, delta: 'Never mind.' });
  bridge.onSidebandEvent({ type: 'session.delegation.created', event_id: 'del3', offset_ms: 600, delegation: { id: 'del3', target: 'client' } });
  runZeroTimers();
  throwSideband = true;
  bridge.emit('session.thinking.append', null, 'Synthetic ping');
  throwSideband = false;
  // question.completed
  bridge.questions.start({ sessionId: 's', terminalId: 't', interactivePid: 42, toolUseId: 'tu1', questionsHash: 'a'.repeat(64), voiceRequestId: 'v-q1' },
    [{ header: 'Deploy', question: 'Ship now?', options: [{ label: 'Yes', description: 'Go' }, { label: 'No', description: 'Hold' }] }], 10_000);
  bridge.questions.cancel('declined');
  await telemetry.flush();
  return async () => { bridge.onSidebandEvent({ type: 'session.closed' }); await telemetry.close(); };
}

/** @param {NodeJS.ProcessEnv} env */
async function inboxTransportScenario(env) {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'console-monitoring-inbox-'));
  const telemetry = createTelemetry({ env });
  let now = 1000;
  const inbox = new VoiceInbox({ stateDir, now: () => now, telemetry });
  let step = 0;
  const transport = new OrchestratorTransport({
    telemetry,
    execFileImpl: /** @type {any} */ ((_bin, args, _opts, cb) => {
      if (args[0] === 'get') {
        step++;
        if (step === 1) return cb(null, JSON.stringify({ state: 'live', status: { app: 'claude-code', state: 'working' } }), '');
        if (step === 2) return cb(null, JSON.stringify({ state: 'live', status: { app: 'claude-code', state: 'blocked', kind: 'permission' } }), '');
        return cb(null, JSON.stringify({ state: 'live', status: { app: 'claude-code', state: 'idle' } }), '');
      }
      if (step === 3) return cb(null, JSON.stringify({ turn: 1 }), '');
      const err = Object.assign(new Error('timeout'), { killed: true, code: 'ETIMEDOUT' });
      cb(err, '', '');
    }),
  });
  /** @type {(() => void) | null} */
  let timerFn = null;
  const delivery = new InboxDelivery({
    inbox, transport, telemetry, now: () => now,
    getSettings: () => ({ ...DEFAULT_SETTINGS, orchTransport: 'hc', ackWaitMs: 50 }),
    setTimer: fn => { timerFn = fn; return 1; }, clearTimer: () => {},
  });
  try {
    const id = 'v-inbox-1';
    inbox.create({ id, sessionId: 'call', targetName: 'orch', transcript: 'Fake request' });
    await delivery.poll(); // busy -> transport.busy + inbox.delivery.requeued
    await delivery.poll(); // blocked -> transport.blocked + inbox.delivery.requeued
    await delivery.poll(); // sent -> transport.sending + transport.sent + inbox.delivered + orch.delivery
    inbox.ack(id, { sessionId: 'orch-s', terminalId: 'orch', interactivePid: 42 });
    inbox.answer(id, { replyText: 'Done', spokenText: 'Done' });
    // Second request: unconfirmed -> withdrawn
    inbox.create({ id: 'v-inbox-2', sessionId: 'call', targetName: 'orch', transcript: 'Timeout request' });
    const unconfirmedPoll = delivery.poll();
    await new Promise(resolve => setTimeout(resolve, 25));
    if (timerFn) timerFn();
    await unconfirmedPoll;
    // Third request: expired
    inbox.create({ id: 'v-inbox-3', sessionId: 'call', targetName: 'orch', transcript: 'Expire request' });
    now += DEFAULT_SETTINGS.pendingTtlMs + 1;
    inbox.expire();
    await telemetry.flush();
    return async () => { delivery.close(); await telemetry.close(); rmSync(stateDir, { recursive: true, force: true }); };
  } catch (error) { delivery.close(); await telemetry.close(); rmSync(stateDir, { recursive: true, force: true }); throw error; }
}

/** @param {NodeJS.ProcessEnv} env */
async function settingsCanvasHooksScenario(env) {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'console-monitoring-sc-'));
  const token = 'fake-monitoring-sc-token';
  writeFileSync(path.join(stateDir, 'hook-token'), token, { mode: 0o600 });
  writeFileSync(path.join(stateDir, 'canvas-token'), token, { mode: 0o600 });
  const identity = { sessionId: 'fake-orch-session', terminalId: 'fake-terminal', interactivePid: process.pid };
  const telemetry = createTelemetry({ env });
  const canvasStore = new CanvasStore({ stateDir, telemetry, initialize: false });
  const server = createAppServer({
    readManagedTerminalsImpl: async () => [],
    config: loadConfig({ PORT: '0', VOICE_MODE: 'client', VOICE_STATE_DIR: stateDir,
      VOICE_SETTINGS_PATH: path.join(stateDir, 'settings.json'), VOICE_ORCH_TERMINAL: 'secretary' }),
    apiKey: 'fake-monitoring-api-key', hookToken: token, canvasToken: token, canvasStore, telemetry, log: () => {},
    readTargetImpl: async () => ({ state: 'live', address: identity.terminalId, status: { app: 'claude-code', state: 'idle' } }),
    transport: { send: async () => ({ status: 'sent' }) },
  });
  const actionHandler = createCanvasHandler({ store: canvasStore, canvasToken: token, heartbeatMs: 0,
    actionSink: async () => ({ ok: true }), authorizeClient: () => ({ ok: true }) });
  const actionServer = http.createServer((req, res) => { void actionHandler.handleRequest(req, res, new URL(req.url, 'http://localhost').pathname); });
  const canvasEventsAbort = new AbortController();
  const cleanup = async () => {
    canvasEventsAbort.abort();
    actionHandler.closeAllStreams();
    if (actionServer.listening) await new Promise(resolve => { actionServer.close(() => resolve(undefined)); actionServer.closeAllConnections(); });
    await server.shutdown();
    await new Promise(resolve => { server.close(() => resolve(undefined)); server.closeAllConnections(); });
    rmSync(stateDir, { recursive: true, force: true });
  };
  try {
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    actionServer.listen(0, '127.0.0.1'); await once(actionServer, 'listening');
    const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
    const actionPort = /** @type {import('node:net').AddressInfo} */ (actionServer.address()).port;
    const origin = `http://127.0.0.1:${port}`;
    // Settings changed + rejected
    assert.equal((await fetch(`${origin}/api/settings`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ answerTimeoutMs: 65_000 }) })).status, 200);
    assert.equal((await fetch(`${origin}/api/settings`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ answerTimeoutMs: -1 }) })).status, 400);
    // Canvas routes and their real lifecycle events
    const hAuth = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    assert.equal((await fetch(`${origin}/internal/canvas/render`, { method: 'POST', headers: hAuth,
      body: JSON.stringify({ id: 'mon-c1', title: 'Monitor', html: '<input class="pg-r" type="radio">',
        manifest: { version: 1, kind: 'walkthrough', pages: [{ index: 1, slug: 'one', title: 'One', narration: 'Synthetic.', facts: [] }] } }) })).status, 200);
    assert.equal((await fetch(`${origin}/internal/canvas/set-data`, { method: 'POST', headers: hAuth,
      body: JSON.stringify({ id: 'mon-c1', data: { count: 1 } }) })).status, 200);
    assert.equal((await fetch(`${origin}/internal/canvas`, { headers: { Authorization: `Bearer ${token}` } })).status, 200);
    assert.equal((await fetch(`${origin}/api/canvas`)).status, 200);
    const canvasEvents = await fetch(`${origin}/api/canvas/events`, { signal: canvasEventsAbort.signal });
    const reader = canvasEvents.body.getReader(), decoder = new TextDecoder();
    let initialSnapshot = '';
    while (!initialSnapshot.includes('\n\n')) {
      const chunk = await reader.read(); assert.equal(chunk.done, false);
      initialSnapshot += decoder.decode(chunk.value, { stream: true });
    }
    const viewId = JSON.parse(/^data: (.+)$/m.exec(initialSnapshot)[1]).viewId;
    assert.equal((await fetch(`${origin}/api/canvas/open`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ viewId, canvases: [{ id: 'mon-c1', htmlRevision: 1 }] }) })).status, 200);
    const navigated = await fetch(`${origin}/internal/canvas/navigate`, { method: 'POST', headers: hAuth,
      body: JSON.stringify({ id: 'mon-c1', page: 1 }) });
    assert.equal(navigated.status, 200);
    const navSeq = (await navigated.json()).navigation.navSeq;
    assert.equal((await fetch(`${origin}/api/canvas/state`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'mon-c1', htmlRevision: 1, page: 1, navSeq, autoNarrate: false }) })).status, 200);
    assert.equal((await fetch(`${origin}/api/canvas/mon-c1/action`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'send_to_orch', payload: { ok: true }, htmlRevision: 1, nonce: randomUUID() }) })).status, 503);
    assert.equal((await fetch(`http://127.0.0.1:${actionPort}/api/canvas/mon-c1/action`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'send_to_orch', payload: { ok: true }, htmlRevision: 1, nonce: randomUUID() }) })).status, 200);
    assert.equal((await fetch(`${origin}/internal/canvas/action-status`, { method: 'POST', headers: hAuth,
      body: JSON.stringify({ canvasId: 'mon-c1', actionId: 'act_missing', status: 'delivered' }) })).status, 400);
    assert.equal((await fetch(`${origin}/internal/canvas/wait`, { method: 'POST', headers: hAuth,
      body: JSON.stringify({ id: 'mon-c1', timeoutMs: 50 }) })).status, 200);
    await new Promise((resolve, reject) => {
      const req = http.get({ host: '127.0.0.1', port, path: '/api/canvas/events', headers: { Host: 'evil.example' } }, res => {
        res.resume(); res.once('end', () => { assert.equal(res.statusCode, 403); resolve(undefined); });
      });
      req.once('error', reject);
    });
    assert.equal((await fetch(`${origin}/internal/canvas/close`, { method: 'POST', headers: hAuth,
      body: JSON.stringify({ id: 'mon-c1' }) })).status, 200);
    // Question endpoints + voiceAsk hook + injectVoiceInbox hook
    const qInput = { session_id: identity.sessionId, hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion', tool_use_id: 'tu-mon',
      tool_input: { questions: [{ header: 'Ship', question: 'Deploy now?', multiSelect: false, options: [{ label: 'Yes', description: 'Go' }, { label: 'No', description: 'Hold' }] }] } };
    await voiceAsk({ input: qInput, env: { ...env, VOICE_STATE_DIR: stateDir, PORT: String(port) }, identityImpl: async () => identity });
    assert.equal((await fetch(`${origin}/internal/question/q-00000000-0000-4000-8000-000000000001/wait`, { method: 'POST', headers: hAuth,
      body: JSON.stringify({ ...identity, hookEvent: 'PreToolUse', toolName: 'AskUserQuestion', toolUseId: 'tu-mon', questionsHash: 'a'.repeat(64) }) })).status, 409);
    await injectVoiceInbox({ input: { session_id: identity.sessionId, hook_event_name: 'UserPromptSubmit', prompt: '[voice:v-missing] hi' },
      env: { ...env, VOICE_STATE_DIR: stateDir, PORT: String(port) }, identityImpl: async () => identity });
    await telemetry.flush();
    return cleanup;
  } catch (error) { await cleanup(); throw error; }
}

/** @param {NodeJS.ProcessEnv} env */
async function blockedAlertsScenario(env) {
  const telemetry = createTelemetry({ env });
  let pollCount = 0;
  /** @type {(() => void) | null} */
  let pollTimerFn = null;
  const alerts = new BlockedAlerts({
    telemetry,
    sessionId: 'fake-alerts-session',
    target: 'orch',
    readStatus: async () => {
      pollCount++;
      if (pollCount === 1) return { state: 'blocked', kind: 'permission' };
      throw new Error('hc_unavailable');
    },
    speak: () => true,
    setTimer: /** @type {any} */ (fn => { pollTimerFn = fn; return 1; }),
    clearTimer: () => {},
  });
  alerts.start();
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  alerts.onTurn('del-alert-1');
  alerts.observe({ state: 'idle' });
  if (pollTimerFn) pollTimerFn();
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  alerts.stop();
  await telemetry.flush();
  return () => telemetry.close();
}

/** @param {NodeJS.ProcessEnv} env */
async function typedMessageScenario(env) {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'console-monitoring-typed-'));
  const token = 'fake-monitoring-typed-token';
  writeFileSync(path.join(stateDir, 'hook-token'), token, { mode: 0o600 });
  const telemetry = createTelemetry({ env });
  const server = createAppServer({
    readManagedTerminalsImpl: async () => [],
    config: loadConfig({ PORT: '0', VOICE_MODE: 'client', VOICE_STATE_DIR: stateDir,
      VOICE_SETTINGS_PATH: path.join(stateDir, 'settings.json'), VOICE_ORCH_TERMINAL: 'orch' }),
    apiKey: 'fake-monitoring-api-key', hookToken: token, telemetry, log: () => {},
    transport: { send: async () => ({ status: 'busy' }), close: () => {} },
  });
  const cleanup = async () => {
    await server.shutdown();
    await new Promise(resolve => { server.close(() => resolve(undefined)); server.closeAllConnections(); });
    rmSync(stateDir, { recursive: true, force: true });
  };
  try {
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
    const origin = `http://127.0.0.1:${port}`;
    const response = await fetch(`${origin}/api/orch/message`, {
      method: 'POST',
      headers: {
        Origin: origin,
        'Content-Type': 'application/json',
        'Sec-Fetch-Site': 'same-origin',
        'Sec-Fetch-Mode': 'cors',
        'Sec-Fetch-Dest': 'empty',
      },
      body: JSON.stringify({ text: 'Synthetic typed message text', clientNonce: randomUUID() }),
    });
    assert.equal(response.status, 202);
    await response.json();
    await telemetry.flush();
    return cleanup;
  } catch (error) { await cleanup(); throw error; }
}

async function clientEventScenario(env) {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'console-monitoring-client-event-'));
  const token = 'fake-monitoring-client-event-token';
  writeFileSync(path.join(stateDir, 'hook-token'), token, { mode: 0o600 });
  const telemetry = createTelemetry({ env });
  const server = createAppServer({
    readManagedTerminalsImpl: async () => [],
    config: loadConfig({ PORT: '0', VOICE_MODE: 'client', VOICE_STATE_DIR: stateDir,
      VOICE_SETTINGS_PATH: path.join(stateDir, 'settings.json'), VOICE_ORCH_TERMINAL: 'orch' }),
    apiKey: 'fake-monitoring-api-key', hookToken: token, telemetry, log: () => {},
  });
  const cleanup = async () => {
    await server.shutdown();
    await new Promise(resolve => { server.close(() => resolve(undefined)); server.closeAllConnections(); });
    rmSync(stateDir, { recursive: true, force: true });
  };
  try {
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
    const origin = `http://127.0.0.1:${port}`;
    const response = await fetch(`${origin}/api/client-event`, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ errorClass: 'audio_device_not_readable', source: 'desktop_renderer', sessionId: 'live_cov_client' }),
    });
    assert.equal(response.status, 200);
    await response.json();
    await telemetry.flush();
    return cleanup;
  } catch (error) { await cleanup(); throw error; }
}

// Each scenario drives real code with the given environment.
/** @type {Record<string, (env: NodeJS.ProcessEnv) => void | (() => void | Promise<unknown>) | Promise<void | (() => void | Promise<unknown>)>>} */
export const scenarios = {
  'voice-jsonl-log': async env => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'monitoring-jsonl-')), telemetry = createTelemetry({ env });
    const logger = createJsonlLogger({ stateDir: dir, logPath: path.join(dir, 'server.jsonl') }, { telemetry, output: { write() {} } });
    logger({ event: 'server.ready', message: 'Synthetic server message.' }); await telemetry.flush();
    return async () => { await telemetry.close(); rmSync(dir, { recursive: true, force: true }); };
  },
  'orch-lifecycle': async env => (await orchLifecycleScenario(env)).cleanup,
  'orch-faults': env => orchFaultScenario(env),
  'watcher-stale': env => watcherStaleScenario(env),
  'voice-blocked-alerts': env => blockedAlertsScenario(env),
  'voice-server-lifecycle': env => serverLifecycleScenario(env),
  'voice-server-crash': env => serverCrashScenario(env),
  'voice-session-lifecycle': env => sessionLifecycleScenario(env),
  'voice-bridge-events': env => bridgeEventsScenario(env),
  'voice-inbox-transport': env => inboxTransportScenario(env),
  'voice-settings-canvas-hooks': env => settingsCanvasHooksScenario(env),
  'voice-typed-message': env => typedMessageScenario(env),
  'voice-client-event': env => clientEventScenario(env),
  'voice-tailnet-auth-denied': env => tailnetScenario(env, 'denied'),
  'voice-tailnet-whois-failed': env => tailnetScenario(env, 'failed'),
  'voice-tls-cert-expiring': env => tailnetScenario(env, 'expiring'),
  'telemetry-span': async env => { const t = createTelemetry({ env }); t.startSpan('monitoring.coverage.probe').end(); await t.flush(); return () => t.close(); },
  'telemetry-counter': async env => { const t = createTelemetry({ env }); t.counter('monitoring.coverage.probe'); await t.flush(); return () => t.close(); },
  'telemetry-log': async env => { const t = createTelemetry({ env }); t.log('monitoring.coverage.probe'); await t.flush(); return () => t.close(); },
  'secretary-stale-lock-recovery': env => secretaryStaleLockScenario(env),
  'secretary-message-lifecycle': env => secretaryMessageLifecycle(env),
  'voice-socket-recovery': env => socketRecoveryScenario(env),
  'voice-socket-version': env => hookScenario(env, 'socket-version'),
  'voice-socket-delivered': env => hookScenario(env, 'socket'),
  'voice-socket-fallback': env => hookScenario(env, 'fallback'),
  'voice-socket-unacked': env => hookScenario(env, 'unacked'),
  'voice-escalation-update': env => hookScenario(env, 'update'),
  'voice-escalation-watchdog': env => escalationWatchdogScenario(env),
  'voice-direct-escalation-update': env => hookScenario(env, 'direct-update'),
  'secretary-message-policy': async env => { await gateSecretarySendMessage({ input: {}, env }); },
  'secretary-register-skipped': async env => {
    let now = 0;
    await registerSecretarySocket({ input: { session_id: 'fake' }, env: { ...env, VOICE_ORCH_TERMINAL: 'secretary', CLAUDE_CODE_MESSAGING_SOCKET: '/fake/socket' },
      now: () => now, sleep: async ms => { now += ms; }, identityImpl: async () => null });
  },
  'voice-transcript': env => bridgeScenario(env, 'transcript'),
  'voice-request-answered': env => bridgeScenario(env, 'answered'),
  'voice-request-delivered': env => bridgeScenario(env, 'delivered'),
  'voice-request-superseded': env => bridgeScenario(env, 'superseded'),
  'voice-request-failed': env => bridgeScenario(env, 'failed'),
  'voice-request-timed-out': env => bridgeScenario(env, 'timed_out'),
  'voice-empty-transcript': env => bridgeScenario(env, 'empty'),
  'voice-reply-queued': env => replyOutboxScenario(env, 'queued'),
  'voice-reply-draining': env => replyOutboxScenario(env, 'draining'),
  'voice-reply-requeued': env => replyOutboxScenario(env, 'requeued'),
  'voice-reply-spoken': env => replyOutboxScenario(env, 'spoken'),
  'voice-reply-dropped': env => replyOutboxScenario(env, 'dropped'),
  'voice-notice': env => hookScenario(env, 'notice'),
  'voice-hook-join': env => hookScenario(env, 'join'),
  'voice-hook-invalid-session': env => hookScenario(env, 'invalid'),
  'voice-hook-late-reply': env => hookScenario(env, 'late'),
};

/**
 * @param {Manifest} manifest
 * @param {{ env: NodeJS.ProcessEnv, received: Received[], waitMs?: number }} options
 * @returns {Promise<{ id: string, ok: boolean, error: string | null }[]>}
 */
export async function verifyCovered(manifest, { env, received, waitMs = 2000 }) {
  const results = [], groups = new Map();
  const covered = manifest.entries.filter(e => e.status === 'covered');
  for (const entry of covered) {
    const group = groups.get(entry.scenario) ?? []; group.push(entry); groups.set(entry.scenario, group);
  }
  for (const [scenario, entries] of groups) {
    received.length = 0;
    let error = null, cleanup;
    try { cleanup = await scenarios[scenario](env); } catch (e) { error = `scenario threw: ${e.message}`; }
    const hit = entry => received.some(r => r.type === entry.signal.type && r.name === entry.signal.name
      && Object.entries(entry.signal.attributes ?? {}).every(([key, value]) => (r.record.attributes ?? r.record.sum?.dataPoints?.[0]?.attributes)?.some(attribute =>
        attribute.key === key && Object.values(attribute.value)[0] === value)));
    const deadline = Date.now() + waitMs;
    while (!error && !entries.every(hit) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    if (typeof cleanup === 'function') {
      try { await cleanup(); } catch (e) { error ??= `scenario cleanup threw: ${e.message}`; }
    }
    for (const entry of entries) results.push({ id: entry.id, ok: !error && hit(entry),
      error: error ?? (hit(entry) ? null : `no ${entry.signal.type} "${entry.signal.name}" reached the in-memory receiver`) });
  }
  results.sort((a, b) => covered.findIndex(entry => entry.id === a.id) - covered.findIndex(entry => entry.id === b.id));
  return results;
}

/** @param {{ env?: NodeJS.ProcessEnv }} [options] */
export async function run({ env = process.env } = {}) {
  const manifest = JSON.parse(read(manifestPath));
  const errors = checkSchema(manifest);
  const points = enumerateAll();
  errors.push(...checkCompleteness(points, manifest));
  /** @type {{ ref: string | null, manifest: Manifest | null, note: string }} */
  let base;
  try { base = loadBaseManifest(env); } catch (error) {
    base = { ref: null, manifest: null, note: 'baseline unavailable' };
    errors.push(`downgrade baseline: ${error instanceof Error ? error.message : String(error)}`);
  }
  errors.push(...checkDowngrades(base.manifest, manifest, points));
  const alerts = JSON.parse(read(alertsPath));
  errors.push(...checkAlertProducers(alerts, manifest));
  const receiver = await startReceiver();
  try {
    const results = await verifyCovered(manifest, { env: { OTEL_EXPORTER_OTLP_ENDPOINT: receiver.endpoint }, received: receiver.received });
    errors.push(...results.filter(r => !r.ok).map(r => `${r.id}: ${r.error}`));
  } finally { await receiver.close(); }
  const covered = manifest.entries.filter(e => e.status === 'covered').length;
  const exempt = manifest.entries.filter(e => e.status === 'exempt').length;
  return { covered, exempt, total: manifest.entries.length, enumerated: points.length, baseRef: base.ref, baseNote: base.note, errors, points, manifest };
}

/** @param {string[]} argv */
async function main(argv) {
  if (argv.includes('--skeleton')) {
    const manifest = JSON.parse(read(manifestPath));
    const known = new Set(manifest.entries.map(e => e.id));
    const missing = enumerateAll().filter(p => !known.has(p.id))
      .map(p => ({ ...p, status: 'pending', reason: 'TODO: describe why this point emits no signal yet' }));
    process.stdout.write(`${JSON.stringify(missing, null, 2)}\n`);
    return;
  }
  const result = await run();
  const byComponent = new Map();
  for (const e of result.manifest.entries) {
    const c = byComponent.get(e.component) ?? { covered: 0, total: 0, exempt: 0 };
    if (e.status === 'exempt') { c.exempt++; }
    else { c.total++; if (e.status === 'covered') c.covered++; }
    byComponent.set(e.component, c);
  }
  for (const [name, c] of [...byComponent].sort()) {
    const suffix = c.exempt ? ` (${c.exempt} exempt)` : '';
    process.stdout.write(`${name.padEnd(22)} ${c.covered}/${c.total}${suffix}\n`);
  }
  process.stdout.write(`downgrade baseline: ${result.baseNote}\n`);
  const activeTotal = result.total - result.exempt;
  const percent = activeTotal ? (100 * result.covered / activeTotal).toFixed(2) : '0.00';
  const exemptNote = result.exempt ? `, ${result.exempt} exempt` : '';
  process.stdout.write(`monitoring coverage: ${result.covered}/${activeTotal} covered (${percent}%${exemptNote})\n`);
  for (const e of result.errors) process.stderr.write(`FAIL ${e}\n`);
  if (result.errors.length) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(error => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
}
