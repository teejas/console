import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, chmodSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { DEFAULT_SETTINGS, ORCH_TRANSPORTS, SETTINGS_RANGES, SettingsValidationError, validateSettings } from '../src/settings-schema.ts';
import type { NumericSettingKey, VoiceSettingsValues } from '../src/settings-schema.ts';
import type { SettingsLogEntry } from '../src/settings.ts';
import { VoiceSettings } from '../src/settings.ts';

function fixture(t: TestContext, initial?: string, options: { pollIntervalMs?: number } = { pollIntervalMs: 20 }) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'voice-settings-'));
  const file = path.join(dir, 'settings.json'), logs: SettingsLogEntry[] = [];
  if (initial !== undefined) writeFileSync(file, initial, { mode: 0o600 });
  const settings = new VoiceSettings({ file, log: entry => logs.push(entry), debounceMs: 10, ...options });
  t.after(() => { settings.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, file, logs, settings };
}
async function until(predicate: () => boolean, timeoutMs = 10_000) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (predicate()) return;
    await pause(Math.min(20, Math.max(0, deadline - performance.now())));
  }
  assert.ok(predicate(), 'Settings did not reload before the deadline');
}
function reloadAfter(settings: VoiceSettings, change: () => void) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { unsubscribe(); reject(new Error('Settings did not reload before the deadline')); }, 10_000);
    const unsubscribe = settings.subscribe(() => { clearTimeout(timer); unsubscribe(); resolve(); });
    change();
    settings.watcher!.emit('change', 'rename', path.basename(settings.file));
  });
}
function replace(file: string, values: unknown) {
  const next = `${file}.next`;
  writeFileSync(next, JSON.stringify(values), { mode: 0o600 }); renameSync(next, file);
}

test('missing file and missing keys use the approved defaults', t => {
  const f = fixture(t);
  const described = f.settings.describe();
  assert.deepEqual(described, { values: DEFAULT_SETTINGS, defaults: DEFAULT_SETTINGS, ranges: SETTINGS_RANGES });
  assert.deepEqual(f.settings.snapshot(), described.values);
  assert.equal(Object.isFrozen(f.settings.snapshot()), true);
  assert.equal(Object.isFrozen(DEFAULT_SETTINGS), true);
  assert.deepEqual(validateSettings({}), DEFAULT_SETTINGS);
  assert.deepEqual(DEFAULT_SETTINGS, { alertNoticesEnabled: true, idleCloseMs: 600000, voiceAnswersEnabled: false, voiceAnswerWindowMs: 75000, orchTransport: 'hc', presendMs: 5000, sendMs: 15000, ackWaitMs: 15000,
    settleMs: 2000, stabilityGapMs: 1000, requestTimeoutMs: 45000, answerTimeoutMs: 120000, pendingTtlMs: 900000,
    transcriptWindowMs: 600000, transcriptCapChars: 4000,
    userHoldOffMs: 1500, pttUserHoldOffMs: 500, assistantHoldOffMs: 800,
    userRmsThreshold: 0.015, assistantRmsThreshold: 0.008 });
  const expectedKeys = ['alertNoticesEnabled', 'voiceAnswersEnabled', 'orchTransport', ...Object.keys(SETTINGS_RANGES)].sort();
  assert.deepEqual(Object.keys(DEFAULT_SETTINGS).sort(), expectedKeys);
  assert.equal(typeof DEFAULT_SETTINGS.alertNoticesEnabled, 'boolean');
  assert.equal(typeof DEFAULT_SETTINGS.voiceAnswersEnabled, 'boolean');
  assert.ok(ORCH_TRANSPORTS.includes(DEFAULT_SETTINGS.orchTransport));
  for (const [key, range] of Object.entries(SETTINGS_RANGES)) {
    const value = DEFAULT_SETTINGS[key as NumericSettingKey];
    assert.equal(typeof value, 'number', `${key} default must be a number`);
    assert.ok(Number.isFinite(value), `${key} default must be finite`);
    assert.ok(value >= range.min && value <= range.max, `${key} default ${value} out of [${range.min}, ${range.max}]`);
    if (range.step === undefined || Number.isInteger(range.step)) {
      assert.equal(Number.isInteger(value), true, `${key} default must be an integer`);
    }
  }
  assert.ok(DEFAULT_SETTINGS.presendMs + DEFAULT_SETTINGS.sendMs + DEFAULT_SETTINGS.ackWaitMs < DEFAULT_SETTINGS.requestTimeoutMs);
  const partial = fixture(t, JSON.stringify({ settleMs: SETTINGS_RANGES.settleMs.max }));
  assert.deepEqual(partial.settings.snapshot(), { ...DEFAULT_SETTINGS, settleMs: SETTINGS_RANGES.settleMs.max });
});

test('every setting rejects invalid types, fractions and values outside its range', () => {
  for (const [key, range] of Object.entries(SETTINGS_RANGES)) {
    const { min, max } = range;
    const isFloat = range.step !== undefined && !Number.isInteger(range.step);
    const badValues = isFloat
      ? [min - 0.0001, max + 0.0001, String(min), null, true, NaN, Infinity, -Infinity]
      : [min - 1, max + 1, min + 0.5, String(min), null, true, NaN, Infinity];
    for (const value of badValues) {
      assert.throws(() => validateSettings({ [key]: value }), SettingsValidationError);
    }
    for (const value of [min, max, ...(isFloat ? [0.025] : [])]) {
      const base = { ...DEFAULT_SETTINGS, presendMs: 2000, sendMs: 5000, ackWaitMs: 5000, requestTimeoutMs: 180000 };
      assert.equal(validateSettings({ [key]: value }, base)[key as NumericSettingKey], value);
    }
  }
  for (const patch of [null, [], 3, { typo: 1 }, JSON.parse('{"__proto__":1}')]) {
    assert.throws(() => validateSettings(patch), SettingsValidationError);
  }
});

test('sum rule rejects equality and overflow, keeping all previous values and file bytes', t => {
  const f = fixture(t);
  f.settings.update({ settleMs: 3000 });
  const previous = f.settings.snapshot(), bytes = readFileSync(f.file, 'utf8');
  for (const requestTimeoutMs of [35000, 34000]) {
    assert.throws(() => f.settings.update({ requestTimeoutMs, settleMs: 4000 }), SettingsValidationError);
    assert.equal(f.settings.snapshot(), previous); assert.equal(readFileSync(f.file, 'utf8'), bytes);
  }
  assert.ok(f.logs.some(entry => entry.event === 'settings.rejected' && entry.errors!.requestTimeoutMs));
  assert.equal(f.settings.update({ requestTimeoutMs: 35001 }).values.requestTimeoutMs, 35001);
});

test('partial updates write atomically as 0600 and log old and new values once', t => {
  const f = fixture(t);
  f.settings.update({ settleMs: 3000 });
  f.settings.update({ transcriptCapChars: 5000 });
  assert.equal(statSync(f.file).mode & 0o777, 0o600); assert.equal(statSync(f.file).uid, process.getuid!());
  assert.deepEqual(JSON.parse(readFileSync(f.file, 'utf8')), { ...DEFAULT_SETTINGS, settleMs: 3000, transcriptCapChars: 5000 });
  assert.deepEqual(f.logs.filter(entry => entry.event === 'settings.changed').map(entry => entry.changes), [
    { settleMs: { old: 2000, new: 3000 } }, { transcriptCapChars: { old: 4000, new: 5000 } },
  ]);
});

test('debounced reload applies atomic saves and deletions from watcher notifications', async t => {
  const f = fixture(t);
  const first = f.settings.snapshot();
  await reloadAfter(f.settings, () => replace(f.file, { settleMs: 3000 }));
  assert.equal(f.settings.snapshot().settleMs, 3000);
  assert.equal(first.settleMs, 2000);
  await reloadAfter(f.settings, () => replace(f.file, { transcriptCapChars: 6000 }));
  assert.equal(f.settings.snapshot().transcriptCapChars, 6000);
  assert.equal(f.settings.snapshot().settleMs, 2000);
  await reloadAfter(f.settings, () => unlinkSync(f.file));
  assert.equal(f.settings.snapshot().transcriptCapChars, 4000);
  await reloadAfter(f.settings, () => replace(f.file, { settleMs: 4000 }));
  assert.equal(f.settings.snapshot().settleMs, 4000);
});

test('bad JSON, unsafe mode, symlinks and invalid settings retain defaults or the last valid snapshot', async t => {
  const f = fixture(t, '{bad json');
  assert.deepEqual(f.settings.snapshot(), DEFAULT_SETTINGS);
  replace(f.file, { settleMs: 3000 });
  await until(() => f.settings.snapshot().settleMs === 3000);
  const previous = f.settings.snapshot();
  for (const content of ['{bad json', '{"settleMs":0}', '{"requestTimeoutMs":35000}']) {
    writeFileSync(f.file, content); f.settings.reload(); assert.equal(f.settings.snapshot(), previous);
  }
  writeFileSync(f.file, '{"settleMs":4000}'); chmodSync(f.file, 0o644);
  f.settings.reload(); assert.equal(f.settings.snapshot(), previous);
  unlinkSync(f.file);
  const target = path.join(f.dir, 'target.json'); writeFileSync(target, '{"settleMs":4000}', { mode: 0o600 });
  symlinkSync(target, f.file); f.settings.reload(); assert.equal(f.settings.snapshot(), previous);
  assert.ok(f.logs.some(entry => entry.reason === 'invalid_json'));
  assert.ok(f.logs.some(entry => entry.reason === 'unsafe_or_unreadable_file'));
  assert.ok(!JSON.stringify(f.logs).includes(f.dir));
});

test('wrong mode or owner at startup falls back safely', t => {
  const f = fixture(t, '{"settleMs":3000}');
  chmodSync(f.file, 0o644);
  const unsafe = new VoiceSettings({ file: f.file }); t.after(() => unsafe.close());
  assert.deepEqual(unsafe.snapshot(), DEFAULT_SETTINGS);
  chmodSync(f.file, 0o600);
  const uid = process.getuid!(); t.mock.method(process as NodeJS.Process & { getuid: () => number }, 'getuid', () => uid + 1);
  const wrongOwner = new VoiceSettings({ file: f.file }); t.after(() => wrongOwner.close());
  assert.deepEqual(wrongOwner.snapshot(), DEFAULT_SETTINGS);
});

test('watcher discovers a settings directory created after startup', async t => {
  const f = fixture(t);
  const file = path.join(f.dir, 'later', 'settings.json');
  const settings = new VoiceSettings({ file, debounceMs: 10 }); t.after(() => settings.close());
  mkdirSync(path.dirname(file), { mode: 0o700 }); replace(file, { settleMs: 3000 });
  await until(() => settings.snapshot().settleMs === 3000);
});

test('answer timeout is independent of the transport sum rule', () => {
  assert.equal(validateSettings({ answerTimeoutMs: 30000 }).requestTimeoutMs, 45000);
  assert.equal(validateSettings({ answerTimeoutMs: 600000 }).answerTimeoutMs, 600000);
  assert.throws(() => validateSettings({ answerTimeoutMs: 600000, requestTimeoutMs: 35000 }), SettingsValidationError);
});

test('settings subscribers receive accepted reloads and API changes, never rejected files', async t => {
  const f = fixture(t), updates: Readonly<VoiceSettingsValues>[] = [];
  const unsubscribe = f.settings.subscribe(values => updates.push(values));
  await reloadAfter(f.settings, () => replace(f.file, { transcriptWindowMs: 900000 }));
  assert.equal(updates.length, 1);
  assert.equal(updates[0].transcriptWindowMs, 900000);
  replace(f.file, { transcriptWindowMs: 0 }); f.settings.reload();
  assert.equal(updates.length, 1);
  f.settings.update({ transcriptWindowMs: 120000 });
  assert.equal(updates.length, 2); assert.equal(updates[1].transcriptWindowMs, 120000);
  unsubscribe(); f.settings.update({ transcriptWindowMs: 600000 }); assert.equal(updates.length, 2);
});

test('voice answers require an explicit boolean and a bounded window', () => {
  assert.equal(validateSettings({ voiceAnswersEnabled: true }).voiceAnswersEnabled, true);
  for (const value of ['true', 1, null, {}]) assert.throws(() => validateSettings({ voiceAnswersEnabled: value }), SettingsValidationError);
});

test('alert notices can be disabled with a validated live setting', () => {
  assert.equal(validateSettings({ alertNoticesEnabled: false }).alertNoticesEnabled, false);
  assert.throws(() => validateSettings({ alertNoticesEnabled: 'false' }), SettingsValidationError);
});

test('idle close is disabled only by zero and otherwise accepts 30 seconds through 30 minutes', () => {
  assert.equal(DEFAULT_SETTINGS.idleCloseMs, 600000);
  for (const value of [0, 30000, 600000, 1800000]) assert.equal(validateSettings({ idleCloseMs: value }).idleCloseMs, value);
  for (const value of [-1, 1, 29999, 1800001, 30000.5, '0', null, true]) assert.throws(() => validateSettings({ idleCloseMs: value }), SettingsValidationError);
});

test('stat polling recovers a lost native notification after the default two seconds', t => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const f = fixture(t, undefined, {});
  f.settings.watcher!.close(); f.settings.watcher = null;
  replace(f.file, { settleMs: 3000 });
  t.mock.timers.tick(1999);
  assert.equal(f.settings.snapshot().settleMs, 2000);
  t.mock.timers.tick(1); t.mock.timers.tick(9);
  assert.equal(f.settings.snapshot().settleMs, 2000);
  t.mock.timers.tick(1);
  assert.equal(f.settings.snapshot().settleMs, 3000);
});


for (const first of ['native', 'poll']) {
  test(`${first} first coalesces native and polling notifications into one reload`, t => {
    t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
    const f = fixture(t), reload = t.mock.method(f.settings, 'reload');
    replace(f.file, { settleMs: 3000 });
    if (first === 'native') f.settings.watcher!.emit('change', 'rename', 'settings.json');
    t.mock.timers.tick(20);
    f.settings.watcher!.emit('change', 'rename', 'settings.json');
    t.mock.timers.tick(10); t.mock.timers.tick(40);
    assert.equal(f.settings.snapshot().settleMs, 3000);
    assert.equal(reload.mock.callCount(), 1);
  });
}

test('a newer file version resets debounce before the pending reload', t => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const f = fixture(t), reload = t.mock.method(f.settings, 'reload');
  replace(f.file, { settleMs: 3000 }); f.settings.watcher!.emit('change', 'rename', 'settings.json');
  t.mock.timers.tick(5);
  replace(f.file, { settleMs: 4000 }); f.settings.watcher!.emit('change', 'rename', 'settings.json');
  t.mock.timers.tick(9);
  assert.equal(reload.mock.callCount(), 0);
  t.mock.timers.tick(1);
  assert.equal(f.settings.snapshot().settleMs, 4000);
  assert.equal(reload.mock.callCount(), 1);
});

test('an edit made during reload remains visible to the next poll', t => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const f = fixture(t);
  f.settings.watcher!.close(); f.settings.watcher = null;
  f.settings.subscribe(values => { if (values.settleMs === 3000) replace(f.file, { settleMs: 4000 }); });
  replace(f.file, { settleMs: 3000 });
  t.mock.timers.tick(20); t.mock.timers.tick(10);
  assert.equal(f.settings.snapshot().settleMs, 3000);
  assert.equal(JSON.parse(readFileSync(f.file, 'utf8')).settleMs, 4000);
  t.mock.timers.tick(20); t.mock.timers.tick(10);
  assert.equal(f.settings.snapshot().settleMs, 4000);
});

test('polling retains last-good values on bad JSON, then handles deletion and recreation', t => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const f = fixture(t, '{"settleMs":3000}');
  f.settings.watcher!.close(); f.settings.watcher = null;
  const poll = () => { t.mock.timers.tick(20); t.mock.timers.tick(10); };
  writeFileSync(f.file, '{bad json'); poll();
  assert.equal(f.settings.snapshot().settleMs, 3000);
  assert.equal(f.logs.filter(entry => entry.reason === 'invalid_json').length, 1);
  poll();
  assert.equal(f.logs.filter(entry => entry.reason === 'invalid_json').length, 1);
  unlinkSync(f.file); poll();
  assert.equal(f.settings.snapshot().settleMs, 2000);
  replace(f.file, { settleMs: 4000 }); poll();
  assert.equal(f.settings.snapshot().settleMs, 4000);
});

test('polling preserves private-file checks and recovers from permission-only repairs', t => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const f = fixture(t, '{"settleMs":3000}');
  f.settings.watcher!.close(); f.settings.watcher = null;
  const poll = () => { t.mock.timers.tick(20); t.mock.timers.tick(10); };
  replace(f.file, { settleMs: 4000 }); chmodSync(f.file, 0o644); poll();
  assert.equal(f.settings.snapshot().settleMs, 3000);
  chmodSync(f.file, 0o600); poll();
  assert.equal(f.settings.snapshot().settleMs, 4000);
  chmodSync(f.dir, 0o755); replace(f.file, { settleMs: 5000 }); poll();
  assert.equal(f.settings.snapshot().settleMs, 4000);
  chmodSync(f.dir, 0o700); poll();
  assert.equal(f.settings.snapshot().settleMs, 5000);
  replace(f.file, { settleMs: 6000 }); chmodSync(f.dir, 0);
  try { poll(); assert.equal(f.settings.snapshot().settleMs, 5000); }
  finally { chmodSync(f.dir, 0o700); }
  unlinkSync(f.file); poll();
  assert.equal(f.settings.snapshot().settleMs, 2000);
  assert.ok(f.logs.some(entry => entry.reason === 'unsafe_or_unreadable_file'));
});

test('ctime catches a same-size edit whose mtime is restored', t => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const f = fixture(t, '{"settleMs":3000}'), stamp = new Date(1_700_000_000_000);
  utimesSync(f.file, stamp, stamp); f.settings.reload();
  const before = statSync(f.file);
  writeFileSync(f.file, '{"settleMs":4000}'); utimesSync(f.file, stamp, stamp);
  const after = statSync(f.file);
  assert.equal(after.ino, before.ino); assert.equal(after.size, before.size); assert.equal(after.mtimeMs, before.mtimeMs);
  f.settings.watcher!.emit('change', 'change', 'settings.json');
  t.mock.timers.tick(10);
  assert.equal(f.settings.snapshot().settleMs, 4000);
});

test('the polling interval is unreferenced and is cleared on close', t => {
  const clear = t.mock.method(globalThis, 'clearInterval'), f = fixture(t);
  const timer = f.settings.pollTimer, watcher = f.settings.watcher!;
  assert.equal(timer.hasRef(), false);
  const fingerprint = t.mock.method(f.settings, 'readFingerprint');
  f.settings.close();
  assert.ok(clear.mock.calls.some(call => call.arguments[0] === timer));
  replace(f.file, { settleMs: 3000 }); watcher.emit('change', 'rename', 'settings.json');
  assert.equal(fingerprint.mock.callCount(), 0);
});
