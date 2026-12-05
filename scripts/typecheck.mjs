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
const tscBin = path.join(root, 'node_modules/.bin/tsc');

function parseConfig(configPath) {
  const config = ts.getParsedCommandLineOfConfigFile(configPath, {}, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic(diagnostic) { throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')); },
  });
  if (!config) throw new Error(`Cannot load ${configPath}`);
  return config;
}

function runStrictTsconfigs(configPaths) {
  let failures = 0;
  for (const configPath of configPaths) {
    if (!existsSync(configPath)) continue;
    const config = parseConfig(configPath);
    const configErrors = config.errors.filter(d => d.code !== 18003);
    if (configErrors.length) {
      for (const diagnostic of configErrors) {
        console.error(`${configPath}: TS${diagnostic.code}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')}`);
      }
      failures++;
      continue;
    }
    const tsFiles = config.fileNames.filter(file => file.endsWith('.ts'));
    if (!tsFiles.length) {
      console.log(`Strict TS ${configPath}: 0 .ts files (skipped).`);
      continue;
    }
    const result = spawnSync(tscBin, ['--noEmit', '-p', configPath], { encoding: 'utf8' });
    if (result.error) throw result.error;
    if (result.status !== 0) {
      if (result.stdout) process.stderr.write(result.stdout);
      if (result.stderr) process.stderr.write(result.stderr);
      failures++;
    } else {
      console.log(`Strict TS ${configPath}: 0 errors (${tsFiles.length} .ts file(s)).`);
    }
  }
  return failures;
}

function typescriptDiagnostics(configPaths) {
  const found = [];
  const seenTypes = new Set();
  for (const configPath of configPaths) {
    if (!existsSync(configPath)) continue;
    const config = parseConfig(configPath);
    const program = ts.createProgram(config.fileNames, config.options);
    for (const diagnostic of [...config.errors, ...ts.getPreEmitDiagnostics(program)]) {
      if (diagnostic.category !== ts.DiagnosticCategory.Error) continue;
      const file = diagnostic.file ? path.relative(root, diagnostic.file.fileName) : configPath;
      if (file.endsWith('.ts')) continue;
      const location = `${file}:${diagnostic.start}:${diagnostic.code}:${ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')}`;
      if (seenTypes.has(location)) continue;
      seenTypes.add(location);
      found.push({ file, rule: `TS${diagnostic.code}`, message: ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n') });
    }
  }
  return found;
}

if (!existsSync('voice/node_modules/@opentelemetry/api/package.json') || !existsSync('voice/node_modules/zod/package.json')) {
  throw new Error('Missing voice dependencies: run npm --prefix voice ci --ignore-scripts');
}
const diagnostics = typescriptDiagnostics(['voice/jsconfig.json', 'observability/jsconfig.json']);
const interpreter = path.join(root, '.venv/bin/python');
if (!existsSync(interpreter)) throw new Error('Create the pinned .venv and run make setup before typecheck');
const environment = spawnSync(interpreter, ['-c',
  'import json,sys,importlib.metadata as m; print(json.dumps({"python":sys.version.split()[0],"boto3":m.version("boto3"),"botocore":m.version("botocore")}))'], { encoding: 'utf8' });
if (environment.status !== 0) throw new Error('Install the pinned requirements-ci.txt into .venv before typecheck');
const versions = JSON.parse(environment.stdout);
const pinnedPython = readFileSync('.python-version', 'utf8').trim();
if (versions.python !== pinnedPython) throw new Error(`Typecheck requires Python ${pinnedPython}; .venv uses ${versions.python}`);
const pinnedPackages = new Map([...readFileSync('requirements-ci.txt', 'utf8').matchAll(/^([a-z0-9-]+)==([^\s;]+)/gm)].map(match => [match[1], match[2]]));
for (const name of ['boto3', 'botocore']) {
  if (versions[name] !== pinnedPackages.get(name)) throw new Error(`Install pinned ${name} from requirements-ci.txt into .venv`);
}
console.log(`Typecheck environment: Python ${versions.python}, boto3 ${versions.boto3}, botocore ${versions.botocore}, Pyright ${JSON.parse(readFileSync('node_modules/pyright/package.json', 'utf8')).version}`);
const python = spawnSync(process.execPath, ['node_modules/pyright/index.js', '--pythonpath', interpreter, '--outputjson'], { encoding: 'utf8' });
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

let regressions = runStrictTsconfigs(['voice/tsconfig.json', 'observability/tsconfig.json', 'scripts/tsconfig.json', 'orch-telemetry/tsconfig.json']);
regressions += ratchet('Root', diagnostics, baselinePath, ['voice/', 'observability/', 'executors/', 'cloud-worker/'],
  process.argv.includes('--update-baseline'));
if (!existsSync('desktop')) {
  console.log('SKIP desktop typecheck: desktop/ is absent.');
} else {
  // Without installed packages the electron import fails to resolve and would be miscounted as baseline errors.
  if (!existsSync('desktop/node_modules/electron/electron.d.ts')) throw new Error('Missing desktop types: run node scripts/desktop.mjs setup');
  regressions += runStrictTsconfigs(['desktop/tsconfig.json']);
  const desktop = typescriptDiagnostics(['scripts/desktop-jsconfig.json']);
  regressions += ratchet('Desktop', desktop, desktopBaselinePath, ['desktop/src/', 'desktop/scripts/', 'desktop/forge.config.cjs'],
    process.argv.includes('--update-desktop-baseline'));
}
process.exitCode = regressions ? 1 : 0;
