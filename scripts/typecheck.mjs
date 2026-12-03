import ts from 'typescript';
import { newDiagnostics } from './diagnostic-ratchet.mjs';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
process.chdir(root);
const baselinePath = 'scripts/typecheck-baseline.json';
// Desktop has its own baseline so the root count is unchanged whether desktop/ exists or not.
const desktopBaselinePath = 'scripts/typecheck-desktop-baseline.json';

function typescriptDiagnostics(configPaths) {
  const found = [];
  const seenTypes = new Set();
  for (const configPath of configPaths) {
    const config = ts.getParsedCommandLineOfConfigFile(configPath, {}, {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic(diagnostic) { throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')); },
    });
    if (!config) throw new Error(`Cannot load ${configPath}`);
    const program = ts.createProgram(config.fileNames, config.options);
    for (const diagnostic of [...config.errors, ...ts.getPreEmitDiagnostics(program)]) {
      if (diagnostic.category !== ts.DiagnosticCategory.Error) continue;
      const file = diagnostic.file ? path.relative(root, diagnostic.file.fileName) : configPath;
      const location = `${file}:${diagnostic.start}:${diagnostic.code}:${ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')}`;
      if (seenTypes.has(location)) continue;
      seenTypes.add(location);
      found.push({ file, rule: `TS${diagnostic.code}`, message: ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n') });
    }
  }
  return found;
}

const diagnostics = typescriptDiagnostics(['voice/jsconfig.json', 'observability/jsconfig.json']);
const python = spawnSync(process.execPath, ['node_modules/pyright/index.js', '--outputjson'], { encoding: 'utf8' });
if (python.error || ![0, 1].includes(python.status ?? -1)) throw new Error('Pyright could not run');
const report = JSON.parse(python.stdout);
if (!report.summary || !Array.isArray(report.generalDiagnostics)) throw new Error('Invalid Pyright report');
for (const diagnostic of report.generalDiagnostics) {
  if (diagnostic.severity !== 'error') continue;
  diagnostics.push({ file: path.relative(root, diagnostic.file), rule: diagnostic.rule ?? 'pyright', message: diagnostic.message });
}

// Count identical diagnostics per file, without line numbers that move on edits.
function summarize(found) {
  const counts = new Map();
  for (const diagnostic of found) {
    const key = JSON.stringify(diagnostic);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const entries = [...counts].sort(([a], [b]) => a.localeCompare(b)).map(([key, count]) => ({ ...JSON.parse(key), count }));
  return { version: 1, total: found.length, diagnostics: entries };
}

/** @returns {number} regressions against the baseline */
function ratchet(name, found, file, prefixes, update) {
  const current = summarize(found);
  if (update) {
    writeFileSync(file, `${JSON.stringify(current, null, 2)}\n`);
    console.log(`Recorded ${current.total} existing ${name} type errors. Review baseline changes before committing.`);
    return 0;
  }
  const baseline = JSON.parse(readFileSync(file, 'utf8'));
  const added = newDiagnostics(current.diagnostics, baseline.diagnostics);
  const regressions = added.reduce((count, entry) => count + entry.extra, 0);
  for (const diagnostic of added) {
    console.error(`${diagnostic.file}: ${diagnostic.rule}: ${diagnostic.message} (+${diagnostic.extra})`);
  }
  console.log(`${name} type errors: ${current.total}; baseline: ${baseline.total}; new: ${regressions}.`);
  for (const prefix of prefixes) {
    console.log(`  ${prefix} ${found.filter(item => item.file.startsWith(prefix)).length}`);
  }
  if (current.total < baseline.total) console.log(`${name} errors were fixed: update and commit the reduced baseline.`);
  return regressions;
}

let regressions = ratchet('Root', diagnostics, baselinePath, ['voice/', 'observability/', 'executors/', 'cloud-worker/'],
  process.argv.includes('--update-baseline'));
if (!existsSync('desktop')) {
  console.log('SKIP desktop typecheck: desktop/ is absent.');
} else {
  // Without installed packages the electron import fails to resolve and would be miscounted as baseline errors.
  if (!existsSync('desktop/node_modules/electron/electron.d.ts')) throw new Error('Missing desktop types: run node scripts/desktop.mjs setup');
  const desktop = typescriptDiagnostics(['scripts/desktop-jsconfig.json']);
  regressions += ratchet('Desktop', desktop, desktopBaselinePath, ['desktop/src/', 'desktop/scripts/', 'desktop/forge.config.cjs'],
    process.argv.includes('--update-desktop-baseline'));
}
process.exitCode = regressions ? 1 : 0;
