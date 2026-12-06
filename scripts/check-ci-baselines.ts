import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import type { DiagnosticCount } from './diagnostic-ratchet.ts';
import { newDiagnostics } from './diagnostic-ratchet.ts';

const base = process.env.CI_BASE_REF || 'origin/main';
const git = (args: string[]) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
if (base === '0'.repeat(40)) {
  console.log('Initial push: no earlier CI baseline.');
} else {
  git(['rev-parse', '--verify', `${base}^{commit}`]);
  for (const file of ['scripts/typecheck-baseline.json', 'scripts/typecheck-desktop-baseline.json', 'scripts/coverage-thresholds.json']) {
    const current: Record<string, Record<string, number>> & { diagnostics: DiagnosticCount[] } = JSON.parse(readFileSync(file, 'utf8'));
    if (!git(['ls-tree', base, '--', file]).trim()) continue;
    const previous: typeof current = JSON.parse(git(['show', `${base}:${file}`]));
    if (file.includes('typecheck')) {
      if (newDiagnostics(current.diagnostics, previous.diagnostics).length) throw new Error(`${file}: type allowances increased from base`);
    } else {
      for (const [component, metrics] of Object.entries(previous)) {
        for (const [metric, floor] of Object.entries(metrics)) {
          if (!Number.isFinite(current[component]?.[metric]) || current[component][metric] < floor) {
            throw new Error(`${file}: ${component} ${metric} floor decreased from base`);
          }
        }
      }
    }
  }
  console.log('CI baselines preserve or tighten the base allowances.');
}
