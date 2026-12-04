# Local CI and direct pushes

Console uses local Git hooks as its CI gate. Work goes directly to `main`;
there are no PRs or required GitHub checks. Main disallows deletion and force
pushes. GitHub Actions run after every push as information, and a red run must
be fixed forward right away.

## Set up each clone once

Use Node 22.22.2 (matching Actions), Python 3.12.15 (pinned in `.python-version`),
and TruffleHog on `PATH`. Actions pin TruffleHog 3.99.9. Install
TruffleHog from its [official release](https://github.com/trufflesecurity/trufflehog/releases/tag/v3.99.9).

`.node-version` records the Actions runtime; local CI also supports Node 26.14.

```sh
python3.12 -m venv .venv
make setup
```

`make setup` keeps the existing dependency setup: root `npm ci --ignore-scripts`,
Python packages from `requirements-ci.txt`, and desktop packages with Electron
binary downloads disabled. It also runs `git config core.hooksPath .githooks`.
Run setup once per clone, and again when locked dependencies change.
`PYTHON` defaults to `.venv/bin/python` when present, then `python3`.
Typecheck requires the pinned Python version in `.venv`.

## Commit and push

The **pre-commit** hook checks only staged content. It rejects whitespace
formatting errors with `git diff --cached --check`, checks JavaScript, Python
and shell syntax, parses JSON/YAML, and runs ShellCheck on staged shell files
when available. TruffleHog scans a private temporary snapshot of staged files
with credential verification disabled. Findings print file/line locations,
never credential values. A missing scanner or scan error blocks the commit.
Deleted files need no scan. Partial staging is preserved: the hook neither
formats working files nor stages changes. It runs no test suites.

The **pre-push** hook runs the full `make ci`. Any failure blocks the push with
an instruction to fix the failures and retry. It prints the active Node version
and clears inherited Git repository variables so temporary test repositories
stay isolated. You can run the same gate before
pushing to catch problems earlier:

```sh
git add <files>
git commit -m 'Describe the change'
make ci
git push origin HEAD:main
```

Never use `--no-verify`, and never force-push main. If a push is refused because
main advanced, fetch and rebase onto `origin/main`, resolve conflicts, and push
again. On a work branch, name the remote branch explicitly:

```sh
git pull --rebase origin main
git push origin HEAD:main
```

Git runs the full pre-push gate again after rebasing. If Actions later turn red,
fix the problem in a new commit and push it immediately through the same hooks.

## Local checks

| Target | Purpose |
| --- | --- |
| `make test` | Voice, executor/worker, observability policy, CI fixtures and desktop/canvas suites |
| `make test-ci` | CI helpers and Git hook integration fixtures, including setup configuration and push failure handling |
| `make typecheck` | JavaScript/Python type ratchets; reject new diagnostics |
| `make coverage` | Voice, Python and desktop coverage with component floors |
| `make secrets` | TruffleHog over committed changes from `BASE` to `HEAD` |
| `make monitoring-coverage` | Manifest completeness and actual signal emission assertions |
| `make actionlint` | Require actionlint and validate Actions syntax, expressions and shell snippets |
| `make ci` | All tests, typecheck, coverage, secrets, monitoring coverage and local workflow lint |

Local `make ci` runs actionlint when it is on `PATH`, otherwise prints an explicit
skip. Actions install actionlint 1.7.11 and run the strict `make actionlint`.
The pre-commit secret scan covers the index; `make secrets` covers commits.
Its default range is `BASE=origin/main HEAD=HEAD`; missing refs fail and an empty
range is reported explicitly. Both scans disable credential verification and
fail on scan errors. Existing line-level `trufflehog:ignore` fixture tags apply.

Tests use mocks and temporary loopback servers, without contacting model
providers or live executors. CI does not deploy the worker or start the app or
observability stack. Desktop checks build the Swift helper on macOS.
Observability validation checks Compose and collector configuration when those
tools exist, with explicit skips otherwise; it does not start containers.

Type allowances live in `scripts/typecheck-baseline.json` and
`scripts/typecheck-desktop-baseline.json`; coverage floors live in
`scripts/coverage-thresholds.json`. Type ratchets compare diagnostic identity
and multiplicity, so an unrelated fix cannot hide a new error. After fixing
type debt, review and commit a reduced baseline using
`node scripts/typecheck.mjs --update-baseline` or `--update-desktop-baseline`.
CI also checks that committed allowances do not increase and floors do not
fall relative to the event base. Python dependencies are locked in
`requirements-ci.txt`; JavaScript tools and desktop dependencies use their
respective npm lockfiles.

## Informational GitHub Actions

| Workflow | Checks after each push to main |
| --- | --- |
| `tests.yml` | Full voice, executor/worker, observability, CI fixtures and macOS desktop/canvas suites |
| `quality.yml` | JavaScript/Python type ratchet, baseline preservation, monitoring coverage and actionlint |
| `coverage.yml` | Voice, Python and macOS desktop coverage floors |
| `security.yml` | TruffleHog over the push commit range |

All four workflows run on pushes to `main` and support `workflow_dispatch`.
PR triggers, path-filtered no-ops and required-check reporting scaffolding are
removed; each push runs all suites. macOS jobs remain enabled. The reusable
`changes.yml` workflow and range/change helper fixtures remain available.

Actions stay pinned to full commit SHAs, use `contents: read`, disable persisted
checkout credentials, and set job timeouts. Security range checks use full
history and validated event SHAs: pushes start at `before`, initial pushes and
manual scans cover all reachable history. Manual ratchets use `origin/main`.
Select **Run workflow** for a manual full run, or use:

```sh
for workflow in tests coverage quality security; do
  gh workflow run "$workflow.yml" --ref main
done
```
