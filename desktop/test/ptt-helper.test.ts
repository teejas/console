import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import type { SpawnOptions } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { helperPath, startHelper } from '../src/ptt-helper.ts';
import type { PttHelperEvent, PttHelperStatus, PttHelperStderrToken } from '../src/types.d.ts';

interface MockHelperChild extends EventEmitter {
  stdout: PassThrough;
  stderr: PassThrough;
  stdin: PassThrough;
  killed: Array<NodeJS.Signals | number | undefined>;
  kill(signal?: NodeJS.Signals | number): void;
}

function fixture() {
  const child: MockHelperChild = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    stdin: new PassThrough(),
    killed: [] as Array<NodeJS.Signals | number | undefined>,
    kill(signal?: NodeJS.Signals | number) { this.killed.push(signal); },
  });
  const statuses: PttHelperStatus[] = [];
  const events: PttHelperEvent[] = [];
  const stderr: PttHelperStderrToken[] = [];
  const calls: Array<[string, readonly string[], SpawnOptions]> = [];
  let timeout!: () => void;
  const stop = startHelper({
    filename: '/fake/app/Contents/Helpers/ptt-helper',
    modifier: 'either',
    maxHoldMs: 60000,
    onEvent: event => events.push(event),
    onStatus: status => statuses.push(status),
    onStderr: token => stderr.push(token),
    spawnImpl: (...args) => { calls.push(args); return child; },
    setTimer: fn => { timeout = fn; return 1; },
    clearTimer: () => {},
  });
  return { child, statuses, events, stderr, calls, stop, timeout };
}

test('helper path is absolute and the binary is spawned directly outside asar without a shell', () => {
  assert.equal(helperPath({ isPackaged: true, resourcesPath: '/fake/App.app/Contents/Resources' }), '/fake/App.app/Contents/Helpers/ptt-helper');
  assert.equal(helperPath({ isPackaged: false, appPath: '/fake/desktop' }), '/fake/desktop/build/ptt-helper');
  assert.throws(() => helperPath({ isPackaged: false, appPath: 'relative' }));
  const { calls, stop, child } = fixture();
  assert.equal(calls[0][0], '/fake/app/Contents/Helpers/ptt-helper');
  assert.deepEqual(calls[0][1], ['--modifier', 'either', '--max-hold-ms', '60000']);
  assert.equal(calls[0][2].shell, false);
  assert.deepEqual(calls[0][2].env, {});
  assert.deepEqual(calls[0][2].stdio, ['pipe', 'pipe', 'pipe']);
  stop(); assert.deepEqual(child.killed, ['SIGTERM']);
});

test('helper adapter accepts only fixed JSONL events after ready and handles split/oversized input', () => {
  const { child, events, statuses, stop } = fixture();
  child.stdout.write('{"type":"down"}\nnot json\n{"type":"ready"}\n{"type":"do');
  child.stdout.write('wn"}\n{"type":"up"}\n{"type":"cancel"}\n');
  child.stdout.write('{"type":"down","keycode":99}\n{"type":"typed","text":"fake"}\n');
  child.stdout.write('x'.repeat(10000));
  child.stdout.write('\n{"type":"down"}\n');
  assert.deepEqual(statuses, [{ available: true, reason: null, exitCode: null }]);
  assert.deepEqual(events, [{ type: 'down' }, { type: 'up' }, { type: 'cancel' }, { type: 'down' }]);
  stop();
});

test('helper stderr forwards only fixed allowlisted diagnostic tokens and drops raw text', () => {
  const { child, stderr, stop } = fixture();
  child.stderr.write('input_monitoring_denied\n');
  child.stderr.write('tap_disab');
  child.stderr.write('led_timeout\n');
  child.stderr.write('/Users/private/secret keycode=58\n');
  child.stderr.write('arbitrary_unlisted_token\n');
  child.stderr.write(`${'a'.repeat(200)}\n`);
  child.stderr.write('permission_revoked\n');
  assert.deepEqual(stderr, ['input_monitoring_denied', 'tap_disabled_timeout', 'permission_revoked']);
  stop();
});

test('denial, crashes, spawn errors and ready timeout disable PTT with exit code and no duplicate failure', () => {
  for (const code of [78, 1, null]) {
    const { child, statuses, stop } = fixture();
    child.stdout.write('{"type":"ready"}\n'); child.emit('exit', code);
    child.emit('error', new Error('fake private path'));
    assert.deepEqual(statuses.at(-1), { available: false, reason: code === 78 ? 'input_monitoring_required' : 'helper_stopped', exitCode: code });
    assert.equal(statuses.length, 2); stop();
  }
  const timed = fixture(); timed.timeout();
  assert.deepEqual(timed.statuses, [{ available: false, reason: 'helper_timeout', exitCode: null }]);
  assert.deepEqual(timed.child.killed, ['SIGTERM']); timed.stop();
  const errors: PttHelperStatus[] = [];
  const stop = startHelper({
    filename: '/fake/missing',
    modifier: 'left',
    maxHoldMs: 1000,
    onStatus: status => errors.push(status),
    onEvent() {},
    spawnImpl() { throw new Error('fake secret'); },
  });
  assert.deepEqual(errors, [{ available: false, reason: 'helper_unavailable', exitCode: null }]); stop();
});

test('loss of helper stdout fails closed and terminates the listener without waiting for process exit', () => {
  for (const event of ['end', 'close', 'error']) {
    const { child, statuses, stop } = fixture();
    child.stdout.write('{"type":"ready"}\n');
    child.stdout.emit(event, new Error('fake private error'));
    assert.deepEqual(statuses.at(-1), { available: false, reason: 'helper_stopped', exitCode: null });
    assert.deepEqual(child.killed, ['SIGTERM']);
    child.emit('exit', 0); assert.equal(statuses.length, 2); stop();
  }
});

test('Swift Option monitor handles left-only, right-only, both Options, lagging keyState, and chords', t => {
  const source = readFileSync(new URL('../helper/ptt-helper.swift', import.meta.url), 'utf8');
  const pure = source.split('// MARK: - Runtime')[0];
  assert.ok(pure.length < source.length, 'expected Runtime split marker in ptt-helper.swift');
  const dir = mkdtempSync(join(tmpdir(), 'console-ptt-swift-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const testSwift = join(dir, 'test.swift');
  const binary = join(dir, 'test-bin');
  const harness = `
private func check(_ condition: Bool, _ message: String) {
    if !condition { fputs("FAIL: \\(message)\\n", stderr); exit(1) }
}
private func flags(_ raw: UInt64) -> CGEventFlags { CGEventFlags(rawValue: raw) }
let alt = CGEventFlags.maskAlternate.rawValue
let leftAlt = alt | leftOptionDeviceMask
let rightAlt = alt | rightOptionDeviceMask
let bothAlt = alt | leftOptionDeviceMask | rightOptionDeviceMask
let cmdLeftAlt = leftAlt | CGEventFlags.maskCommand.rawValue

private final class FlagBox { var down = false }

private func run(_ modifier: OptionModifier, _ steps: (ModifierMonitor, FlagBox) -> Void) -> [String] {
    var out: [String] = []
    let lag = FlagBox()
    let monitor = ModifierMonitor(
        Configuration(modifier: modifier, maxHold: 60),
        emitMessage: { out.append($0.rawValue) },
        keyState: { key in (key == 58 || key == 61) ? lag.down : false },
        uptime: { 10.0 }
    )
    steps(monitor, lag)
    return out
}

// either: left-only works even when CGEventSource.keyState lags false on press and true on release
check(run(.either) { m, lag in
    lag.down = false
    m.handleFlagsChanged(key: 58, flags: flags(leftAlt))
    lag.down = true
    m.syncPhysical(flags: flags(leftAlt), changedKey: nil, allowStart: false)
    m.handleFlagsChanged(key: 58, flags: flags(0))
} == ["down", "up"], "either left-only")

// either: right-only works even when CGEventSource.keyState lags
check(run(.either) { m, lag in
    lag.down = false
    m.handleFlagsChanged(key: 61, flags: flags(rightAlt))
    lag.down = true
    m.syncPhysical(flags: flags(rightAlt), changedKey: nil, allowStart: false)
    m.handleFlagsChanged(key: 61, flags: flags(0))
} == ["down", "up"], "either right-only")

// either: holding both stays live until both release
check(run(.either) { m, _ in
    m.handleFlagsChanged(key: 58, flags: flags(leftAlt))
    m.handleFlagsChanged(key: 61, flags: flags(bothAlt))
    m.handleFlagsChanged(key: 58, flags: flags(rightAlt))
    m.handleFlagsChanged(key: 61, flags: flags(0))
} == ["down", "up"], "either both options")

// left: left-only works, right-only ignored, adding right cancels
check(run(.left) { m, _ in
    m.handleFlagsChanged(key: 58, flags: flags(leftAlt))
    m.handleFlagsChanged(key: 58, flags: flags(0))
} == ["down", "up"], "left left-only")

check(run(.left) { m, _ in
    m.handleFlagsChanged(key: 61, flags: flags(rightAlt))
    m.handleFlagsChanged(key: 61, flags: flags(0))
} == [], "left ignores right-only")

check(run(.left) { m, _ in
    m.handleFlagsChanged(key: 58, flags: flags(leftAlt))
    m.handleFlagsChanged(key: 61, flags: flags(bothAlt))
    m.handleFlagsChanged(key: 58, flags: flags(rightAlt))
} == ["down", "cancel", "up"], "left cancels on right")

// right: right-only works, left-only ignored, adding left cancels
check(run(.right) { m, _ in
    m.handleFlagsChanged(key: 61, flags: flags(rightAlt))
    m.handleFlagsChanged(key: 61, flags: flags(0))
} == ["down", "up"], "right right-only")

check(run(.right) { m, _ in
    m.handleFlagsChanged(key: 58, flags: flags(leftAlt))
    m.handleFlagsChanged(key: 58, flags: flags(0))
} == [], "right ignores left-only")

check(run(.right) { m, _ in
    m.handleFlagsChanged(key: 61, flags: flags(rightAlt))
    m.handleFlagsChanged(key: 58, flags: flags(bothAlt))
    m.handleFlagsChanged(key: 61, flags: flags(leftAlt))
} == ["down", "cancel", "up"], "right cancels on left")

// virtual keyboard without device-side bits falls back to maskAlternate + keycode
check(run(.either) { m, _ in
    m.handleFlagsChanged(key: 58, flags: flags(alt))
    m.handleFlagsChanged(key: 58, flags: flags(0))
} == ["down", "up"], "either virtual alt")

check(run(.left) { m, _ in
    m.handleFlagsChanged(key: 58, flags: flags(alt))
    m.handleFlagsChanged(key: 58, flags: flags(0))
} == ["down", "up"], "left virtual alt")

// chord with Command modifier cancels instead of opening mic
check(run(.either) { m, _ in
    m.handleFlagsChanged(key: 58, flags: flags(cmdLeftAlt))
    m.handleFlagsChanged(key: 58, flags: flags(0))
} == ["cancel", "up"], "command+option chord cancels")
`;
  writeFileSync(testSwift, `${pure}\n${harness}`, 'utf8');
  execFileSync('/usr/bin/swiftc', ['-warnings-as-errors', '-module-cache-path', join(dir, 'cache'), testSwift, '-o', binary], { stdio: 'inherit' });
  execFileSync(binary, [], { stdio: 'inherit' });
});
