#!/usr/bin/env node
// Explicit activation-time diagnostic only. Never run by tests or orch-watch.
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { exec, rpcOnce } from '../src/hc-client.mjs';
import { writePrivateJson } from '../../voice/src/private-state.mjs';
import { TaskStore, stateDirectory, readPrivateJson } from '../src/task-store.mjs';

const hcBin = process.env.ORCH_HC_BIN;
if (!hcBin || !path.isAbsolute(hcBin)) {
  process.stderr.write('Set ORCH_HC_BIN to the installed absolute hc binary path.\n'); process.exitCode = 2;
} else {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'orch-send-probe-'));
  const script = path.join(dir, 'scratch.mjs'), resultFile = path.join(dir, 'received.json');
  let terminal;
  const runTrial = async phase => {
    writeFileSync(script, `import fs from 'node:fs';
const record={entered:false,pasted:false};
const save=()=>fs.writeFileSync(${JSON.stringify(resultFile)},JSON.stringify(record));
const state=s=>process.stdout.write('\\x1b]7501;app=claude-code;state='+s+'\\x07');
process.stdin.setRawMode(true);process.stdin.resume();process.stdout.write('\\x1b[?2004h');save();state('idle');
${phase === 'wait' ? "setTimeout(()=>state('working'),200);setTimeout(()=>state('blocked'),400);" : ''}
process.stdin.on('data',data=>{record.pasted=true;if(data.includes(13)||data.includes(10))record.entered=true;save();state('working');state('blocked');});
setInterval(()=>{},1000);`, { mode: 0o600 });
    const run = await rpcOnce('terminal.run', { argv: [process.execPath, script], cwd: dir,
      name: `orch-send-probe-${phase}`, no_notify: true }, { hcBin });
    terminal = run.address ?? run.terminal?.address;
    if (!terminal) throw new Error('invalid_scratch_terminal');
    let sawIdle = false;
    for (let attempt = 0; attempt < 20; attempt++) {
      const row = await rpcOnce('terminal.get', { terminal }, { hcBin });
      if (row.status?.state === 'idle') { sawIdle = true; break; }
      await delay(50);
    }
    if (!sawIdle) throw new Error('scratch_not_ready');
    let refused = false;
    try { await exec(hcBin, ['send', '--if', 'idle', terminal, 'probe'], { timeout: 10_000, maxBuffer: 64 * 1024 }); }
    catch (error) {
      try { refused = ['status_mismatch', 'blocked'].includes(JSON.parse(error.stderr).error.kind); } catch {}
    }
    await delay(100);
    const record = JSON.parse(readFileSync(resultFile, 'utf8'));
    await exec(hcBin, ['kill', terminal]); await exec(hcBin, ['rm', terminal]); terminal = null;
    return refused && !record.entered && (phase === 'wait' ? !record.pasted : record.pasted);
  };
  try {
    const waitRacePassed = await runTrial('wait'), enterRacePassed = await runTrial('enter');
    // A private hook probe must independently confirm this event after an
    // answered scratch AskUserQuestion. No real trust/permission dialog is answered.
    const hook = process.env.ORCH_HOOK_PROBE_FILE ? readPrivateJson(process.env.ORCH_HOOK_PROBE_FILE) : null;
    const hookVerified = hook?.hook_event_name === 'PostToolUse' && hook.tool_name === 'AskUserQuestion'
      && hook.verified === true && hook.checkedAtMs <= Date.now() && Date.now() - hook.checkedAtMs < 86_400_000;
    const proof = { version: 1, checkedAtMs: Date.now(), waitRacePassed, enterRacePassed, hookVerified,
      passed: waitRacePassed && enterRacePassed && hookVerified,
      hcSha256: createHash('sha256').update(readFileSync(hcBin)).digest('hex') };
    const store = new TaskStore(stateDirectory());
    writePrivateJson(path.join(store.dir, 'mode-a-probe.json'), proof);
    process.stdout.write(`${proof.passed ? 'PASS: Mode A eligible' : 'FAIL: use Mode B'}\n`);
    process.exitCode = proof.passed ? 0 : 1;
  } catch { process.stderr.write('probe_failed: use Mode B\n'); process.exitCode = 1; }
  finally {
    if (terminal) { try { await exec(hcBin, ['kill', terminal]); await exec(hcBin, ['rm', terminal]); } catch {} }
    rmSync(dir, { recursive: true, force: true });
  }
}
