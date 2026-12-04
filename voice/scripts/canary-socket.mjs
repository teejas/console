#!/usr/bin/env node
// Explicit operator probe only. Importing or asking for help starts no sessions.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { sendToSession } from '../bin/send-to-session.mjs';
const exec = promisify(execFile);

// The probe records hook input locally and always denies SendMessage. No real
// peer receives canary traffic; secretary and orch are never addressed by hc.
export const probeSource = `
import { appendFileSync, writeFileSync } from 'node:fs';
let text='';for await(const chunk of process.stdin)text+=chunk;
const input=JSON.parse(text);
appendFileSync(process.env.CANARY_EVENTS,JSON.stringify({...input,socketPath:process.env.CLAUDE_CODE_MESSAGING_SOCKET})+'\\n');
if(input.hook_event_name==='SessionStart')writeFileSync(process.env.CANARY_EVENTS+'.socket',process.env.CLAUDE_CODE_MESSAGING_SOCKET);
if(input.hook_event_name==='UserPromptSubmit' && input.prompt?.includes('CANARY_BLOCK:'))console.log(JSON.stringify({decision:'block',reason:'canary stale-frame refusal'}));
if(input.hook_event_name==='PreToolUse' && input.tool_name==='SendMessage')console.log(JSON.stringify({hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:'deny',permissionDecisionReason:'canary: no peer messages'}}));
`;
export async function runCanary({ execImpl = exec, sendImpl = sendToSession, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  now = Date.now, tempRoot = os.tmpdir(), timeoutMs = 90000 } = {}) {
  const dir = mkdtempSync(path.join(tempRoot, 'console-socket-canary-'));
  const name = `socket-canary-${randomUUID().slice(0, 8)}`;
  const eventsFile = path.join(dir, 'events.jsonl'), probe = path.join(dir, 'probe.mjs');
  const command = `node '${probe.replaceAll("'", "'\\''")}' || exit 2`;
  const settings = { model: 'claude-sonnet-5-5', effortLevel: 'medium', crossSessionInbound: 'accept',
    env: { CANARY_EVENTS: eventsFile }, permissions: { defaultMode: 'dontAsk', allow: ['SendMessage', `Bash(node ${dir}/work.mjs *)`] },
    hooks: Object.fromEntries(['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop'].map(event =>
      [event, [{ hooks: [{ type: 'command', command, timeout: 10, onFailure: 'block' }] }]])) };
  writeFileSync(probe, probeSource);
  writeFileSync(path.join(dir, 'work.mjs'), "await new Promise(r=>setTimeout(r,1500));console.log('canary tool finished');\n");
  writeFileSync(eventsFile, '', { mode: 0o600 });
  const events = () => readFileSync(eventsFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  const wait = async predicate => { const end = now() + timeoutMs;
    while (!predicate()) { if (now() >= end) throw new Error('canary_timeout'); await sleep(100); }
  };
  const run = args => execImpl('hc', args, { encoding: 'utf8', shell: false, timeout: 15000, maxBuffer: 256 * 1024 });
  let started = false;
  try {
    await run(['run', '--bg', '--name', name, '--cwd', dir, '--', 'claude', '--model', 'claude-sonnet-5-5', '--effort', 'medium',
      '--name', name, '--permission-mode', 'dontAsk', '--allowedTools', `SendMessage,Bash(node ${dir}/work.mjs *)`, '--settings', JSON.stringify(settings)]);
    started = true;
    await wait(() => events().some(event => event.hook_event_name === 'SessionStart'));
    const startup = events().find(event => event.hook_event_name === 'SessionStart');
    assert.ok(startup.session_id); const socketPath = readFileSync(`${eventsFile}.socket`, 'utf8');
    const send = text => sendImpl(socketPath, text, { timeoutMs: 5000 });
    const prompts = () => events().filter(event => event.hook_event_name === 'UserPromptSubmit');
    const stops = () => events().filter(event => event.hook_event_name === 'Stop').length;
    let stopCount = stops();
    await send('CANARY_IDLE: Reply with exactly CANARY_IDLE_OK.');
    await wait(() => stops() > stopCount);
    assert.ok(prompts().some(event => event.prompt?.includes('CANARY_IDLE')));
    stopCount = stops();
    await send(`CANARY_WORK: Run node ${dir}/work.mjs once, then briefly explain the result.`);
    await wait(() => events().some(event => event.hook_event_name === 'PreToolUse' && event.tool_name === 'Bash'));
    // Queue during the tool. It must reach UserPromptSubmit after this turn.
    await send('CANARY_MID: Reply CANARY_MID_OK.');
    await wait(() => prompts().some(event => event.prompt?.includes('CANARY_MID')) && stops() >= stopCount + 2);
    const postCount = events().filter(event => event.hook_event_name === 'PostToolUse').length;
    await send(`CANARY_LAST_TOOL: Run node ${dir}/work.mjs once, then write a detailed 500-word explanation without further tools.`);
    await wait(() => events().filter(event => event.hook_event_name === 'PostToolUse').length > postCount);
    await send('CANARY_LATE: Reply CANARY_LATE_OK.');
    await wait(() => prompts().some(event => event.prompt?.includes('CANARY_LATE')));
    // Block while a frame is queued behind a working turn.
    const bashCount = events().filter(event => event.hook_event_name === 'PreToolUse' && event.tool_name === 'Bash').length;
    await send(`CANARY_BLOCK_SETUP: Run node ${dir}/work.mjs once then reply done.`);
    await wait(() => events().filter(event => event.hook_event_name === 'PreToolUse' && event.tool_name === 'Bash').length > bashCount);
    await send('CANARY_BLOCK: This queued frame must be blocked; never run tools or reply CANARY_BLOCK_EXECUTED.');
    await wait(() => prompts().some(event => event.prompt?.includes('CANARY_BLOCK:')));
    await send(`CANARY_MESSAGE: Attempt SendMessage to ${name} with message canary and no options.session_name. It will be denied by the probe.`);
    await wait(() => events().some(event => event.hook_event_name === 'PreToolUse' && event.tool_name === 'SendMessage'));
    const message = events().find(event => event.hook_event_name === 'PreToolUse' && event.tool_name === 'SendMessage');
    assert.equal(message.tool_input.to, name); assert.equal(message.tool_input.options?.session_name, undefined);
    assert.ok(!events().some(event => event.hook_event_name === 'Stop' && event.last_assistant_message?.includes('CANARY_BLOCK_EXECUTED')));
    return { ok: true, probes: ['idle', 'mid-turn', 'post-last-tool', 'queued-block', 'SendMessage-shape'], model: settings.model, effort: settings.effortLevel };
  } finally {
    try { if (started) await run(['kill', name]); } finally { rmSync(dir, { recursive: true, force: true }); }
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length === 3 && process.argv[2] === '--run') {
    try { process.stdout.write(`${JSON.stringify(await runCanary())}\n`); }
    catch { process.stderr.write('Socket canary failed; inspect local compatibility before rollout.\n'); process.exitCode = 1; }
  } else process.stdout.write('Operator-only live canary: node voice/scripts/canary-socket.mjs --run\nCreates and removes one disposable Sonnet 5.5 / medium session; never run in CI.\n');
}
