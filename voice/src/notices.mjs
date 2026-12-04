import { z } from 'zod';
import { containsSecret } from './secret-redaction.mjs';

export const noticeSchema = z.object({
  text: z.string().trim().min(1).max(300).refine(value => !/[\x00-\x1f\x7f]/.test(value)),
  priority: z.enum(['urgent', 'normal']),
  key: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/)
    .refine(value => !containsSecret(value) && !/^(?:orch|orchestrator)[_.:-]blocked(?:[_.:-]|$)/i.test(value)),
}).strict();

// Ephemeral, bounded admission state. No notice text is persisted or exported.
export class VoiceNotices {
  constructor({ getSession, now = Date.now, telemetry }) {
    this.getSession = getSession; this.now = now; this.telemetry = telemetry;
    this.keys = new Map(); this.accepted = [];
  }
  route(notice) {
    const ts = this.now(), session = this.getSession();
    const finish = (status, outcome) => {
      this.telemetry?.log('voice.notice', { 'notice.key': notice.key, 'notice.priority': notice.priority, 'notice.outcome': outcome });
      return { status, body: { ok: status === 200, outcome, ...(status === 409 ? { error: 'no_session' } : {}) } };
    };
    if (!session?.started || session.closing || session.ended || !session.bridge || session.bridge.closed) return finish(409, 'no_session');
    for (const [key, at] of this.keys) if (ts - at >= 120_000) this.keys.delete(key);
    this.accepted = this.accepted.filter(at => ts - at < 60_000);
    if (this.keys.has(notice.key)) return finish(200, 'duplicate');
    if (this.accepted.length >= 6) return finish(429, 'rate_limited');
    if (!session.bridge.enqueueNotice({ key: `external:${notice.key}`, content: notice.text, priority: notice.priority })) return finish(409, 'no_session');
    this.keys.set(notice.key, ts); this.accepted.push(ts);
    return finish(200, 'queued');
  }
}
