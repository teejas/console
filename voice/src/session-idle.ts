import type { VoiceSettingsValues } from './settings-schema.ts';

type FloorActivity = { lastUserActivityMs: number; lastAssistantActivityMs: number };
type IdleSettings = Pick<VoiceSettingsValues, 'idleCloseMs' | 'userHoldOffMs' | 'pttUserHoldOffMs'>;
type Timer = ReturnType<typeof setTimeout>;

export class SessionIdleTimer {
  private timer: Timer | null = null;
  private stopped = false;
  private readonly options;

  constructor({ startedAtMs, inputMode, getFloor, getActivity, getSettings, onIdle, onCheck = () => {},
    now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout }: {
    startedAtMs: number;
    inputMode: string;
    getFloor: () => FloorActivity;
    getActivity: () => { phase: string };
    getSettings: () => IdleSettings;
    onIdle: (idleCloseMs: number) => void;
    onCheck?: () => void;
    now?: () => number;
    setTimer?: typeof setTimeout;
    clearTimer?: typeof clearTimeout;
  }) {
    this.options = { startedAtMs, inputMode, getFloor, getActivity, getSettings, onIdle, onCheck, now, setTimer, clearTimer };
    this.schedule(1000);
  }

  private schedule(ms: number): void {
    this.timer = this.options.setTimer(() => this.check(), ms);
    this.timer.unref?.();
  }

  private check(): void {
    this.timer = null;
    if (this.stopped) return;
    const { startedAtMs, inputMode, getFloor, getActivity, getSettings, onIdle, onCheck, now } = this.options;
    onCheck();
    const t = now(), settings = getSettings(), floor = getFloor();
    const lastFloorActivityMs = Math.max(floor.lastUserActivityMs, floor.lastAssistantActivityMs);
    const lastActivityMs = Math.max(startedAtMs, lastFloorActivityMs);
    const remaining = settings.idleCloseMs - (t - lastActivityMs);
    if (settings.idleCloseMs > 0 && remaining <= 0) {
      const { phase } = getActivity();
      const holdOffMs = inputMode === 'ptt' ? settings.pttUserHoldOffMs : settings.userHoldOffMs;
      const blocked = ['thinking', 'reply_ready', 'waiting_for_pause', 'speaking'].includes(phase)
        || (phase === 'listening' && t - lastFloorActivityMs < holdOffMs);
      if (!blocked) {
        this.stopped = true;
        onIdle(settings.idleCloseMs);
        return;
      }
    }
    this.schedule(settings.idleCloseMs > 0 && remaining > 0 ? Math.min(1000, remaining) : 1000);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== null) this.options.clearTimer(this.timer);
    this.timer = null;
  }
}

export class SessionUsage {
  private readonly startedAtMs: number;
  private readonly getFloor: () => FloorActivity | null;
  private readonly now: () => number;
  private sampledAtMs: number;
  private lastFloorActivityMs: number;
  private endedAtMs: number | null = null;
  private usageSeconds: number | null = null;
  private latchedMs = 0;
  private standbyMs = 0;
  private idleMs = 0;
  private paused = false;
  private requestedLatched = false;
  muted = false;
  latched = false;

  constructor({ startedAtMs, getFloor, now = Date.now }: {
    startedAtMs: number; getFloor: () => FloorActivity | null; now?: () => number;
  }) {
    this.startedAtMs = startedAtMs;
    this.sampledAtMs = startedAtMs;
    this.lastFloorActivityMs = startedAtMs;
    this.getFloor = getFloor;
    this.now = now;
  }

  sample(): void {
    const t = Math.max(this.sampledAtMs, this.endedAtMs ?? this.now());
    const floor = this.getFloor();
    const latest = Math.min(t, Math.max(this.lastFloorActivityMs,
      floor?.lastUserActivityMs ?? -Infinity, floor?.lastAssistantActivityMs ?? -Infinity));
    const beforeActivity = Math.min(t, Math.max(this.sampledAtMs, latest));
    this.idleMs += Math.max(0, beforeActivity - Math.max(this.sampledAtMs, this.lastFloorActivityMs + 10000));
    this.idleMs += Math.max(0, t - Math.max(beforeActivity, latest + 10000));
    const elapsed = t - this.sampledAtMs;
    if (this.latched) this.latchedMs += elapsed;
    if (this.paused) this.standbyMs += elapsed;
    this.sampledAtMs = t;
    this.lastFloorActivityMs = latest;
  }

  setPaused(paused: boolean): void {
    this.sample();
    this.paused = paused;
  }

  setMuted(muted: boolean): void {
    this.sample();
    this.muted = muted;
    this.latched = !muted && this.requestedLatched;
  }

  setLatched(latched: boolean): void {
    this.sample();
    this.requestedLatched = latched;
    this.latched = !this.muted && latched;
  }

  setUsageSeconds(seconds: unknown): void {
    if (typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0) this.usageSeconds = seconds;
  }

  finish(): void {
    this.sample();
    this.endedAtMs ??= this.sampledAtMs;
  }

  snapshot(): { usage_seconds: number; latched_seconds: number; standby_seconds: number; idle_seconds: number } {
    this.sample();
    const usageSeconds = this.usageSeconds ?? (this.sampledAtMs - this.startedAtMs) / 1000;
    return { usage_seconds: usageSeconds, latched_seconds: this.latchedMs / 1000,
      standby_seconds: Math.min(usageSeconds, this.standbyMs / 1000), idle_seconds: Math.min(usageSeconds, this.idleMs / 1000) };
  }
}
