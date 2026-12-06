import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { runCanary } from '../scripts/canary-socket.ts';
test('canary times out safely and kills only the disposable session; startup failures clean without kill', async () => {
  for (const startupFails of [false, true]) {
    let now = 0; const calls: (readonly string[])[] = [];
    await assert.rejects(runCanary({ now: () => now, timeoutMs: 1, sleep: async () => { now += 10; },
      execImpl: async (_bin, args) => { calls.push(args); if (startupFails) throw new Error('mock startup failure'); return { stdout: '{}' }; },
    }), startupFails ? /startup failure/ : /canary_timeout/);
    assert.equal(calls.length, startupFails ? 1 : 2);
    if (!startupFails) assert.equal(calls[1][0], 'kill');
  }
});

test('canary exercises real temporary UDS frames with mocked hc and actual hook probe processes', async () => {
  const net = await import('node:net');
  const { chmodSync, readFileSync } = await import('node:fs');
  const { once } = await import('node:events') as unknown as { once: typeof import('node:events').once };
  let server: import('node:net').Server | undefined, name: string, probe: string, eventsFile: string, env: NodeJS.ProcessEnv, frames = 0, blocked = 0;
  const hook = (input: unknown) => {
    const result = spawnSync(process.execPath, [probe], { env, input: JSON.stringify(input), encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr); return result.stdout ? JSON.parse(result.stdout) : null;
  };
  try {
    const result = await runCanary({ execImpl: async (bin, args, options) => {
      assert.equal(bin, 'hc'); assert.equal(options.shell, false);
      assert.ok(!args.includes('secretary') && !args.includes('orch'));
      if (args[0] === 'kill') { assert.equal(args[1], name); return { stdout: '{}' }; }
      assert.equal(args[0], 'run'); name = args[args.indexOf('--name') + 1];
      const dir = args[args.indexOf('--cwd') + 1], socketPath = path.join(dir, 'canary.sock');
      const settings = JSON.parse(args.at(-1)!); eventsFile = settings.env.CANARY_EVENTS; probe = path.join(dir, 'probe.mjs');
      env = { ...process.env, CANARY_EVENTS: eventsFile, CLAUDE_CODE_MESSAGING_SOCKET: socketPath };
      server = net.createServer(socket => {
        let text = ''; socket.on('data', data => text += data); socket.on('end', () => {
          const frame = JSON.parse(text); frames++; assert.equal(frame.type, 'user'); assert.equal(frame.from, 'console-voice');
          const prompt = frame.message.content;
          const output = hook({ hook_event_name: 'UserPromptSubmit', prompt });
          if (output?.decision === 'block') { blocked++; return; }
          if (/CANARY_WORK:|CANARY_LAST_TOOL:|CANARY_BLOCK_SETUP:/.test(prompt)) {
            hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash' }); hook({ hook_event_name: 'PostToolUse' });
          }
          if (prompt.startsWith('CANARY_MID:')) hook({ hook_event_name: 'Stop' });
          if (prompt.startsWith('CANARY_MESSAGE:')) {
            assert.equal(hook({ hook_event_name: 'PreToolUse', tool_name: 'SendMessage', tool_input: { to: name, message: 'fixture' } }).hookSpecificOutput.permissionDecision, 'deny');
          }
          hook({ hook_event_name: 'Stop', last_assistant_message: 'Fixture response.' });
        });
      });
      server.listen(socketPath); await once(server, 'listening'); chmodSync(socketPath, 0o600);
      hook({ hook_event_name: 'SessionStart', session_id: 'fixture-canary' });
      assert.equal(JSON.parse(readFileSync(eventsFile, 'utf8').trim()).hook_event_name, 'SessionStart');
      return { stdout: '{}' };
    } });
    assert.equal(result.ok, true); assert.equal(frames, 8); assert.equal(blocked, 1);
  } finally { if ((server as import('node:net').Server | undefined)?.listening) await new Promise(resolve => server!.close(resolve)); }
  const help = spawnSync(process.execPath, ['voice/scripts/canary-socket.ts', '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Operator-only/);
});
