import { readdirSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const desktopDir = fileURLToPath(new URL('..', import.meta.url));
const tscBin = fileURLToPath(new URL('../../node_modules/.bin/tsc', import.meta.url));

let failed = false;
const typecheck = spawnSync(tscBin, ['--noEmit', '-p', 'tsconfig.json'], { cwd: desktopDir, stdio: 'inherit' });
if (typecheck.error) throw typecheck.error;
if (typecheck.status !== 0) failed = true;

const files = ['forge.config.cjs', ...['src', 'test', 'scripts', 'e2e'].flatMap(dir =>
  readdirSync(new URL(`../${dir}/`, import.meta.url)).filter(name => /\.(mjs|cjs|js)$/.test(name)).map(name => `${dir}/${name}`))];
for (const file of files) {
  const result = spawnSync(process.execPath, ['--check', file], { cwd: desktopDir, stdio: 'inherit' });
  if (result.status !== 0) failed = true;
}

const html = readFileSync(new URL('../../voice/public/index.html', import.meta.url), 'utf8');
const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
if (!scriptMatch) {
  failed = true;
} else {
  const result = spawnSync(process.execPath, ['--check', '--input-type=commonjs'], { input: scriptMatch[1], stdio: ['pipe', 'inherit', 'inherit'] });
  if (result.status !== 0) failed = true;
}
process.exitCode = failed ? 1 : 0;
