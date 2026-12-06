import { readFileSync } from 'node:fs';

const thresholds = JSON.parse(readFileSync(new URL('./coverage-thresholds.json', import.meta.url), 'utf8'));
const component = process.argv[2];
const results = {};
if (!component || component === 'voice') {
  results.voice = JSON.parse(readFileSync('coverage/voice/coverage-summary.json', 'utf8')).total;
}
if (component === 'desktop') {
  results.desktop = JSON.parse(readFileSync('coverage/desktop/coverage-summary.json', 'utf8')).total;
}
if (!component || component === 'python') {
  const report = JSON.parse(readFileSync('coverage/python.json', 'utf8'));
  for (const prefix of ['executors', 'cloud-worker']) {
    const files = Object.entries(report.files).filter(([file]) => file.startsWith(`${prefix}/`));
    if (!files.length) throw new Error(`Missing ${prefix} coverage`);
    const sum = key => files.reduce((total, [, file]) => total + file.summary[key], 0);
    results[prefix] = {
      lines: { pct: sum('covered_lines') / sum('num_statements') * 100 },
      branches: { pct: sum('covered_branches') / sum('num_branches') * 100 },
    };
  }
}
if (!Object.keys(results).length) throw new Error('Unknown coverage component');
for (const [name, metrics] of Object.entries(results)) {
  for (const [metric, floor] of Object.entries(thresholds[name])) {
    const percent = metrics[metric]?.pct;
    console.log(`${name} ${metric}: ${percent?.toFixed(2)}% (minimum ${floor}%)`);
    if (!Number.isFinite(percent) || percent < floor) process.exitCode = 1;
  }
}
