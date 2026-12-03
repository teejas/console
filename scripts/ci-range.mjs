import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

// Untrusted event values travel as data, never as interpolated shell code.
const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
const manual = process.env.GITHUB_EVENT_NAME === 'workflow_dispatch';
// Manual full runs scan all history, and use the normal base branch for ratchets.
const base = manual ? execFileSync('git', ['rev-parse', 'origin/main'], { encoding: 'utf8' }).trim()
  : event.pull_request?.base.sha ?? event.before;
const head = manual ? execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  : event.pull_request?.head.sha ?? event.after;
for (const sha of [base, head]) {
  if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/.test(sha)) throw new Error('Missing or invalid event commit SHA');
  if (!/^0+$/.test(sha)) execFileSync('git', ['cat-file', '-e', `${sha}^{commit}`]);
}
if (/^0+$/.test(head)) throw new Error('Deleted branch has no head to scan');
console.log(`base=${base}`);
console.log(`head=${head}`);
console.log(`trufflehog_base=${manual || /^0+$/.test(base) ? '' : base}`);
