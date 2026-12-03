# Executor milestone 1

Python 3.11+ standard library implementation; quarantine scanning requires
trufflehog. Claude Code is the sole enabled harness.
Codex, opencode, non-empty `creds`, and caller-supplied `trust` are rejected.
CloudTransport is the optional direct Mini AgentCore POC; it rejects work until
configured. Untrusted work never falls back to the laptop. See the
[cloud POC run instructions](../cloud-worker/README.md); IAM is provisioned separately through your own reviewed IaC, and deployment helpers only print non-IAM commands.

## Verify locally

Run `make test`, `make lint`, or `make check` here. The Makefile uses an installed
Python 3.12 (including an offline uv-managed runtime); override with
`make PYTHON=/absolute/path/to/python3.11 test` when needed. Unit tests mock hc,
git, secret scanning and the harness. Offline integration tests use local Git,
an installed trufflehog (verification and updates disabled), and Python sleeper
processes. The standalone runner hash test executes only `--sha256` locally. `make smoke` prints a reminder; it never starts a live run.

## Contract and components

- `task.schema.json` and `result.schema.json` describe contract v1. `TaskSpec`
  validates types, UTF-8 byte limits, the canonical UUID/`exec/<run_id>` branch,
  a full Claude model ID with or without a date suffix (aliases are rejected),
  and M1 harness/credential restrictions without dependencies.
  Optional `traceparent` (W3C version 00) and `correlation_id` fields are strictly
  validated; a valid Bash `TRACEPARENT` environment variable takes precedence and
  overrides both caller-supplied `traceparent` and `correlation_id` (setting
  `correlation_id` to the environment trace ID), while absent or invalid
  environment headers preserve caller-supplied values. The laptop harness receives the validated task parent plus an
  explicit allowlist of loopback OTLP settings through `env -i`; content flags
  and telemetry headers never pass through. Cloud tasks retain IDs in JSON only.
  See [local observability](../observability/README.md) for the env allowlist,
  opt-in collector templates, dashboard definitions and held voice wiring.
- `contract.py`: `ExecutorTransport.start/stream/status/cancel/collect/cleanup`,
  `RunHandle`, `RunState`, and an atomic, locked state store. Starting is persisted
  before remote mutation. A dropped starting/running run becomes outcome_unknown;
  only reconciliation can resume it. Retrying the same run never launches twice.
- `exec_runner.py` is self-contained and copied unchanged to the host. It checks
  repo origin, main ancestry, pinned HEAD and clean status again; invokes Claude
  under `env -i`, restricted file tools and strict MCP settings; kills the entire
  harness process group on HUP/TERM/cancel/timeout. An independent watchdog also
  stops the group if the runner dies, including SIGKILL. It sends SIGTERM and
  allows up to two seconds for exit before SIGKILL, stopping early when the group
  has exited. Post-agent Git pins the
  original gitdir/worktree, rejects a changed `.git` file, scrubs the environment,
  and disables hooks, fsmonitor, external diff, text conversion and filters. It
  captures binary patches and usage, and atomically renames result.json last. Limits: brief 1 MiB, report
  512 KiB, patch 5 MiB, tail-rotated events 20 MiB.
- `transports.py`: derived-trust routing and the hc-only laptop transport. Configure
  a Repository binding for each enabled allowlisted key (`console`, `example-org/project`)
  and a pinned laptop Python path. Paths can be absolute or relative to the laptop
  HOME; `~` and parent traversal are rejected. HOME is resolved once. Python is
  checked for 3.11+ and every hc exec has an explicit timeout. The fetch includes
  `+refs/heads/main:refs/remotes/origin/main` and the pinned SHA. Runner content is
  read and hashed before replacement; an old runner is never executed to verify
  its version. Artifact reads use bounded, binary-safe `hc exec` streams; remote
  terminal reconciliation trusts the server task-label filter even when rows omit
  labels. Only the executor worktree must be clean; the main checkouts may have
  local edits. Launch uses the absolute Python interpreter, not an executable bit.
- `quarantine.py`: validate hash/size, apply with `am --no-3way` in a disposable
  worktree, inspect changed paths and actual tree modes, and run trufflehog with
  verification/update disabled. Every git call disables hooks and fsmonitor.
  Denied paths are compared case-insensitively and only among changed paths;
  `.github` and `.gitignore` are allowed. Symlink/submodule additions are rejected;
  executable files, workflow changes, execution configuration and package lifecycle
  scripts (`preinstall`, `install`, `postinstall`, `prepare`) are flagged. Mise
  auto-loading paths (`mise.toml`, `.mise/`, `.config/mise*`) are also denied.
  A successful ApplyReview keeps the quarantine for Tejas's walkthrough; cleanup
  removes it. This does not merge into main or push anything.

Example control-plane construction (configure the actual laptop interpreter and
checkout locations before the manual smoke):

```python
from pathlib import Path
from executors.transports import ExecutorRouter, LaptopTransport, Repository
from executors.exec_runner import load_executor_settings
from executors.transports import repositories_from_settings
settings = load_executor_settings()
repos = repositories_from_settings(settings)
laptop = LaptopTransport(repos, python_path="/absolute/pinned/python3.12", settings=settings)
router = ExecutorRouter(repos, laptop, settings=settings)
# router.start(TaskSpec.from_dict(task_json)) is a live action, not part of tests.
```

Mini state defaults to `~/.local/state/executors/runs/<run_id>/`; verified artifacts
are mirrored to `~/handoff/executors/<run_id>/`. Laptop state uses its own resolved
HOME under `.local/state/executors/runs/`, with worktrees under `.worktrees/`.
A failed worktree is retained until explicit dismissal. Successful cleanup requires
collection first. Terminal states stay final; missing/ambiguous reconciliation
records remain outcome_unknown and require a new run_id for an authorized retry.

## Manual live smoke: Orch and Tejas only

Nothing in this implementation task deploys the runner, contacts the laptop or
starts a real harness. First verify subscription/keychain access on the laptop
under the same scrubbed environment and a full pinned model ID in `MODEL`:

```sh
env -i HOME="$HOME" USER="$USER" LOGNAME="${LOGNAME:-$USER}" PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin" LANG="${LANG:-en_US.UTF-8}" TERM=dumb TMPDIR="${TMPDIR:-/tmp}" AWS_CONFIG_FILE=/dev/null AWS_SHARED_CREDENTIALS_FILE=/dev/null KUBECONFIG=/dev/null GIT_CONFIG_COUNT=2 GIT_CONFIG_KEY_0=credential.helper GIT_CONFIG_VALUE_0= GIT_CONFIG_KEY_1=remote.origin.pushurl GIT_CONFIG_VALUE_1=no_push ENABLE_CLAUDEAI_MCP_SERVERS=false CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 claude -p --model "$MODEL" --restricted --strict-mcp-config --tools Read,Edit,Write,Glob,Grep --output-format stream-json --verbose --permission-mode acceptEdits --permission-prompts none --no-session-persistence 'Reply exactly executor-auth-ok. Do not use tools.'
```

Keychain access under the laptop's hc core is unverified. If the probe fails,
resolve host authentication with Orch/Tejas before enabling live runs; M1 does not
forward an ambient OAuth token or accept business credentials. Any OAuth fallback
is a separate explicit host-authentication setup. Do not place tokens in task JSON.
Then use one disposable console branch at a clean, freshly fetched main ancestor,
collect and quarantine the patch, require trufflehog on the Mini, and walk through
it before Tejas performs any manual push. Never smoke-test an untrusted PR head.

References: [executor API](contract.py), [task schema](task.schema.json),
[result schema](result.schema.json), and
[Claude headless CLI](https://code.claude.com/docs/en/headless.md).

## Private target configuration

Python target settings use private JSON files plus environment selection. Copy
`config.example.json` to `config.local.json`, fill the machine, repository trust,
SSH host policy, path bindings and Git author, then set mode 0600.
`EXECUTOR_CONFIG_FILE` selects another file. A missing/insecure config fails
clearly; no repository or machine is a built-in fallback. Use
`load_executor_settings()` and `repositories_from_settings(settings)` for bindings,
or pass explicit bindings/settings to the transport. The laptop transport sends
that reviewed configuration beside each task and starts the copied runner with
`--config`, so both hosts apply the same trust policy.

The AgentCore invocation and print-only deployment files use the same JSON
mechanism: fill `cloud.example.json` and `cloud-worker/config.example.json` in
ignored `*.local.json` files. Account, region, expected identity, profiles,
resource names, role ARN and author are required target data. Examples do not
contain working deployment identifiers. Keep actual credentials in the standard
provider store, never these files. Runtime cloud region and author are supplied
by deployment config; all model calls retain the pinned model selection.
