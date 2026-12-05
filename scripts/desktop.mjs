// Runs desktop CI steps from the repo root. Skips only when desktop/ is absent.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const desktop = path.join(root, 'desktop');
const VOICE_CANVAS_SUITES = ['voice/test/canvas.test.ts', 'voice/test/canvas.test.mjs'];

function run(command, args, options = {}) {
  console.log(`$ ${[command, ...args].join(' ')}`);
  const result = spawnSync(command, args, { cwd: desktop, stdio: 'inherit', ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

const step = process.argv[2];
const steps = {
  setup() {
    run('npm', ['ci', '--ignore-scripts'], { env: { ...process.env, ELECTRON_SKIP_BINARY_DOWNLOAD: '1' } });
  },
  test() {
    run('make', ['test']);
  },
  'test-canvas'() {
    // The voice half lives on the voice branch; skip that suite alone, never the desktop one.
    if (VOICE_CANVAS_SUITES.some(suite => existsSync(path.join(root, suite)))) return run('make', ['test-canvas']);
    console.log(`SKIP ${VOICE_CANVAS_SUITES[1]}: file absent; running desktop canvas suite only.`);
    run(process.execPath, ['--test', 'test/canvas.test.{mjs,ts}']);
  },
  coverage() {
    const reports = path.join(root, 'coverage/desktop');
    rmSync(reports, { recursive: true, force: true });
    mkdirSync(reports, { recursive: true });
    run('make', ['swift-helper']);
    run(path.join(root, 'node_modules/.bin/c8'), [
      '--all',
      ...['src/**/*.mjs', 'src/**/*.cjs', 'src/**/*.js', 'src/**/*.ts', 'scripts/**/*.mjs', 'scripts/**/*.cjs', 'scripts/**/*.ts', 'forge.config.cjs']
        .flatMap(glob => ['--include', glob]),
      '--exclude', '**/*.d.ts', '--exclude', 'dist/**',
      '--reporter=text', '--reporter=json-summary', '--reports-dir', reports,
      '--temp-directory', path.join(reports, 'tmp'),
      process.execPath, '--test', 'test/*.test.{mjs,ts}',
    ]);
    run(process.execPath, [path.join(root, 'scripts/check-coverage.mjs'), 'desktop'], { cwd: root });
  },
};

if (!steps[step]) throw new Error(`Unknown desktop step: ${step}`);
if (!existsSync(desktop)) {
  console.log(`SKIP desktop ${step}: desktop/ is absent.`);
} else {
  if (step !== 'setup' && !existsSync(path.join(desktop, 'node_modules'))) {
    console.error('desktop/ is present but its packages are missing: run node scripts/desktop.mjs setup');
    process.exit(1);
  }
  steps[step]();
}
