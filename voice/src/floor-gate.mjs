import { DEFAULT_SETTINGS } from './settings-schema.mjs';

const base64Pattern = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * Compute normalized PCM16LE RMS in [0, 1] from a base64 audio frame.
 * Malformed or empty inputs fail safe to 0. Retains no audio bytes.
 * @param {unknown} base64
 * @returns {number}
 */
export function pcm16Rms(base64) {
  if (typeof base64 !== 'string' || base64.length < 4 || base64.length % 4 !== 0 || !base64Pattern.test(base64)) {
    return 0;
  }
  const buffer = Buffer.from(base64, 'base64');
  const samples = Math.floor(buffer.length / 2);
  if (!samples) return 0;
  let sumSq = 0;
  for (let i = 0; i < samples * 2; i += 2) {
    const normalized = buffer.readInt16LE(i) / 32768;
    sumSq += normalized * normalized;
  }
  return Math.sqrt(sumSq / samples);
}

/**
 * Server-side conversational floor detector.
 * Tracks user and assistant speech via audio RMS, transcript deltas,
 * mute state, and pending delegations to compute safe idle windows.
 */
export class FloorGate {
  /**
   * @param {{
   *   now?: () => number,
   *   hasPendingDelegation?: () => boolean,
   *   userHoldOffMs?: number,
   *   pttUserHoldOffMs?: number,
   *   assistantHoldOffMs?: number,
   *   userRmsThreshold?: number,
   *   assistantRmsThreshold?: number,
   *   audioHangMs?: number,
   * }} [options]
   */
  constructor({
    now = Date.now,
    hasPendingDelegation = () => false,
    userHoldOffMs = DEFAULT_SETTINGS.userHoldOffMs,
    pttUserHoldOffMs = DEFAULT_SETTINGS.pttUserHoldOffMs,
    assistantHoldOffMs = DEFAULT_SETTINGS.assistantHoldOffMs,
    userRmsThreshold = DEFAULT_SETTINGS.userRmsThreshold,
    assistantRmsThreshold = DEFAULT_SETTINGS.assistantRmsThreshold,
    audioHangMs = 200,
  } = {}) {
    this.now = now;
    this.hasPendingDelegation = hasPendingDelegation;
    this.userHoldOffMs = userHoldOffMs;
    this.pttUserHoldOffMs = pttUserHoldOffMs;
    this.assistantHoldOffMs = assistantHoldOffMs;
    this.userRmsThreshold = userRmsThreshold;
    this.assistantRmsThreshold = assistantRmsThreshold;
    this.audioHangMs = audioHangMs;
    this.inputMuted = false;
    this.mutedAtMs = -Infinity;
    this.lastUserActivityMs = -Infinity;
    this.lastAssistantActivityMs = -Infinity;
    this.lastUserActivitySource = 'user_audio';
    this.lastAssistantActivitySource = 'assistant_audio';
    this.userAudioActive = false;
    this.assistantAudioActive = false;
    this.userHangUntilMs = -Infinity;
    this.assistantHangUntilMs = -Infinity;
  }

  /** @param {Record<string, unknown>} [settings] */
  updateConfig(settings = {}) {
    for (const key of ['userHoldOffMs', 'pttUserHoldOffMs', 'assistantHoldOffMs', 'userRmsThreshold', 'assistantRmsThreshold']) {
      if (typeof settings[key] === 'number' && Number.isFinite(settings[key])) {
        this[key] = settings[key];
      }
    }
  }

  /**
   * @param {{ role?: 'user' | 'assistant', active?: boolean, rms?: number }} [sample]
   * @returns {{ role: 'user' | 'assistant' | null, active: boolean, changed: boolean }}
   */
  onAudioActivity({ role, active, rms } = {}) {
    if (role !== 'user' && role !== 'assistant') return { role: null, active: false, changed: false };
    // Reflected input_audio.append is pre-mute on GPT-Live; ignore user energy while muted.
    if (role === 'user' && this.inputMuted) return { role, active: false, changed: false };
    const t = this.now();
    if (typeof rms === 'number' && Number.isFinite(rms)) {
      const threshold = role === 'user' ? this.userRmsThreshold : this.assistantRmsThreshold;
      if (rms >= threshold) {
        if (role === 'user') {
          this.userAudioActive = false;
          this.lastUserActivityMs = t;
          this.lastUserActivitySource = 'user_audio';
          this.userHangUntilMs = t + this.audioHangMs;
        } else {
          this.assistantAudioActive = false;
          this.lastAssistantActivityMs = t;
          this.lastAssistantActivitySource = 'assistant_audio';
          this.assistantHangUntilMs = t + this.audioHangMs;
        }
        return { role, active: true, changed: true };
      }
      const hanging = t < (role === 'user' ? this.userHangUntilMs : this.assistantHangUntilMs);
      return { role, active: hanging, changed: false };
    }
    if (typeof active === 'boolean') {
      if (role === 'user') {
        const prev = this.userAudioActive;
        this.userAudioActive = active;
        this.lastUserActivityMs = t;
        this.lastUserActivitySource = 'user_audio';
        if (!active) this.userHangUntilMs = -Infinity;
        return { role, active, changed: prev !== active || active };
      }
      const prev = this.assistantAudioActive;
      this.assistantAudioActive = active;
      this.lastAssistantActivityMs = t;
      this.lastAssistantActivitySource = 'assistant_audio';
      if (!active) this.assistantHangUntilMs = -Infinity;
      return { role, active, changed: prev !== active || active };
    }
    return { role, active: false, changed: false };
  }

  /**
   * @param {{ role?: 'user' | 'assistant', text?: string }} [delta]
   * @returns {boolean}
   */
  onTranscript({ role, text } = {}) {
    if (typeof text !== 'string' || !text.trim()) return false;
    const t = this.now();
    if (role === 'user') { this.lastUserActivityMs = t; this.lastUserActivitySource = 'user_transcript'; return true; }
    if (role === 'assistant') { this.lastAssistantActivityMs = t; this.lastAssistantActivitySource = 'assistant_transcript'; return true; }
    return false;
  }

  /** @param {number} [t] */
  noteAssistantActivity(t = this.now()) {
    this.lastAssistantActivityMs = Math.max(this.lastAssistantActivityMs, t);
    this.lastAssistantActivitySource = 'assistant_transcript';
  }

  /** @param {boolean} muted */
  onMuteChange(muted) {
    const next = Boolean(muted);
    const prev = this.inputMuted;
    this.inputMuted = next;
    if (!prev && next) {
      const t = this.now();
      this.mutedAtMs = t;
      if (this.userAudioActive || t < this.userHangUntilMs) {
        this.lastUserActivityMs = Math.max(this.lastUserActivityMs, t);
      }
      this.userAudioActive = false;
      this.userHangUntilMs = -Infinity;
    }
  }

  /** @param {number} [t] */
  isUserSpeaking(t = this.now()) {
    return !this.inputMuted && (this.userAudioActive || t < this.userHangUntilMs);
  }

  /** @param {number} [t] */
  isAssistantSpeaking(t = this.now()) {
    return this.assistantAudioActive || t < this.assistantHangUntilMs;
  }

  /** The blocker with the longest remaining hold-off; ties prefer the user. @param {number} [t] */
  blockReason(t = this.now()) {
    if (this.hasPendingDelegation()) return 'pending_delegation';
    const userHoldOff = this.inputMuted ? this.pttUserHoldOffMs : this.userHoldOffMs;
    const userWait = this.userAudioActive ? Infinity
      : Math.max(0, this.lastUserActivityMs + userHoldOff - t, this.userHangUntilMs - t);
    const assistantWait = this.assistantAudioActive ? Infinity
      : Math.max(0, this.lastAssistantActivityMs + this.assistantHoldOffMs - t, this.assistantHangUntilMs - t);
    if (userWait === 0 && assistantWait === 0) return 'idle';
    if (userWait >= assistantWait) return this.userAudioActive || this.userHangUntilMs > this.lastUserActivityMs + userHoldOff
      ? 'user_audio' : this.lastUserActivitySource;
    return this.assistantAudioActive || this.assistantHangUntilMs > this.lastAssistantActivityMs + this.assistantHoldOffMs
      ? 'assistant_audio' : this.lastAssistantActivitySource;
  }

  /** @param {number} [t] */
  msUntilIdle(t = this.now()) {
    if (this.hasPendingDelegation()) return Infinity;
    const userHoldOff = this.inputMuted ? this.pttUserHoldOffMs : this.userHoldOffMs;
    const userWait = this.userAudioActive
      ? Infinity
      : Math.max(0, (this.lastUserActivityMs + userHoldOff) - t, this.userHangUntilMs - t);
    const assistantWait = this.assistantAudioActive
      ? Infinity
      : Math.max(0, (this.lastAssistantActivityMs + this.assistantHoldOffMs) - t, this.assistantHangUntilMs - t);
    return Math.max(userWait, assistantWait);
  }

  /** @param {number} [t] */
  isIdle(t = this.now()) {
    return this.msUntilIdle(t) === 0;
  }
}
