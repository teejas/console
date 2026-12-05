import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const components = ['voice', 'desktop', 'desktop_canvas', 'python', 'observability', 'ci', 'typecheck', 'monitoring', 'actionlint'];
const all = () => Object.fromEntries(components.map(name => [name, true]));
const git = args => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

function detect(event, eventName) {
  // Only PRs can skip work. Pushes, manual runs, and unknown events run everything.
  if (eventName !== 'pull_request') return all();
  const base = event.pull_request?.base.sha;
  const head = event.pull_request?.head.sha;
  for (const sha of [base, head]) {
    if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/.test(sha)) throw new Error('Missing or invalid commit SHA');
    git(['cat-file', '-e', `${sha}^{commit}`]);
  }
  // Diff the whole PR from its merge base, never just the latest push. Disable
  // rename detection so moving code into docs still includes its deleted path.
  const mergeBase = git(['merge-base', base, head]).trim();
  const files = git(['diff', '--name-only', '-z', '--no-renames', mergeBase, head, '--']).split('\0').filter(Boolean);
  const changed = Object.fromEntries(components.map(name => [name, false]));
  for (const file of files) {
    if (/^(?:Makefile|package\.json|[^/]*lock[^/]*|requirements-ci\.(?:txt|in)|\.python-version)$/.test(file)
      || /^(?:\.github|scripts)\//.test(file)
      || /(?:^|\/)(?:jsconfig|tsconfig)[^/]*\.json$/.test(file)) return all();
    if (file.startsWith('docs/') || /(?:^|\/)README\.md$/.test(file) || file === 'LICENSE') continue;
    if (file.startsWith('voice/')) {
      changed.voice = true;
      if (['voice/src/telemetry.mjs', 'voice/src/telemetry.ts', 'voice/package.json', 'voice/package-lock.json'].includes(file)) {
        changed.observability = true;
      }
    }
    else if (file.startsWith('desktop/')) changed.desktop = true;
    else if (/^(?:executors|cloud-worker)\//.test(file) || ['.coveragerc', 'pytest.ini', 'pyrightconfig.json'].includes(file)) changed.python = true;
    else if (file.startsWith('observability/')) changed.observability = true;
    else return all(); // New or unclassified inputs fail open.
  }
  // Desktop canvas also runs the voice canvas suite; it needs no native helper.
  changed.desktop_canvas = changed.desktop || changed.voice;
  changed.typecheck = changed.voice || changed.desktop || changed.python || changed.observability;
  changed.monitoring = changed.typecheck;
  return changed;
}

let changed;
try {
  changed = detect(JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8')), process.env.GITHUB_EVENT_NAME);
} catch (error) {
  console.error(`Change detection unavailable; running everything: ${error instanceof Error ? error.message : String(error)}`);
  changed = all();
}
for (const [name, value] of Object.entries(changed)) console.log(`${name}=${value}`);
