import type { VoiceBridge } from './bridge.ts';
import type { InboxEntry } from './inbox.ts';

export interface ActivityBridge {
  closed: boolean;
  floor: Pick<VoiceBridge['floor'], 'blockReason' | 'isUserSpeaking' | 'isAssistantSpeaking'>;
  replyOutbox: { kind: string; queuedAtMs: number }[];
  drainingReply: { queuedAtMs: number; emittedAtMs?: number | null } | null;
  inFlight: { startedAtMs: number } | null;
  pending: { createdAt: number } | null;
  followUps: unknown[];
}
type ActivityEntry = Pick<InboxEntry, 'id' | 'state'> & { updates?: unknown[] };

export function sessionActivity(bridge: ActivityBridge | null | undefined, entries: ActivityEntry[], sentAtMs: Map<string, number>, now: number) {
  const empty = { phase: 'closed', elapsedMs: 0, floorState: 'idle', activeEscalations: 0 };
  if (!bridge || bridge.closed) return empty;
  const floorState = bridge.floor.blockReason(now);
  const active = entries.filter(entry => sentAtMs.has(entry.id) && ['acked', 'answered'].includes(entry.state) && !entry.updates?.length);
  const base = { floorState, activeEscalations: active.length };
  const age = (at: number | null | undefined) => typeof at === 'number' && Number.isFinite(at) ? Math.max(0, now - at) : 0;
  const replies = bridge.replyOutbox.filter(item => item.kind === 'reply');
  const queuedAt = replies.length ? Math.min(...replies.map(item => item.queuedAtMs)) : bridge.drainingReply?.queuedAtMs;
  if (replies.length && floorState !== 'idle') return { ...base, phase: 'waiting_for_pause', elapsedMs: age(queuedAt) };
  if (bridge.floor.isUserSpeaking(now)) return { ...base, phase: 'listening', elapsedMs: 0 };
  if (bridge.floor.isAssistantSpeaking(now)) return { ...base, phase: 'speaking', elapsedMs: age(bridge.drainingReply?.emittedAtMs) };
  if (bridge.drainingReply) return { ...base, phase: 'reply_ready', elapsedMs: age(queuedAt) };
  if (bridge.inFlight || bridge.pending || bridge.followUps.length) {
    return { ...base, phase: 'thinking', elapsedMs: age(bridge.inFlight?.startedAtMs ?? bridge.pending?.createdAt) };
  }
  if (active.length) return { ...base, phase: 'escalated', elapsedMs: age(Math.min(...active.map(entry => sentAtMs.get(entry.id)!))) };
  if (replies.length) return { ...base, phase: 'reply_ready', elapsedMs: age(queuedAt) };
  return { ...base, phase: 'listening', elapsedMs: 0 };
}
