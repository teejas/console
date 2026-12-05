# console-exec

A Python CLI for managed Claude Code, Codex and opencode sessions on the local
host or a named `hc` machine, plus the optional headless AgentCore transport.
Runs have durable UUIDs, private state, explicit collection and cleanup, and
JSON output. The executor refuses trust, permission and question dialogs;
operators resolve them in the terminal.

## Install

The control host needs Python 3.12+. Targets need `hc`, Git, the selected harness,
and Python 3.9+ for isolated path and directory helpers. Node, Electron and the
voice server are not runtime dependencies.

```sh
uv tool install --editable /absolute/path/to/console/executors
# Or pin a public repository commit:
uv tool install 'git+https://github.com/teejas/console.git@<commit>#subdirectory=executors'
```

`pipx install /absolute/path/to/console/executors` also works. Package versioning
lives in `pyproject.toml`; a commit SHA pins a reproducible source revision.
The wheel includes both JSON Schemas, public config examples and the pinned
runtime requirements used by the cloud launcher. It excludes private config.

From a checkout with its root `.venv`, use `python -m executors` or
`executors/bin/console-exec`. The wrapper resolves symlinks before finding the
checkout and preserves the caller's cwd. `CONSOLE_EXEC_PYTHON` selects a Python
interpreter explicitly when needed.

## Private configuration

Copy `config.example.json` to a private file, replace placeholders, and set
permissions to `0600`. Lookup order is:

1. `--config <file>`
2. `EXECUTOR_CONFIG_FILE`
3. `~/.config/console-exec/config.json`
4. `executors/config.local.json` beside the installed module or source checkout

A preferred config that is insecure or invalid fails closed; the loader does
not silently fall back. Settings must be owned by the current user, regular
files, and inaccessible to group/other users. Keep credentials in provider
stores. Nonempty task `creds` and caller `trust` fields are refused.

Configure `trusted_repositories`, `repository_paths`, `git_hosts`, harness
binaries/defaults and targets. `default_target` selects trusted work, then
`laptop_machine`, then `local`. Named targets need a path in each repo's
`machines` map, with the legacy `laptop_path` fallback for `laptop_machine`.
Remote launches need `mini_machine`/`orch_terminal` or `orch_address`; local
launches use a bare coordinator address. Harness binary overrides must be
absolute paths.

Optional `state_root`, `handoff_root` and cloud `repo_root` are absolute control-host
paths. Defaults remain `~/.local/state/executors/runs` and `~/handoff/executors`.
Optional `cloud_config_file` selects a separate private cloud JSON file, relative
to the executor config file when necessary. See the [cloud instructions](../cloud-worker/README.md).
Saved per-run cloud configuration is used to inspect existing cloud runs.

## Launch and inspect

```sh
console-exec start --target local --repo fixture --harness claude \
  --model claude-sonnet-5-5 --role implementation --task 'review fixture' \
  --brief-file /absolute/path/to/brief.md
console-exec status <id>
console-exec ls --active --refresh
console-exec ls --repo fixture --target local --label role=implementation
```

Start prints `run_id`, state, transport/target, terminal, worktree/cwd, report
locations, labels, `primed`, `send_disabled` and bounded blocked context. IDs
accept full UUIDs or unambiguous prefixes of at least eight characters.
`--base-sha` supplies a pinned commit; otherwise the CLI fetches and resolves
`origin/main`. `--brief` supplies literal text instead of a file. Harness defaults
may provide a model and opencode agent; all model IDs must be pinned. Claude
aliases, provider aliases such as `provider/auto`, and `-latest` are refused.

Bare harness launches use:

- Claude: `--model` and `--settings` with `promptSuggestionEnabled=false`, plus
  operator-configured `claude_additional_dirs` (default `[]`).
- Codex: `--no-daemon`, pinned `-m`, and disabled computer/browser features.
- opencode: explicit `--agent` and provider/model; no `--auto` or permission bypass.

The initial brief is sent only after readiness and dialog checks. A blocked
start exits **0**, returns `state: "blocked"` and `primed: false`, and keeps the
same run ID. Inspect these fields after every start; surface the dialog to the
operator and avoid retrying with another UUID. `--fail-on-blocked` opts into exit
9. `--no-prime` launches without delivering the brief, and `--prime-timeout`
controls the readiness deadline.

```sh
console-exec send <id> --prime
console-exec send <id> -- 'next milestone brief'
console-exec mark-reported <id> --message 'report complete'
console-exec collect <id>
console-exec cleanup <id>
console-exec cancel <id>
```

`send --prime` is the sole initial-delivery path after a no-prime launch or
readiness timeout. It refuses `ALREADY_PRIMED`; normal send refuses `NOT_PRIMED`,
`RUN_BLOCKED` or `SEND_DISABLED`. Use `--` before option-shaped text such as `-h`.
Collection mirrors the report/result and keeps the terminal and worktree for
walkthrough. Cleanup requires collection after success, and retains failed runs
until explicit `--dismiss-failed`. It checks paths, Git status and branch before
terminal mutation, removes worktrees without force, and deletes only exec UUID
branches. Cancel affects unfinished runs; completed runs retain their final state.

`ls` reads local records by default. `--refresh` batches the hc terminal/machine
snapshots; null labels still require authoritative per-run label queries.
`--active` selects unfinished, uncleaned runs; omit it to include completed
sessions retained for walkthrough. Repeated `--state` filters are supported.
`report_exists` can be null when the remote artifact has not been inspected or
cannot be reached. Collected local report paths remain available after cleanup.

## opencode readiness and steering

opencode lacks the OSC status guard used by Claude/Codex. Priming requires both
the known empty `Ask anything` composer and `ctrl+p commands` footer, no detected
overlay/approval controls or busy spinner, and consecutive ready observations at
least one second apart. A footer alone proves nothing about an overlay. UI
changes or inconclusive screens leave the run unprimed; verify the installed
layout during the operator smoke check.

Effective agent permissions are inspected from the launch cwd. Any `ask` rule
sets `send_disabled`; standard opencode policies contain such rules, so start a
fresh run per milestone. An unverified policy also disables steering. Optional
`opencode_require_no_ask` refuses launch unless the policy can be verified free
of asks. For a deliberately configured no-ask policy, steering still checks a
fresh screen immediately before send; a residual read/send race remains without
native OSC permission status. The executor never force-sends or answers a dialog.

An unchanged opencode body can become `stale`; animated footer/spinner lines are
excluded from its hash. Staleness never marks a run successful. Completion needs
a reported signal plus the report, or a finished exit-0 session with its report.

## Worktree strategies

Each `repository_paths.<repo>.worktree` selects:

| Mode | Location and creation |
| --- | --- |
| `git` (default) | `<home>/.worktrees/<repo>/exec/<uuid>`, using hardened Git |
| `claude-dir` | `<repo>/.claude/worktrees/exec-<uuid>`, using hardened Git |
| `wt` | Operator tool prints a verified root under `<home>/.worktrees` |

`claude-dir` requires `.claude/worktrees/` to be ignored before creation. It never
runs repository hook settings or bootstrap scripts. Optional `copy_includes`
reads `.worktreeinclude` from the pinned base commit and accepts literal relative
files/directories that are gitignored in the destination. Links, escapes,
overwrites, `.git`/`.exec`, wildcards/negation and excessive copies are refused;
limits are 256 files and 5 MiB, with private destination modes.

`wt_bin` is an explicitly configured absolute executable implementing hook-free
`new <branch> --base <sha> --cwd <repo>` creation and path-only stdout. Git hooks
and related child settings are disabled; root, HEAD, branch, Git toplevel and
repository ownership must match before launch. The executor cannot certify an
arbitrary external tool's bootstrap behavior. Invalid/unverified output retains
its cleanup guard. Cleanup always uses Git and the persisted mode.

## Repository-free planners

```sh
console-exec start --no-worktree --cwd /srv/handoff/project --target local \
  --harness claude --model claude-sonnet-5-5 --role planning \
  --task 'review plan' --brief-file /absolute/path/to/brief.md
```

Set `allowed_handoff_roots` in private config first; it defaults to `[]`.
The cwd must resolve strictly below an allowed root, never the root itself.
This mode requires role `planning`, forbids repository/base/branch fields, and
refuses cloud targets. Startup never seeds Claude/Codex trust.

Artifacts live in `<cwd>/.exec/<uuid>` and labels carry canonical cwd instead of
repo/branch/worktree. Collection emits null SHA/patch fields without Git calls.
Cleanup uses no-follow directory FDs, removes only that UUID scratch directory,
and preserves sibling planners and project deliverables. Reports must be regular,
bounded files; linked reports and namespace swaps are refused.

## JSON and events

JSON is the default; `--human` formats ordinary results for reading. Errors are
structured JSON on stderr; runtime warnings are JSON log records there. Exit
codes are 0 success, 1 executor/I/O failure, 2 argument error, and 9 blocked send
(or opt-in blocked start). A blocked start keeps its JSON on stdout.

`console-exec stream <id>` always prints NDJSON `executor-event-v1` records with
`schema`, `type`, `run_id`, `transport`, and a UTC RFC 3339 `ts`. Legacy payload
fields remain present, including cloud `event_type` and allowed counts. The CLI
uses capabilities and the generic lifecycle/interactive contracts for operations;
future interactive backends can retain the same command grammar.

## Validation and operator smoke

Run root `make setup`, then `make ci`; executor-only checks are `make -C executors
check`. Tests mock backend calls and use temporary offline fixtures. Package
build/import/help checks need no Node/Electron setup, live harness or cloud call.
The secret scan and pre-push CI hook remain mandatory for publication.

Live smoke is for orch/operator only, outside automated tests: use a disposable
allowlisted repo, verify a blocked trust screen receives no input for each
harness, then manually resolve it and check priming, reports, collection and
cleanup on local and named targets. Include a repository-free planner, inspect
opencode's actual empty-composer/overlay layout, and confirm v4 hc/cloud records
route to their saved targets. Keep successful terminals/worktrees for walkthrough
until explicitly closed. No live server restart or coordinator-config migration
is performed by installing this package.
