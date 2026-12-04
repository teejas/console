# CI gates

Every pull request reports the checks below. Component work is path-filtered;
every push to `main` and manual full run executes all of it. CI does not
contact model providers, invoke live executors, deploy the worker, or start the
observability stack. Mock servers bind ephemeral loopback ports.

| Workflow | Checks |
| --- | --- |
| `tests.yml` | Voice, executor/cloud-worker, observability policy, CI fixtures, and conditional macOS desktop/canvas suites |
| `quality.yml` | JavaScript/Python type ratchet, monitoring coverage, actionlint |
| `coverage.yml` | Voice, Python, and conditional macOS desktop coverage with component-specific floors |
| `security.yml` | TruffleHog over the event's commit range |

Actions use full commit SHAs with release comments, `contents: read`, no persisted
checkout credentials, and job timeouts. Range checks use full Git history and
validate event SHAs before using them. PR scans end at the PR head, not GitHub's
synthetic merge commit. Push scans start at `before`; an initial push scans all
reachable history. Other suites run against the checked-out PR merge result.
Filtering happens inside jobs, never in workflow `paths:` triggers or matrix
job conditions, so every required check reports on every PR.
To make CI enforce merges, configure repository rules to require the job checks;
these files do not change GitHub repository rules or prevent direct writes to main.

## Change detection and required checks

Tests, coverage, and quality each start with a `changes` job calling the local
reusable `changes.yml` workflow on Ubuntu. It checks out full history and runs
`scripts/ci-changes.mjs`, which validates PR base/head commits, finds their merge
base, and uses `git diff --name-only -z --no-renames <base> <head>`. This measures
the whole PR, handles deleted/renamed files, and ignores changes that landed only
on the base branch. Event values are passed as Git arguments, never shell code.
Missing/invalid commits, failed diffs, and unclassified paths run everything.

| Paths | Selected work |
| --- | --- |
| `voice/**` | Voice tests/coverage, desktop canvas tests, typecheck, monitoring coverage |
| `desktop/**` | Desktop tests/canvas/coverage, typecheck, monitoring coverage |
| `executors/**`, `cloud-worker/**`, `.coveragerc`, `pytest.ini`, `pyrightconfig.json` | Python tests/coverage, typecheck, monitoring coverage |
| `observability/**` | Observability policy tests, typecheck, monitoring coverage |
| Root `Makefile`, `package.json`, lockfiles, `requirements-ci.txt`/`.in`, `.python-version`, `.github/**`, `scripts/**`, any `jsconfig*.json`/`tsconfig*.json` | Everything, including CI fixtures and actionlint |
| `docs/**`, `README.md` at any depth, root `LICENSE` | No component work |
| Any other path | Everything (conservative fallback) |

Shared inputs take precedence over documentation paths. Actionlint is needed
for `.github/**`; shared or unknown inputs also select it conservatively.
TruffleHog stays unconditional because any file can contain a secret.

All 13 protected names remain: `Test ci`, `Test desktop`, `Test desktop-canvas`,
`Test observability`, `Test python`, `Test voice`, `Coverage desktop`,
`Coverage python`, `Coverage voice`, `monitoring-coverage`, `typecheck`,
`actionlint`, and `trufflehog`. Required jobs always start, expand their matrices,
and gate checkout, setup, installation, and execution with step-level `if:`.
A no-op prints `skipped: no relevant changes`. If the deciding job fails, the
required checks still start and explicitly fail instead of silently skipping.

Desktop jobs use
`runs-on: ${{ needs.changes.outputs.desktop == 'true' && 'macos-15' || 'ubuntu-latest' }}`.
A docs-only PR therefore completes all desktop checks on Ubuntu without waiting
for macOS. Voice-only canvas tests also run on Ubuntu; they need no Swift helper.
Desktop changes still use macOS for the native helper and desktop coverage.

GitHub documents that [skipped workflows leave required checks pending](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/skip-workflow-runs),
while [skipped jobs report success](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-jobs-with-conditions).
Keeping the required jobs running also preserves their expanded matrix names.

To force a full run, select **Run workflow** (`workflow_dispatch`) on each of
Tests, Coverage, Quality, and Secrets, choosing the desired branch. From the CLI:

```sh
for workflow in tests coverage quality security; do
  gh workflow run "$workflow.yml" --ref your-branch
done
```

Manual secret scans cover all history; manual ratchets use `origin/main` as the
base. Normal PR/push monitoring ratchets keep using the event base. Typecheck
also compares committed type allowances and coverage floors against that base,
rejecting increased allowances or reduced/missing floors before checking code.
No no-op step reads, regenerates, or writes any baseline or coverage report.
The local equivalents are `make test-ci` and
`CI_BASE_REF=origin/main node scripts/check-ci-baselines.mjs`.

A docs follow-up on a PR that already changes source or shared inputs still runs
that PR's selected suites. Verifying docs-only no-ops before this change lands
requires a docs-only PR based on the implementation branch; filtering only the
latest push could hide earlier untested code.

## Local use

Requirements: Node 22 (CI pins 22.22.2), Python 3.12.15 (pinned in `.python-version`),
and TruffleHog 3.99.9. Policy tests use the pinned `yaml` npm package with YAML 1.2 semantics. Local `make ci` runs actionlint when it is
already on `PATH`; otherwise it prints one warning and skips that check. No
local actionlint installation is needed. CI installs actionlint 1.7.11 and
runs the strict `make actionlint` target. Install TruffleHog from its
[official releases](https://github.com/trufflesecurity/trufflehog/releases/tag/v3.99.9).

```sh
python3.12 -m venv .venv
make setup
make ci
```

`make setup` runs `npm ci --ignore-scripts` and installs `requirements-ci.txt`
with the selected Python. JavaScript tools are development dependencies in the
root lockfile; it also pins `yaml` for policy validation. Desktop runtime
dependencies, including `eventsource-parser`, use the desktop lockfile.
Python tools, executor schema validation, and SDK dependencies are locked in `requirements-ci.txt` from
`requirements-ci.in`; use `uv pip compile requirements-ci.in --python-version
3.12 --universal --no-header --no-annotate --output-file requirements-ci.txt`
to regenerate the lock. Coverage tooling
pins patched glob/minimatch overrides; `npm audit` reports zero advisories for
this lockfile. `PYTHON` defaults to `.venv/bin/python` when present, then `python3`;
set it explicitly for test commands if needed. Typecheck always uses `.venv`
and requires the exact Python version in `.python-version`.

| Target | Purpose |
| --- | --- |
| `make test` | All existing component suites plus CI gate fixtures |
| `make test-desktop test-desktop-canvas` | Native desktop and canvas suites, conditional on `desktop/` |
| `make coverage-desktop` | All desktop JavaScript source/build code under coverage, conditional on `desktop/` |
| `make typecheck` | TypeScript `allowJs`/`checkJs` and Pyright, reject new diagnostics |
| `make coverage` | Run suites under coverage and enforce floors |
| `make secrets` | TruffleHog with `--fail --no-verification --fail-on-scan-errors` |
| `make monitoring-coverage` | Check manifest completeness and actual signal emission |
| `make actionlint` | Require actionlint and validate Actions syntax, expressions, and shell snippets |
| `make ci` | All of the above |

`BASE=origin/main HEAD=HEAD` is the local security range. Override both, for
example `make secrets BASE=main HEAD=HEAD`. Missing refs fail. CI validates the
event's base/head commit SHAs and uses the PR base or push's `before`; an initial
push scans full reachable history. The local wrapper requires real base/head
commits and reports an empty range explicitly.

Observability validation runs the existing policy suite and parses dashboard
JSON. It validates Compose and collector configuration when those tools are
installed, and reports explicit skips when they are absent. It does not start
containers. These optional validation skips are not claims of runtime stack health.

## Components and measured baselines

The baseline is measured on main `f5fb338`, which includes desktop, durable
voice inbox delivery, canvas, and live settings. Cloud-worker tests live under
`executors/tests/` and run with the Python suite. Selected native desktop checks run on macOS;
no-op desktop checks and voice-only canvas tests run on Ubuntu. The directory
existence skip remains available for branches without `desktop/`.

Measured on 2026-12-03 with Node 22.22.2 and Python 3.12.15:

| Component | Passing tests | Line coverage | Branch coverage | Enforced line / branch floors |
| --- | ---: | ---: | ---: | ---: |
| Voice | 429 | 97.10% | 88.03% | 97% / 88% |
| Desktop | 74 | 56.64% | 81.54% | 56% / 81% |
| Executors | Python suite: 85 total | 84.97% | 71.54% | 84% / 71% |
| Cloud-worker | Included in Python suite | 52.14% | 48.21% | 52% / 48% |
| Observability policy | 4 | Configuration assertions, no separate producer | Not applicable | Policy assertions |

Voice also enforces statement coverage >=97% and function coverage >=96%
(measured 97.10% and 96.96%). Desktop statement/function floors are 56%/76%
(measured 56.64%/76.97%). c8 includes all voice source, hooks, spike scripts and
`voice/bin/` CLIs, and all desktop JavaScript source/build files, including files
not imported by tests. Python coverage includes every executor and cloud-worker
module, excludes test code, and enables branch measurement. The untested worker
deploy/teardown commands count toward its floor. The floors in
`scripts/coverage-thresholds.json` are rounded down from these measurements.
Summaries print in every coverage job; raw reports stay in ignored `coverage/`.
New source files are included automatically. Browser-inline client code remains
outside Node coverage; these numbers do not claim a browser walkthrough.

JavaScript configs use `tsc --noEmit`, `allowJs`, and `checkJs`; Node declarations
are a dev dependency and new instrumentation code uses JSDoc. Desktop's config
is `scripts/desktop-jsconfig.json` so adding it never creates a false placeholder
`desktop/` directory. `pyrightconfig.json` checks executor/worker production code
on Python 3.12/Linux. Typecheck uses `.venv` with Python 3.12.15 and
boto3/botocore 1.44.18, and the npm lockfile pins Pyright 1.1.414. It prints and
checks the environment before running. The earlier local check resolved system
Python 3.9 without these SDKs, while CI resolved the SDK imports and exposed a
nullable frozen token. The token result now has an explicit None guard.
[Pyright import resolution](https://github.com/microsoft/pyright/blob/main/docs/import-resolution.md)
explains why pinning only the target `pythonVersion` did not fix package lookup.

The root baseline in `scripts/typecheck-baseline.json` is **200 errors**:
**190 voice, 10 executors, zero additional observability/worker errors**. The
separate desktop baseline is **52 errors**: 51 in `desktop/src/` and one in
`desktop/scripts/`. Shared imported files are counted once. The ratchet compares
file, diagnostic code, message, and multiplicity without line numbers. New
errors fail even if an unrelated fix keeps the total unchanged. After fixing
debt, run `node scripts/typecheck.mjs --update-baseline` and/or
`--update-desktop-baseline`, review the decrease, and commit it.

### Baseline reset after the reviewed code landed

The owner explicitly chose to land the reviewed components first and baseline
CI on that code. Rebasing onto `f5fb338` preserves main's application code. The
root type baseline therefore increases **119 -> 203**; desktop stays **52**.
Voice line/statement floors deliberately decrease **98 -> 97**, and its branch
floor decreases **89 -> 88**. Its function floor increases **94 -> 96**. All
executor, worker, and desktop floors stay unchanged. These are disclosed resets
to today's measured code, not extra margin below the rounded measurements.
PR #2's pinned SDK environment and token guard subsequently reduced the root
baseline **203 -> 200** by resolving three missing-import diagnostics.
The earlier scratch integration failure is superseded by this approved reset.

## Secret scanning

Python test and coverage jobs also install TruffleHog 3.99.9 from its official
Linux release tarball. `scripts/install-trufflehog.sh` verifies the embedded
SHA-256 checksum from the published release manifest before installing it.
This supplies the real scanner required by the quarantine regression.

TruffleHog uses its official action pinned to v3.99.9's commit and an explicit
binary image version. It runs `git --since-commit BASE --branch HEAD --fail
--no-verification --no-update --fail-on-scan-errors`. The local target runs the
same binary flags. Existing fake-secret `trufflehog:ignore` comments remain.
[Upstream documentation](https://github.com/trufflesecurity/trufflehog/tree/v3.99.9)
describes the range options and line-level ignore tags. Detection runs without
credential verification against external providers. Scanning is limited to the selected commit range.

## Monitoring coverage: proposal and implementation

**Decision:** Use an enumerated manifest plus emission assertions now. SDK
in-memory export assertions are established practice; requiring every route and
state transition to declare coverage is a custom repository policy, not a
universal standard. [OpenTelemetry's trace test package](https://pkg.go.dev/go.opentelemetry.io/otel/sdk/trace/tracetest)
provides in-memory exporters for testing instrumentation. OpenTelemetry's
[Weaver proposal and tools](https://opentelemetry.io/blog/2025/otel-weaver/)
validate semantic-convention registries and live telemetry, including coverage;
[spancheck](https://github.com/jjti/go-spancheck) is a narrower established linter
for unclosed spans and optional status/error checks. These tools do not directly
enumerate this application's custom delivery and executor states.

A credible counterargument appears in the
[Google Testing article on change-detector tests](https://testing.googleblog.com/2015/01/testing-on-toilet-change-detector-tests.html):
tests that restate implementation can fail on harmless refactors without proving
behavior. Our static enumeration has that cost. Emission assertions therefore
check signal type/name rather than call order or every attribute. Parser tests
and empty-component guards reduce silent gaps, but the enumerators are heuristic
and must evolve when code adopts a different routing or event declaration style.
This is evidence that declared instrumentation emits, not proof of useful alerts,
correct sampling, production ingestion, or end-to-end system health. The
[OpenTelemetry Demo's backend tests](https://opentelemetry.io/docs/demo/tests/)
cover another layer; they require a running stack and are outside this gate.

`observability/instrumentation.json` records **3/98 (3.06%) covered** and
**95 pending**, with reasons. Enumeration includes all **22 voice method/route
pairs**, including GET and POST `/api/settings`, four hook endpoints, and all
six delegated canvas routes. It also includes durable inbox states and delivery
events, canvas transitions, transport phases, settings change/rejection events,
bridge/session/alert/hook points, executor run states/phases, and worker routes.
The covered points remain the real span, counter and log export primitives.
Production call sites remain pending until OTLP wiring exists; JSONL or local
SSE alone does not count. No covered point was removed or downgraded in this reset.

`make monitoring-coverage` runs tests and prints per-component coverage. Covered
scenarios invoke real telemetry code against an in-memory OTLP/HTTP receiver on
an ephemeral loopback port. A covered point fails if its declared signal does
not arrive. Negative tests disable the endpoint and change the expected signal
to prove that silence fails. Missing or stale manifest entries also fail.

CI compares with `MONITORING_BASE_REF` set to the PR base or push's `before`.
Covered-to-pending downgrades fail unless explicitly acknowledged with a reason
in `allowed_downgrades`. Invalid refs and malformed baseline manifests fail.
A valid base with no manifest reports a first-addition skip; the exact 40-zero
initial-push sentinel also skips. The local default is `origin/main`, then `main`.
When wiring a producer, add a scenario that exercises the real behavior and mark
its point covered. `node observability/monitoring-coverage.mjs --skeleton` prints
pending stubs for newly discovered points. The full research and enumerator
mapping are in [monitoring-coverage-design.md](monitoring-coverage-design.md).

## Conditional desktop gates

Desktop jobs are wired now without adding a placeholder `desktop/` directory.
`make setup` installs desktop packages only when that directory exists. Packages
are installed with lifecycle scripts disabled and `ELECTRON_SKIP_BINARY_DOWNLOAD=1`;
the package supplies Electron declarations without downloading its runtime.
A present directory with missing dependencies fails explicitly.

When desktop inputs change, native tests and coverage run on `macos-15` because `make test` compiles the Swift
push-to-talk helper. The canvas target calls the component's `make test-canvas`
when the sibling voice canvas suite exists. Otherwise it runs the desktop canvas
suite and explicitly reports the absent voice suite. JS type checking runs on
the normal quality job after dependency setup, using
`scripts/desktop-jsconfig.json` and a separate **52-error** desktop baseline.
This keeps the 200-error root baseline separate. Updating the desktop baseline uses
`node scripts/typecheck.mjs --update-desktop-baseline`.

The desktop source on the rebased main was measured directly in this checkout.
All 20 desktop JavaScript source/build files count toward coverage. The untested
main process, preloads, browser host/settings scripts, and lint script explain
the low line coverage; native packaging and a live Electron UI are outside these
assertions. The GitHub macOS runner itself has not been run locally.

## Follow-ups

Work down type debt by package, largest first: voice (190), desktop (52), then
executors (10). Fix the cause, reduce the relevant baseline, and keep new
occurrences blocked. Observability and cloud-worker have no additional type debt.

Add tests for the unexercised desktop entry points and worker deployment code,
then raise each component's coverage floors as the tests land. Wire pending
instrumentation points into OTLP and promote them to covered only after their
real-path emission scenarios pass.

The settings live-reload test polls observed state until a monotonic deadline
instead of counting fixed sleeps. File mutations run once; tests are not retried.
This handles delayed filesystem notifications under parallel test load.
