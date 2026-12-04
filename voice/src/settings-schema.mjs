export const ORCH_TRANSPORTS = ['hc', 'auto', 'socket'];
export const SETTINGS_RANGES = Object.freeze(Object.fromEntries(Object.entries({
  presendMs: [2000, 20000], sendMs: [5000, 60000], ackWaitMs: [5000, 60000],
  settleMs: [500, 10000], stabilityGapMs: [300, 5000], requestTimeoutMs: [15000, 180000],
  answerTimeoutMs: [30000, 600000], pendingTtlMs: [60000, 3600000], transcriptWindowMs: [120000, 1800000],
  transcriptCapChars: [1000, 20000],
  voiceAnswerWindowMs: [5000, 75000],
  userHoldOffMs: [300, 5000], pttUserHoldOffMs: [100, 3000], assistantHoldOffMs: [200, 3000],
  userRmsThreshold: [0.001, 0.5, 0.001], assistantRmsThreshold: [0.001, 0.5, 0.001],
}).map(([key, [min, max, step]]) => [key, Object.freeze(step === undefined ? { min, max } : { min, max, step })])));

export const DEFAULT_SETTINGS = Object.freeze({
  voiceAnswersEnabled: false, voiceAnswerWindowMs: 75000,
  orchTransport: 'hc', presendMs: 5000, sendMs: 15000, ackWaitMs: 15000, settleMs: 2000, stabilityGapMs: 1000,
  requestTimeoutMs: 45000, answerTimeoutMs: 120000, pendingTtlMs: 900000, transcriptWindowMs: 600000, transcriptCapChars: 4000,
  userHoldOffMs: 1500, pttUserHoldOffMs: 500, assistantHoldOffMs: 800,
  userRmsThreshold: 0.015, assistantRmsThreshold: 0.008,
});

export class SettingsValidationError extends Error {
  constructor(errors) { super('Invalid voice settings'); this.errors = errors; }
}

// Reject the entire edit, including out-of-range values, without coercing input.
export function validateSettings(patch, previous = DEFAULT_SETTINGS) {
  const errors = Object.create(null);
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new SettingsValidationError({ settings: 'Expected an object of settings.' });
  }
  for (const [key, value] of Object.entries(patch)) {
    if (key === 'voiceAnswersEnabled') {
      if (typeof value !== 'boolean') errors[key] = 'Use true or false.';
    } else if (key === 'orchTransport') {
      if (!ORCH_TRANSPORTS.includes(value)) errors[key] = 'Use hc, auto, or socket.';
    } else if (!Object.hasOwn(SETTINGS_RANGES, key)) errors[key] = 'Unknown setting.';
    else {
      const range = SETTINGS_RANGES[key];
      const isFloat = range.step !== undefined && !Number.isInteger(range.step);
      const valid = typeof value === 'number' && Number.isFinite(value) && value >= range.min && value <= range.max
        && (isFloat || Number.isInteger(value));
      if (!valid) {
        errors[key] = isFloat
          ? `Use a number from ${range.min} to ${range.max}.`
          : `Use a whole number from ${range.min} to ${range.max}.`;
      }
    }
  }
  const values = { ...previous, ...patch };
  if (values.presendMs + values.sendMs + values.ackWaitMs >= values.requestTimeoutMs) {
    errors.requestTimeoutMs = 'Must exceed presendMs + sendMs + ackWaitMs.';
  }
  if (Object.keys(errors).length) throw new SettingsValidationError(errors);
  return Object.freeze(values);
}
