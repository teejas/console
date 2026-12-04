# Executors

Python 3.11+ implementation supporting two transports under
one `ExecutorTransport` contract:

- **Laptop transport (`LaptopTransport`):** launches **interactive** Claude Code
  (`claude`) or Codex (`codex`) sessions via `hc` in a fresh git worktree off
  freshly fetched `origin/main` of an already-trusted main checkout, visible in
  Herdr under `orch`. Sessions inherit the laptop's configured permissions
  unchanged (no `env -i`, no `--restricted`, no CLI deny overrides, no `-s`
  sandbox override). Commits stay on `exec/<run_id>` in the worktree for the
  operator's walkthrough in the Herdr Changes panel before any manual push.
- **Cloud transport (`CloudTransport`):** optional direct Mini AgentCore microVM
  sandbox for untrusted work (PR heads, forks, foreign refs, non-allowlisted
  repos). Keeps the headless `exec_runner.py` + `quarantine.py` (with
  `trufflehog`) contract unchanged. Untrusted work never falls back to the
  laptop. See the [cloud POC run instructions](../cloud-worker/README.md); IAM
  is provisioned separately through reviewed IaC, and deployment helpers only
  print non-IAM commands.

`opencode`, non-empty `creds`, and caller-supplied `trust` are rejected.

## Verify locally

Run `make setup` at the repository root first, then `make test`, `make lint`,
or `make check` here. The Makefile prefers the root `.venv`, then an
installed Python 3.12 (including an offline uv-managed runtime); override with
`make PYTHON=/absolute/path/to/python3.11 test` when needed. Unit tests mock
`hc`, `git`, settings reads, secret scanning, and harnesses — no live laptop or
cloud calls are made in tests. Offline integration tests use local Git, an
installed `trufflehog` (verification and updates disabled), and Python sleeper
processes. `make smoke` prints a reminder; it never starts a live run.

Runtime dependencies are pinned in `requirements.in` and locked in
`requirements.txt`: `jsonschema` enforces the published contracts, and
`rfc3339-validator` enables the `date-time` format check. The cloud launcher
passes this lockfile to `uv`, and the worker image installs it alongside both
schemas. For a standalone executor host, install with
`python3.12 -m pip install -r executors/requirements.txt`. Regenerate the runtime
lock from the repository root with `uv pip compile executors/requirements.in
--python-version 3.12 --universal --no-header --no-annotate --output-file
executors/requirements.txt`, then regenerate the CI lock as described in
[CI documentation](../docs/ci.md).

## Contract and components

- `task.schema.json` and `result.schema.json`: `jsonschema` validates task and
  result fields, required keys, and formats, including timezone-bearing RFC 3339
  timestamps. Wire results must include `usage` (explicit `null` is allowed);
  omitted fields never acquire dataclass defaults during deserialization.
  `TaskSpec` also validates
  UTF-8 byte limits (brief 1 MiB), canonical UUID and `exec/<run_id>` branch,
  `harness` in `{"claude", "codex"}` (with pinned Claude or Codex/OpenAI model
  IDs; aliases are rejected), and empty `creds`. `RunResult` allows `null` for
  `patch_sha256`, `patch_bytes`, `patch_path`, `usage`, and `exit_code` on
  interactive laptop runs, plus optional `diff_stat`, while cloud/headless runs
  still populate and verify the patch hash, byte length, and usage.
  Optional `traceparent` (W3C version 00) and `correlation_id` fields remain
  strictly validated. A valid Bash `TRACEPARENT` overrides both caller-supplied
  fields, deriving `correlation_id` from its trace ID; absent or invalid
  environment headers preserve caller values. Interactive laptop launches pass
  the validated task parent and the explicit allowlist of loopback OTLP settings
  with `/usr/bin/env` while retaining the laptop's environment and configured
  permissions. Content flags and telemetry headers are never forwarded from the
  control plane. Cloud tasks retain trace IDs in JSON only. See
  [local observability](../observability/README.md) for the telemetry allowlist,
  opt-in collector templates, dashboard definitions and held voice wiring.
- `contract.py`: `ExecutorTransport.start/stream/status/cancel/collect/cleanup`,
  `RunHandle`, `RunState` (including `BLOCKED`), and an atomic, locked
  `StateStore`. `starting` is persisted before any remote mutation. A dropped
  `starting`/`running`/`blocked` run becomes `outcome_unknown`; only
  reconciliation can resume it. Retrying the same `run_id` never launches twice.
- `transports.py`: derived-trust routing (`ExecutorRouter`) and the interactive
  `hc` laptop transport (`LaptopTransport`):
  - Resolves `<LAPTOP_HOME>` once via `hc exec --on <LAPTOP_HC_MACHINE> -- printenv HOME`
    and constructs every remote path (`<main_checkout>`, `<worktree>`, `<worktree>/.exec`)
    as an absolute POSIX path (`~` and `..` are rejected).
  - Performs a **read-only** pre-launch trust check against the main checkout
    (`<LAPTOP_HOME>/.claude.json` → `projects["<main_checkout>"].hasTrustDialogAccepted === true`
    for Claude Code; `<LAPTOP_HOME>/.codex/config.toml` → `[projects."<main_checkout>"]`
    with `trust_level = "trusted"` for Codex). Aborts with `MAIN_CHECKOUT_UNTRUSTED`
    if untrusted; never writes trust records and never passes `--trust-workspace`
    or `CLAUDE_CODE_SANDBOXED`.
  - Fetches `+refs/heads/main:refs/remotes/origin/main` + pinned `base_sha`,
    creates `<LAPTOP_HOME>/.worktrees/<repo>/exec/<run_id>` with hooks disabled
    (`core.hooksPath=/dev/null`), and excludes `/.exec/` via the repository's
    `git info/exclude` so brief/report files stay inside the trusted worktree
    without touching `.gitignore` or needing `--add-dir`.
  - Writes `<worktree>/.exec/brief.md` (`0600`) via `hc file write` and launches
    `hc run --bg --json --on <LAPTOP_HC_MACHINE> --cwd <worktree> --name exec-<short_id> --outlive-parent`
    (keeping default `--parent` and omitting `--no-notify`, with **no `--add-dir`**) with:
    - Claude Code: `claude --model <pinned-model> "<first-message>"`
    - Codex: `codex --no-daemon -c features.computer_use=false -c features.browser_use=false -m <pinned-model> "<first-message>"`
      (`--no-daemon` keeps Codex commands inside `hc`, and disabling
      `features.computer_use` / `features.browser_use` prevents automated runs
      from inheriting desktop GUI/browser control)
    Optional `harness_bins` in config (`{"claude": "/abs/path/claude", "codex": "/abs/path/codex"}`)
    overrides the bare binary names with validated absolute laptop paths (for
    installs outside `hc run`'s default `PATH`, such as nvm). If a harness
    binary cannot be launched (`hc run` failure, missing terminal, exit `127`,
    or `command not found` on screen), the run fails with
    `outcome="harness_not_found"` / `error_code="HARNESS_NOT_FOUND"` naming the
    binary instead of staying `outcome_unknown`.
    where `<first-message>` directs the agent to read `<worktree>/.exec/brief.md`,
    never commit `.exec/`, commit on `exec/<run_id>` (no AI trailers; never push
    or open a PR before the operator's walkthrough in the Herdr Changes panel),
    write `<worktree>/.exec/report.md`, and report back via `hc send <MINI_HC_MACHINE>/<orch_tid> "..."`.
  - **Residual risk:** because laptop sessions run with the laptop's configured
    permissions unchanged (no CLI deny overrides), *"never push or open a PR
    before the operator's walkthrough in the Herdr Changes panel"* is
    prompt-enforced rather than permission-enforced. Mitigations are strict
    derived trust routing (allowlisted repos + `origin/main` ancestry only),
    live Herdr visibility, and operator review.
  - **`blocked` surfacing:** detects OSC 7501 `status.state === "blocked"` via
    `hc get --json` as well as pre-first-turn modal dialogs while `status` is
    `null` (or non-working with no turn yet) by reading the non-scrolling visible
    screen with `hc read --lines 0`, and surfaces the prompt + Herdr terminal name
    (`exec-<short_id>`) without ever calling `hc send --force` or answering
    prompts. State and blocked events retain only the last five screen lines,
    capped at 200 characters per line, to preserve recent prompt context without
    retaining unrelated terminal output. Error state uses the same bound.
  - **Done detection & collection:** detects completion via child `hc send`
    report (`mark_reported()`) or `status.state` in `{"done", "idle"}` after
    turn advancement past launch delivery (top-level `turn`, with nested
    `status.turn` as a compatibility fallback) with `<worktree>/.exec/report.md`
    present (or process exit with exit code `0` and `report.md`). If the
    operator steers interactively (`working`), waiting continues. `collect()`
    fetches `<worktree>/.exec/report.md` via `hc file read`, mirrors `report.md`
    and `result.json` to `~/.local/state/executors/runs/<run_id>/` and
    `~/handoff/executors/<run_id>/`, records `head_sha` and `diff_stat`, and
    leaves the terminal, worktree, and branch open for review.
  - **Cleanup order:** explicit `cleanup(handle)` refuses dirty worktrees
    (`DIRTY_WORKTREE`, never passing `--force` to `git worktree remove`) and runs
    in order: (1) `hc kill` if the session is `live` (confirming `finished`),
    (2) `hc rm`, (3) `git -c core.hooksPath=/dev/null worktree remove <worktree>`,
    and (4) `git -c core.hooksPath=/dev/null branch -D exec/<run_id>` (strictly
    gated on `branch.startswith("exec/")`).     Runs that failed before `worktree add` skip the `git` worktree/branch steps
    while still cleaning up any terminal or run directory. Runs with no terminal
    (`outcome_unknown` or launch-failed) can be cleaned up with
    `cleanup(handle, dismiss_failed=True)` to remove their worktree and
    `exec/<run_id>` branch (still refusing non-`exec/` branches).
- `exec_runner.py` & `quarantine.py` (**cloud transport only**): headless
  Claude Code wrapper (`env -i`, restricted tools, process-group watchdog,
  post-agent pinned Git, binary patch export) and Mini-side detached-worktree
  quarantine apply + `trufflehog` secret scan. Not used for laptop runs.
- `cloud_transport.py`, `cloud_invoke.py`, `cloud_protocol.py`: direct Mini
  AgentCore cloud transport and wire protocol (unchanged).

Example control-plane construction:

```python
from executors.exec_runner import load_executor_settings
from executors.transports import ExecutorRouter, LaptopTransport, repositories_from_settings

settings = load_executor_settings()
repos = repositories_from_settings(settings)
laptop = LaptopTransport(repos, settings=settings)
router = ExecutorRouter(repos, laptop, settings=settings)
# router.start(TaskSpec.from_dict(task_json)) is a live action, not part of tests.
```

Mini state defaults to `~/.local/state/executors/runs/<run_id>/`; collected
reports and results are mirrored to `~/handoff/executors/<run_id>/`. Laptop
worktrees live under `<LAPTOP_HOME>/.worktrees/<repo>/exec/<run_id>`, with
per-run `brief.md` and `report.md` inside `<worktree>/.exec/` (excluded via
`git info/exclude`). A failed worktree is retained until explicit
`cleanup(handle, dismiss_failed=True)`. Successful cleanup requires `collect()`
first.

## Manual live smoke test (Orch and operator only)

Do not run this during automated tests. Perform these steps manually on a
disposable private smoke repository (`<GITHUB_OWNER>/executor-smoke`,
allowlisted in local `config.local.json`, never pushed):

1. **Main-checkout trust check (negative, then manual trust):**
   - Before accepting trust in `<MAIN_CHECKOUT>` on `<LAPTOP_HC_MACHINE>`,
     verify `LaptopTransport.start()` aborts with `MAIN_CHECKOUT_UNTRUSTED` and
     makes zero writes to `~/.claude.json` or `~/.codex/config.toml` and creates
     no worktree.
   - On `<LAPTOP_HC_MACHINE>`, open Claude Code (`claude`) and Codex (`codex`)
     once in `<MAIN_CHECKOUT>` and accept trust manually.
2. **Interactive Claude Code run:**
   - Dispatch a trivial task on a freshly fetched `origin/main` commit of
     `<GITHUB_OWNER>/executor-smoke` with `harness="claude"` and a pinned
     Claude model ID: *"Add `smoke-claude.txt`, commit on `exec/<run_id>`,
     write `<worktree>/.exec/report.md`, and report via `hc send <MINI_HC_MACHINE>/<orch_tid>`."*
   - Confirm:
     - Fresh worktree created under `<LAPTOP_HOME>/.worktrees/<repo>/exec/<run_id>`
       with `/.exec/` excluded in `git info/exclude` and `brief.md` inside
       `<worktree>/.exec/brief.md`.
     - All remote paths are absolute `<LAPTOP_HOME>/...` with zero `~` and no
       `--add-dir` flag (no "Adding a new directory" trust prompt).
     - Session `exec-<short_id>` is visible under `orch` in Herdr.
     - If any permission/dialog prompt appears (including pre-first-turn when
       `hc get` reports `status: null`), `orch` surfaces the prompt and terminal
       name without answering it; operator clears it in Herdr.
     - Commit lands on `exec/<run_id>` (without `.exec/`),
       `<worktree>/.exec/report.md` is mirrored to Mini
       `~/handoff/executors/<run_id>/report.md`, `collect()` records `head_sha`
       and `diff_stat` with `patch_sha256=None` / `usage=None`, and
       cross-machine `hc send` arrives at `orch`.
   - Complete a walkthrough in the Herdr Changes panel (and optional local
     `trufflehog` scan), without pushing.
   - Run `cleanup(handle)` and verify order: `hc kill` → `hc rm` → worktree
     removed (no `--force`) → `exec/<run_id>` branch deleted.
3. **Interactive Codex run:**
   - Repeat step 2 with `harness="codex"` and a pinned Codex model ID
     (`--no-daemon`, no `-s` override, no `--add-dir`), verifying `[projects."<MAIN_CHECKOUT>"]`
     trust inheritance from `<LAPTOP_HOME>/.codex/config.toml`, commit on
     `exec/<run_id>`, `report.md` collection, cross-machine `hc send`,
     walkthrough in the Herdr Changes panel, and full `cleanup(handle)`.

## Private target configuration

Python target settings use private JSON files plus environment selection. Copy
`config.example.json` to `config.local.json`, fill `laptop_machine`,
`mini_machine`, `orch_terminal` (or `orch_address`), repository trust, Git
hosts, path bindings, and Git author, then set mode `0600`.
`EXECUTOR_CONFIG_FILE` selects another file. A missing or insecure config fails
closed; no private repository or machine is a built-in fallback. Use
`load_executor_settings()` and `repositories_from_settings(settings)` for
bindings, or pass explicit bindings/settings to the transport.

The AgentCore invocation and print-only deployment files use the same JSON
mechanism: fill `cloud.example.json` and `cloud-worker/config.example.json` in
ignored `*.local.json` files. Keep actual credentials in the standard provider
store, never in these files.
