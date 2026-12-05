import { readdirSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const files = ['forge.config.cjs', ...['src', 'test', 'scripts', 'e2e'].flatMap(dir =>
  readdirSync(new URL(`../${dir}/`, import.meta.url)).filter(name => /\.(mjs|cjs|js)$/.test(name)).map(name => `${dir}/${name}`))];
let failed = false;
for (const file of files) {
  const result = spawnSync(process.execPath, ['--check', file], { stdio: 'inherit' });
  if (result.status !== 0) failed = true;
}
const html = readFileSync(new URL('../../voice/public/index.html', import.meta.url), 'utf8');
const result = spawnSync(process.execPath, ['--check', '--input-type=commonjs'], { input: html.match(/<script>([\s\S]*?)<\/script>/)[1], stdio: ['pipe', 'inherit', 'inherit'] });
if (result.status !== 0) failed = true;
process.exitCode = failed ? 1 : 0;
