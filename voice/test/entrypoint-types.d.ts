import type { HcDiagnostics, TransportRequest } from '../src/orchestrator-transport.ts';
export interface RecordedEvent {
  event?: string;
  content?: string;
  hc?: HcDiagnostics;
  requestId?: string;
  status?: string;
  reason?: string;
  [key: string]: unknown;
}
export interface MockTimer {
  fn: () => void;
  ms: number;
}
export type StoredRequest = Parameters<import('../src/inbox.mjs').VoiceInbox['create']>[0];
