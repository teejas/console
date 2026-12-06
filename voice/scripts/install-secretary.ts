#!/usr/bin/env node
import { chmod, copyFile, lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const checkout = fileURLToPath(new URL('../../', import.meta.url));
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
async function exists(file: string) {
  try { const stat = await lstat(file); if (!stat.isFile()) throw new Error('unsafe_install_target'); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
}
export async function installSecretary({ project, stateDir, consoleRoot = checkout }: { project: string; stateDir?: string; consoleRoot?: string }) {
  if (![project, consoleRoot].every(value => typeof value === 'string' && path.isAbsolute(value))
      || !/^[A-Za-z0-9_./-]+$/.test(project)) throw new Error('invalid_install_path');
  for (const dir of [project, path.join(project, '.claude'), path.join(project, 'bin')]) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    if (!(await lstat(dir)).isDirectory()) throw new Error('unsafe_install_directory');
  }
  const settingsFile = path.join(project, '.claude/settings.json');
  const settings = JSON.parse(await readFile(path.join(checkout, 'voice/templates/secretary/.claude/settings.json'), 'utf8'));
  if (await exists(settingsFile)) {
    const previous = JSON.parse(await readFile(settingsFile, 'utf8'));
    for (const [key, value] of Object.entries(previous.env || {})) {
      if (key.startsWith('VOICE_') && typeof value === 'string') settings.env[key] = value;
    }
  }
  if (stateDir !== undefined) settings.env.VOICE_STATE_DIR = stateDir;
  if (!path.isAbsolute(settings.env.VOICE_STATE_DIR) || settings.env.VOICE_STATE_DIR.startsWith('/path/to/')) throw new Error('state_directory_required');
  const render = (value: string) => value.replaceAll('/path/to/console', consoleRoot.replace(/\/$/, '')).replaceAll('/path/to/secretary', project);
  const commands = (value: unknown): unknown => {
    if (typeof value === 'string') return render(value);
    if (Array.isArray(value)) return value.map(commands);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, commands(item)]));
    return value;
  };
  const installed = commands(settings) as { hooks: Record<string, { hooks: { command: string }[] }[]> };
  for (const groups of Object.values(installed.hooks)) for (const group of groups) for (const hook of group.hooks) {
    hook.command = hook.command.replace(`node ${consoleRoot.replace(/\/$/, '')}`, `node ${quote(consoleRoot.replace(/\/$/, ''))}`);
  }
  const files = new Map([
    [settingsFile, JSON.stringify(installed, null, 2) + '\n'],
    [path.join(project, 'CLAUDE.md'), render(await readFile(path.join(checkout, 'voice/templates/secretary/CLAUDE.md'), 'utf8'))],
  ]);
  for (const command of ['secretary-tool', 'inbox-check']) {
    const wrapper = path.join(project, 'bin', command);
    files.set(wrapper, `#!/bin/sh\nexport VOICE_SECRETARY_TOOL_PATH=${quote(path.join(project, 'bin/secretary-tool'))}\nexec node ${quote(path.join(consoleRoot, 'voice/bin', command + '.ts'))} "$@"\n`);
  }
  const present = new Map();
  for (const file of files.keys()) {
    present.set(file, await exists(file));
    if (await exists(file + '.previous')) await chmod(file + '.previous', 0o600);
  }
  for (const [file, content] of files) {
    if (present.get(file)) { await copyFile(file, file + '.previous'); await chmod(file + '.previous', 0o600); }
    await writeFile(file, content, { mode: 0o600 });
    await chmod(file, file.startsWith(path.join(project, 'bin') + path.sep) ? 0o700 : 0o600);
  }
}
if (process.argv[1] && [import.meta.url, new URL('./install-secretary.mjs', import.meta.url).href].includes(pathToFileURL(path.resolve(process.argv[1])).href)) {
  try {
    const { values } = parseArgs({ options: { project: { type: 'string' }, 'state-dir': { type: 'string' } } });
    await installSecretary({ project: values.project!, stateDir: values['state-dir'] });
    process.stdout.write('Secretary templates and wrappers installed. Review configuration before reloading.\n');
  } catch { process.stderr.write('Secretary installation failed; check paths and state-directory configuration.\n'); process.exitCode = 1; }
}
