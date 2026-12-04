// Reproducible startup-time and RSS benchmark for voice/src/telemetry.mjs.
// Runs isolated child Node processes for baseline, disabled, and enabled modes.
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const telemetryUrl = new URL('../src/telemetry.mjs', import.meta.url).href;

/** @param {'baseline' | 'disabled' | 'enabled'} mode */
export function probeScript(mode) {
  if (mode === 'baseline') {
    return 'process.stdout.write(JSON.stringify({ rssBytes: process.memoryUsage().rss }));';
  }
  const env = mode === 'enabled'
    ? JSON.stringify({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4318' })
    : '{}';
  return `const t0 = performance.now();
    const { createTelemetry } = await import(${JSON.stringify(telemetryUrl)});
    const tImport = performance.now();
    const telemetry = createTelemetry({ env: ${env} });
    const tInit = performance.now();
    const rssBytes = process.memoryUsage().rss;
    await telemetry.close({ timeoutMs: 200 });
    process.stdout.write(JSON.stringify({ importMs: tImport - t0, initMs: tInit - tImport, rssBytes }));`;
}

/** @param {'baseline' | 'disabled' | 'enabled'} mode @param {string} [nodeBin] */
export function measureOnce(mode, nodeBin = process.execPath) {
  const started = performance.now();
  const child = spawnSync(nodeBin, ['--input-type=module', '-e', probeScript(mode)], {
    encoding: 'utf8',
    timeout: 10_000,
  });
  const wallMs = performance.now() - started;
  if (child.status !== 0) throw new Error(`bench probe (${mode}) failed: ${child.stderr}`);
  const parsed = JSON.parse(child.stdout);
  return {
    wallMs,
    importMs: parsed.importMs ?? 0,
    initMs: parsed.initMs ?? 0,
    rssMb: parsed.rssBytes / (1024 * 1024),
  };
}

/** @param {number[]} values */
export function summarize(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return { min: sorted[0], median, max: sorted[sorted.length - 1] };
}

/** @param {{ runs?: number, nodeBin?: string }} [options] */
export function runBenchmark({ runs = 4, nodeBin = process.execPath } = {}) {
  /** @type {('baseline' | 'disabled' | 'enabled')[]} */
  const modes = ['baseline', 'disabled', 'enabled'];
  /** @type {Record<string, { wallMs: ReturnType<typeof summarize>, importMs: ReturnType<typeof summarize>, initMs: ReturnType<typeof summarize>, rssMb: ReturnType<typeof summarize> }>} */
  const results = {};
  for (const mode of modes) {
    const samples = Array.from({ length: runs }, () => measureOnce(mode, nodeBin));
    results[mode] = {
      wallMs: summarize(samples.map(s => s.wallMs)),
      importMs: summarize(samples.map(s => s.importMs)),
      initMs: summarize(samples.map(s => s.initMs)),
      rssMb: summarize(samples.map(s => s.rssMb)),
    };
  }
  return {
    node: process.version,
    runs,
    results,
    delta: {
      disabledWallMs: results.disabled.wallMs.median - results.baseline.wallMs.median,
      disabledRssMb: results.disabled.rssMb.median - results.baseline.rssMb.median,
      enabledWallMs: results.enabled.wallMs.median - results.baseline.wallMs.median,
      enabledRssMb: results.enabled.rssMb.median - results.baseline.rssMb.median,
    },
  };
}

/** @param {ReturnType<typeof runBenchmark>} report */
export function formatReport(report) {
  const fmt = (/** @type {number} */ n) => n.toFixed(1);
  const lines = [`Telemetry benchmark (${report.node}, ${report.runs} runs each):`];
  for (const mode of ['baseline', 'disabled', 'enabled']) {
    const r = report.results[mode];
    lines.push(
      `  ${mode.padEnd(9)} wall=${fmt(r.wallMs.min)}-${fmt(r.wallMs.max)} ms (med ${fmt(r.wallMs.median)} ms)`
      + `  rss=${fmt(r.rssMb.min)}-${fmt(r.rssMb.max)} MB (med ${fmt(r.rssMb.median)} MB)`,
    );
  }
  lines.push(
    `  delta(disabled-baseline): wall +${fmt(report.delta.disabledWallMs)} ms, rss +${fmt(report.delta.disabledRssMb)} MB`,
    `  delta(enabled-baseline):  wall +${fmt(report.delta.enabledWallMs)} ms, rss +${fmt(report.delta.enabledRssMb)} MB`,
  );
  return `${lines.join('\n')}\n`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const runsArg = Number(process.argv[2] ?? 4);
  const runs = Number.isInteger(runsArg) && runsArg > 0 ? runsArg : 4;
  process.stdout.write(formatReport(runBenchmark({ runs })));
}
