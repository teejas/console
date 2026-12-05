import { z } from 'zod';

export const ORCH_TRANSPORTS = ['hc', 'auto', 'socket'] as const;

export interface SettingRange {
  readonly min: number;
  readonly max: number;
  readonly step?: number;
}

const RAW_RANGES = {
  presendMs: [2000, 20000], sendMs: [5000, 60000], ackWaitMs: [5000, 60000],
  settleMs: [500, 10000], stabilityGapMs: [300, 5000], requestTimeoutMs: [15000, 180000],
  answerTimeoutMs: [30000, 600000], pendingTtlMs: [60000, 3600000], transcriptWindowMs: [120000, 1800000],
  transcriptCapChars: [1000, 20000],
  voiceAnswerWindowMs: [5000, 75000],
  idleCloseMs: [30000, 1800000],
  userHoldOffMs: [300, 5000], pttUserHoldOffMs: [100, 3000], assistantHoldOffMs: [200, 3000],
  userRmsThreshold: [0.001, 0.5, 0.001], assistantRmsThreshold: [0.001, 0.5, 0.001],
} as const;

export type NumericSettingKey = keyof typeof RAW_RANGES;

export const SETTINGS_RANGES: Readonly<Record<NumericSettingKey, SettingRange>> = Object.freeze(
  Object.fromEntries(
    Object.entries(RAW_RANGES).map(([key, tuple]) => {
      const [min, max, step] = tuple;
      return [key, Object.freeze(step === undefined ? { min, max } : { min, max, step })];
    }),
  ) as Record<NumericSettingKey, SettingRange>,
);

const isFloatRange = (range: SettingRange): boolean => range.step !== undefined && !Number.isInteger(range.step);

const numericMessage = (range: SettingRange): string => (isFloatRange(range)
  ? `Use a number from ${range.min} to ${range.max}.`
  : `Use a whole number from ${range.min} to ${range.max}.`);

function numericSettingSchema(key: NumericSettingKey): z.ZodNumber {
  const range = SETTINGS_RANGES[key];
  const message = numericMessage(range);
  const base = isFloatRange(range)
    ? z.number({ error: message })
    : z.number({ error: message }).int({ error: message });
  return base.min(range.min, { error: message }).max(range.max, { error: message });
}

export const OrchTransportSchema = z.enum(ORCH_TRANSPORTS, { error: 'Use hc, auto, or socket.' });
export type OrchTransport = z.infer<typeof OrchTransportSchema>;

const voiceSettingsFields = {
  alertNoticesEnabled: z.boolean({ error: 'Use true or false.' }),
  voiceAnswersEnabled: z.boolean({ error: 'Use true or false.' }),
  voiceAnswerWindowMs: numericSettingSchema('voiceAnswerWindowMs'),
  idleCloseMs: z.union([z.literal(0), numericSettingSchema('idleCloseMs')]),
  orchTransport: OrchTransportSchema,
  presendMs: numericSettingSchema('presendMs'),
  sendMs: numericSettingSchema('sendMs'),
  ackWaitMs: numericSettingSchema('ackWaitMs'),
  settleMs: numericSettingSchema('settleMs'),
  stabilityGapMs: numericSettingSchema('stabilityGapMs'),
  requestTimeoutMs: numericSettingSchema('requestTimeoutMs'),
  answerTimeoutMs: numericSettingSchema('answerTimeoutMs'),
  pendingTtlMs: numericSettingSchema('pendingTtlMs'),
  transcriptWindowMs: numericSettingSchema('transcriptWindowMs'),
  transcriptCapChars: numericSettingSchema('transcriptCapChars'),
  userHoldOffMs: numericSettingSchema('userHoldOffMs'),
  pttUserHoldOffMs: numericSettingSchema('pttUserHoldOffMs'),
  assistantHoldOffMs: numericSettingSchema('assistantHoldOffMs'),
  userRmsThreshold: numericSettingSchema('userRmsThreshold'),
  assistantRmsThreshold: numericSettingSchema('assistantRmsThreshold'),
};

export const VoiceSettingsSchema = z.strictObject(voiceSettingsFields).superRefine((values, ctx) => {
  if (values.presendMs + values.sendMs + values.ackWaitMs >= values.requestTimeoutMs) {
    ctx.addIssue({
      code: 'custom',
      path: ['requestTimeoutMs'],
      message: 'Must exceed presendMs + sendMs + ackWaitMs.',
    });
  }
});

export const VoiceSettingsPatchSchema = z.strictObject(voiceSettingsFields).partial();

export type VoiceSettingsValues = z.infer<typeof VoiceSettingsSchema>;
export type VoiceSettingsPatch = z.infer<typeof VoiceSettingsPatchSchema>;

export const DEFAULT_SETTINGS: Readonly<VoiceSettingsValues> = Object.freeze({
  alertNoticesEnabled: true,
  voiceAnswersEnabled: false, voiceAnswerWindowMs: 75000, idleCloseMs: 600000,
  orchTransport: 'hc', presendMs: 5000, sendMs: 15000, ackWaitMs: 15000, settleMs: 2000, stabilityGapMs: 1000,
  requestTimeoutMs: 45000, answerTimeoutMs: 120000, pendingTtlMs: 900000, transcriptWindowMs: 600000, transcriptCapChars: 4000,
  userHoldOffMs: 1500, pttUserHoldOffMs: 500, assistantHoldOffMs: 800,
  userRmsThreshold: 0.015, assistantRmsThreshold: 0.008,
});

export class SettingsValidationError extends Error {
  errors: Record<string, string>;
  constructor(errors: Record<string, string>) { super('Invalid voice settings'); this.errors = errors; }
}

function mapSettingsIssues(issues: readonly z.core.$ZodIssue[]): Record<string, string> {
  const errors: Record<string, string> = Object.create(null);
  for (const issue of issues) {
    if (issue.code === 'unrecognized_keys') {
      for (const key of issue.keys) errors[key] = 'Unknown setting.';
    } else if (issue.path.length === 0) {
      errors.settings = 'Expected an object of settings.';
    } else {
      errors[String(issue.path[0])] = issue.message;
    }
  }
  return errors;
}

export function validateSettings(patch: unknown, previous: Readonly<VoiceSettingsValues> = DEFAULT_SETTINGS): Readonly<VoiceSettingsValues> {
  const candidate = patch && typeof patch === 'object' && !Array.isArray(patch)
    ? { ...previous, ...patch }
    : patch;
  const parsed = VoiceSettingsSchema.safeParse(candidate);
  if (!parsed.success) throw new SettingsValidationError(mapSettingsIssues(parsed.error.issues));
  return Object.freeze(parsed.data);
}
