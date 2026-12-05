import { z } from 'zod';
import { containsSecret } from './secret-redaction.mjs';

const progressKey = /^prog-(v-[A-Za-z0-9_-]+)-[1-3]$/;
const PROGRESS_COOLDOWN_MS = 12_000;

export const noticeSchema = z.object({
  text: z.string().trim().min(1).max(300).refine(value => !/[\x00-\x1f\x7f]/.test(value)),
  priority: z.enum(['urgent', 'normal']),
  key: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/)
    .refine(value => !containsSecret(value) && !/^(?:orch|orchestrator)[_.:-]blocked(?:[_.:-]|$)/i.test(value)),
}).strict().refine(notice => !notice.key.startsWith('prog-')
  || (progressKey.test(notice.key) && notice.priority === 'normal'));

// Ephemeral, bounded admission state. No notice text is persisted or exported.
export class VoiceNotices {
  constructor({ getSession, now = Date.now, telemetry, isEscalationActive = (_id) => false }) {
    this.getSession = getSession; this.now = now; this.telemetry = telemetry;
    this.keys = new Map(); this.accepted = [];
    this.isEscalationActive = isEscalationActive; this.progress = new Map(); this.progressSessionId = null;
  }
  route(notice) {
    const ts = this.now(), session = this.getSession();
    const finish = (status, outcome, retryAfterSeconds = null) => {
      this.telemetry?.log('voice.notice', { 'notice.key': notice.key, 'notice.priority': notice.priority, 'notice.outcome': outcome });
      return { status, ...(retryAfterSeconds === null ? {} : { retryAfterSeconds }), body: { ok: status === 200, outcome, ...(status === 409 ? { error: 'no_session' } : {}) } };
    };
    if (!session?.started || session.closing || session.ended || !session.bridge || session.bridge.closed) return finish(409, 'no_session');
    if (this.progressSessionId !== session.id) { this.progress.clear(); this.progressSessionId = session.id; }
    const progressId = notice.key.startsWith('prog-') ? notice.key.match(progressKey)?.[1] : null;
    if (notice.key.startsWith('prog-') && (!progressId || notice.priority !== 'normal')) return finish(400, 'invalid_progress');
    if (progressId && !this.isEscalationActive(progressId)) return finish(400, 'inactive_escalation');
    for (const [key, at] of this.keys) if (ts - at >= 120_000) this.keys.delete(key);
    this.accepted = this.accepted.filter(at => ts - at < 60_000);
    if (this.keys.has(notice.key)) return finish(200, 'duplicate');
    const prior = progressId ? this.progress.get(progressId) : null;
    if (progressId && ((prior?.count ?? 0) >= 3 || (!prior && this.progress.size >= 1000))) return finish(429, 'progress_limited');
    if (prior && ts - prior.atMs < PROGRESS_COOLDOWN_MS) {
      return finish(429, 'progress_cooldown', Math.ceil((PROGRESS_COOLDOWN_MS - (ts - prior.atMs)) / 1000));
    }
    if (this.accepted.length >= 6) return finish(429, 'rate_limited');
    if (!session.bridge.enqueueNotice({ key: progressId ? `progress:${progressId}` : `external:${notice.key}`,
      content: notice.text, priority: notice.priority,
      ...(progressId ? { requestId: progressId, progress: true, staleMs: PROGRESS_COOLDOWN_MS } : {}) })) return finish(409, 'no_session');
    if (progressId) this.progress.set(progressId, { count: (prior?.count ?? 0) + 1, atMs: ts });
    this.keys.set(notice.key, ts); this.accepted.push(ts);
    return finish(200, 'queued');
  }
  complete(requestId) {
    this.progress.delete(requestId);
    this.getSession()?.bridge?.dropNoticesForRequest(requestId);
  }
}
