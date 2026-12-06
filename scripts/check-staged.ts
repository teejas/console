import { spawnSync } from 'node:child_process';
import type { SpawnSyncOptions, SpawnSyncOptionsWithBufferEncoding, SpawnSyncOptionsWithStringEncoding, SpawnSyncReturns } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function run(command: string, args: string[], options: SpawnSyncOptionsWithBufferEncoding): SpawnSyncReturns<Buffer>;
function run(command: string, args: string[], options?: Omit<SpawnSyncOptionsWithStringEncoding, 'encoding'> & { encoding?: BufferEncoding }): SpawnSyncReturns<string>;
function run(command: string, args: string[], options: SpawnSyncOptions = {}): SpawnSyncReturns<string | Buffer> {
  return spawnSync(command, args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, ...options });
}

function git(args: string[]) {
  const result = run('git', args);
  if (result.status !== 0) throw new Error('Cannot read the Git index.');
  return result.stdout;
}

function check(command: string, args: string[], file: string, options: Omit<SpawnSyncOptionsWithStringEncoding, 'encoding'> & { encoding?: BufferEncoding } = {}) {
  const result = run(command, args, options);
  if (result.status !== 0) throw new Error(`${file}: syntax/lint check failed (${command}).`);
}

async function main() {
  process.chdir(git(['rev-parse', '--show-toplevel']).trim());
  if (run('git', ['diff', '--cached', '--check']).status !== 0) {
    throw new Error('Staged whitespace errors: inspect git diff --cached --check and fix them.');
  }
  const files = git(['diff', '--cached', '--name-only', '-z', '--no-renames', '--diff-filter=ACMT']).split('\0').filter(Boolean);
  if (!files.length) return;
  const snapshot = mkdtempSync(path.join(os.tmpdir(), 'console-staged-'));
  try {
    for (const file of files) {
      const entry = git(['ls-files', '--stage', '-z', '--', file]);
      const mode = entry.split(' ')[0];
      if (mode === '160000') continue;
      const content = run('git', ['show', `:${file}`], { encoding: null });
      if (content.status !== 0) throw new Error(`${file}: cannot read staged content.`);
      const target = path.join(snapshot, file);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, content.stdout, { mode: 0o600 });
      if (mode === '120000') continue;
      const source = content.stdout.toString('utf8');
      if (/\.(?:mjs|cjs|js)$/.test(file)) {
        check(process.execPath, ['--check', `--input-type=${file.endsWith('.cjs') ? 'commonjs' : 'module'}`], file, { input: source });
      } else if (/\.(?:ts|mts|cts)$/.test(file)) {
        const stripped = run(process.execPath, ['--no-warnings', '--input-type=module', '-e',
          "import { readFileSync } from 'node:fs'; import { stripTypeScriptTypes } from 'node:module'; process.stdout.write(stripTypeScriptTypes(readFileSync(0, 'utf8')));"],
          { input: source });
        if (stripped.status !== 0) throw new Error(`${file}: syntax/lint check failed (typescript).`);
        check(process.execPath, ['--check', `--input-type=${file.endsWith('.cts') ? 'commonjs' : 'module'}`], file, { input: stripped.stdout });
      } else if (file.endsWith('.py')) {
        const python = process.env.PYTHON || (existsSync('.venv/bin/python') ? '.venv/bin/python' : 'python3');
        check(python, ['-c', 'import sys; compile(sys.stdin.buffer.read(), sys.argv[1], "exec")', file], file, { input: content.stdout });
      } else if (file.endsWith('.json')) {
        try { JSON.parse(source); } catch { throw new Error(`${file}: invalid JSON.`); }
      } else if (/\.ya?ml$/.test(file)) {
        const { parseDocument } = await import('yaml');
        if (parseDocument(source).errors.length) throw new Error(`${file}: invalid YAML.`);
      } else if (file.endsWith('.sh') || /^#!.*\b(?:bash|sh)\b/.test(source.split('\n')[0])) {
        const shell = /^#!.*\bbash\b/.test(source.split('\n')[0]) ? 'bash' : 'sh';
        check(shell, ['-n', target], file);
        if (!run('shellcheck', ['--version']).error) check('shellcheck', [target], file);
      }
    }
    const scan = run('trufflehog', ['filesystem', snapshot, '--json', '--no-verification', '--no-update', '--fail', '--fail-on-scan-errors']);
    if (scan.status !== 0) {
      for (const line of (scan.stdout || '').split('\n').filter(Boolean)) {
        try {
          const finding = JSON.parse(line).SourceMetadata?.Data?.Filesystem;
          if (finding?.file) console.error(`${path.relative(snapshot, finding.file)}:${finding.line ?? '?'}: possible secret`);
        } catch {}
      }
      throw new Error((scan.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT'
        ? 'TruffleHog is required on PATH for staged secret scanning.'
        : 'Staged secret scan failed. Resolve findings or scanner errors before committing.');
    }
    console.log(`Pre-commit: whitespace, syntax/lint and secret checks passed for ${files.length} staged file(s).`);
  } finally {
    rmSync(snapshot, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error(`Commit blocked: ${error.message}`);
  process.exitCode = 1;
});
