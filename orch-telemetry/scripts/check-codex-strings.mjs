#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export function checkPinnedStrings(binary) {
  // Trust UI only. Confirmation prose inside prompt templates cannot satisfy this.
  return ['Trust this folder?', 'Trust and continue'].every(text => binary.includes(Buffer.from(text)));
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const name = process.env.ORCH_CODEX_BIN || 'codex';
    const version = execFileSync(name, ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000, maxBuffer: 64 * 1024 }).trim();
    if (version !== 'codex-cli 0.173.0') throw new Error();
    const file = name.includes('/') ? name : (process.env.PATH || '').split(path.delimiter)
      .map(dir => path.join(dir, name)).find(file => { try { realpathSync(file); return true; } catch { return false; } });
    if (!checkPinnedStrings(readFileSync(realpathSync(file)))) throw new Error();
    process.stdout.write('Codex 0.173 trust strings verified\n');
  } catch { process.stderr.write('codex_trust_contract_changed\n'); process.exitCode = 1; }
}
