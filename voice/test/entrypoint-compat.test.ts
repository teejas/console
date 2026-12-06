import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { hookPost } from '../hooks/hook-client.ts';
import { runCanvasCli } from '../bin/canvas.ts';

const hooks = ['gate-secretary-send-message', 'inject-voice-inbox', 'record-escalation-handback', 'register-secretary-socket', 'stop-voice-reply', 'voice-ask'];
const bins = ['canvas', 'escalation-reply', 'inbox-check', 'notify', 'secretary-tool'];
const scripts = ['bench-telemetry', 'canary-socket', 'install-secretary', 'spike-orch-roundtrip', 'tailnet-tls'];

test('all legacy entrypoints remain one-line shims and can be imported without running their CLI', () => {
  const entrypoints = [
    ...hooks.map(name => `voice/hooks/${name}`),
    ...bins.map(name => `voice/bin/${name}`),
    ...scripts.map(name => `voice/scripts/${name}`),
    'voice/src/server',
  ];
  for (const stem of entrypoints) {
    assert.equal(readFileSync(`${stem}.mjs`, 'utf8'), `import './${path.basename(stem)}.ts';\n`);
  }
  const result = spawnSync(process.execPath, ['--input-type=module', '-e',
    `for (const stem of ${JSON.stringify(entrypoints)}) await import('./' + stem + '.mjs');`], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, '');
});

test('legacy and TypeScript hook paths preserve malformed-input output and exit status', t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'voice-compat-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, VOICE_STATE_DIR: dir, OTEL_EXPORTER_OTLP_ENDPOINT: '' };
  for (const name of hooks) {
    const results = ['mjs', 'ts'].map(extension => spawnSync(process.execPath, [`voice/hooks/${name}.${extension}`], {
      env, input: '{bad-json', encoding: 'utf8',
    }));
    assert.deepEqual(results.map(result => ({ status: result.status, stdout: result.stdout, stderr: result.stderr })),
      Array(2).fill(name === 'gate-secretary-send-message' ? {
        status: 2,
        stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny',
          permissionDecisionReason: 'Voice message policy check failed.' } }) + '\n',
        stderr: 'Voice message policy check failed.\n',
      } : { status: 0, stdout: '', stderr: '' }), name);
  }
});

test('legacy and TypeScript command paths preserve safe help and invalid-argument outcomes', t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'voice-compat-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, VOICE_STATE_DIR: dir, OTEL_EXPORTER_OTLP_ENDPOINT: '' };
  const cases: [string, string[], number][] = [
    ['bin/canvas', ['--help'], 0], ['bin/inbox-check', [], 1], ['bin/notify', [], 1],
    ['bin/escalation-reply', [], 1], ['bin/secretary-tool', ['--help'], 0],
    ['scripts/canary-socket', ['--help'], 0], ['scripts/install-secretary', ['--invalid'], 1],
    ['scripts/spike-orch-roundtrip', ['--help'], 0], ['scripts/tailnet-tls', ['invalid'], 1],
  ];
  for (const [stem, args, expectedStatus] of cases) {
    const results = ['mjs', 'ts'].map(extension => spawnSync(process.execPath, [`voice/${stem}.${extension}`, ...args], { env, encoding: 'utf8' }));
    assert.equal(results[0].status, expectedStatus, results[0].stderr);
    assert.deepEqual(results.map(result => ({ status: result.status, stdout: result.stdout, stderr: result.stderr })),
      Array(2).fill({ status: expectedStatus, stdout: results[0].stdout, stderr: results[0].stderr }), stem);
  }
});

test('the legacy SendMessage gate stays fail-closed when its policy dependency cannot load', t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'voice-compat-policy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const loader = path.join(dir, 'block-zod.mjs');
  writeFileSync(loader, `import { registerHooks } from 'node:module'; registerHooks({ resolve(specifier, context, next) {
    if (specifier === 'zod') throw new Error('fixture missing zod'); return next(specifier, context);
  } });\n`);
  for (const extension of ['mjs', 'ts']) {
    const result = spawnSync(process.execPath, ['--import', loader, `voice/hooks/gate-secretary-send-message.${extension}`], {
      input: '{}', encoding: 'utf8', env: { ...process.env, VOICE_STATE_DIR: dir, OTEL_EXPORTER_OTLP_ENDPOINT: '' },
    });
    assert.equal(result.status, 2);
    assert.equal(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision, 'deny');
    assert.equal(JSON.parse(result.stdout).hookSpecificOutput.permissionDecisionReason, 'Voice message policy dependency failed to load.');
    assert.equal(result.stderr, 'Voice message policy dependency failed to load.\n');
  }
});

test('the shell wrapper invokes TypeScript and preserves Node failures on stderr and exit status', t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'voice-compat-shell-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(path.join(dir, 'pending.flag'), '');
  writeFileSync(path.join(bin, 'node'), '#!/bin/sh\nprintf "%s\\n" "$1"\nprintf "fixture type stripping failure\\n" >&2\nexit 17\n', { mode: 0o700 });
  const result = spawnSync('/bin/sh', [path.resolve('voice/hooks/inject-voice-inbox.sh')], {
    encoding: 'utf8', env: { ...process.env, VOICE_STATE_DIR: dir, PATH: `${bin}:/usr/bin:/bin` },
  });
  assert.equal(result.status, 17);
  assert.equal(result.stdout, path.resolve('voice/hooks/inject-voice-inbox.ts') + '\n');
  assert.equal(result.stderr, 'fixture type stripping failure\n');
});

test('hook and canvas clients use the shared decimal-only PORT validation before making requests', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'voice-compat-port-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, 'hook-token'), 'fixture-compat-hook-token', { mode: 0o600 });
  for (const PORT of ['0x10', '1e3', '1.5', '0', '-1']) {
    const env = { VOICE_STATE_DIR: dir, PORT };
    const fetchImpl = async () => assert.fail('invalid PORT must not make a request');
    await assert.rejects(hookPost('state', {}, { env, fetchImpl }), /PORT/);
    let stderr = '';
    assert.equal(await runCanvasCli({ argv: ['list'], env, fetchImpl,
      stderr: { write: text => { stderr += text; } }, stdout: { write: () => assert.fail('invalid PORT produced output') } }), 1);
    assert.match(stderr, /PORT/);
  }
});

test('legacy and TypeScript voice server entrypoints preserve CLI startup failure behavior', t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'voice-compat-server-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const keyPath = path.join(dir, 'fake-key');
  writeFileSync(keyPath, 'obviously-fake-compat-key', { mode: 0o644 });
  const env = { ...process.env, OPENAI_KEY_FILE: keyPath, HOST: '127.0.0.1', PORT: '0' };
  const results = ['mjs', 'ts'].map(extension => spawnSync(process.execPath, [`src/server.${extension}`], {
    cwd: path.resolve('voice'), env, encoding: 'utf8',
  }));
  assert.equal(results[0].status, 1);
  assert.match(results[0].stderr, /mode 0644/);
  assert.deepEqual(results.map(result => ({ status: result.status, stdout: result.stdout, stderr: result.stderr })),
    Array(2).fill({ status: 1, stdout: results[0].stdout, stderr: results[0].stderr }));
});
