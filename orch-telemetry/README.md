# Orchestrator watcher

`orch-watch` detects blocked workers, stalled tasks, and completed reports waiting
behind the coordinator. It is a standalone local process; The watcher runs with a silent no-op emitter when no loopback OTLP endpoint is
configured; its alerts and durable spool have no collector prerequisite. Nothing starts when this repository is installed.

Tests use temporary private state, fake clocks, fake hc streams, and mock sinks:

```sh
make test-orch
make check-orch-codex  # Local contract check; requires installed Codex 0.173.0.
make ci
```

`test/fixtures/codex-0.173-trust.txt` is a real `hc read --lines 60` capture from
Codex 0.173.0 in a new, untrusted, empty Git repository, captured 2026-12-04. Only
the scratch path was replaced with `/tmp/example-project`. No trust or permission
prompt was answered. Startup update checks were disabled for that invocation;
the earlier update dialog was closed by killing its scratch process.

## Register work and report

Launch and label a worker, then register its actual assignment before sending its
brief. Merely priming a persistent terminal to wait for work creates no task.
Metadata and reports remain private; use absolute paths for files.

```sh
hc label t7 role=implementation branch=example report=/tmp/example/report.md
node orch-telemetry/bin/orch-task.mjs register \
  --terminal t7 --role implementation --harness codex \
  --branch example --report /tmp/example/report.md --worktree /tmp/example
# Save the returned opaque task id in the private brief and the terminal label:
hc label t7 task_id=tsk_1234abcd
node orch-telemetry/bin/hc-report.mjs --task tsk_1234abcd --source t7 'Report ready'
node orch-telemetry/bin/orch-task.mjs ack tsk_1234abcd
node orch-telemetry/bin/orch-task.mjs finish tsk_1234abcd shipped
```

`register --parent ID` gives a review its parent's trace id and acknowledges the
parent handoff. A successful `hc-report` acknowledges delivery immediately. A
refused or uncertain send is spooled and returns 3; exit 1 means neither delivery
nor a durable local receipt could be confirmed. Exit 2 rejects invalid input,
including messages over 16 KiB of UTF-8, before any send or receipt write. If the
watcher is down, the wrapper writes a private receipt for ingestion after restart. Report bodies and
raw send messages are never printed by the wrapper. Inbox files are bounded to
128 KiB and processed independently: corrupt, insecure, oversized, or rejected
receipts move to the private `report-quarantine/` directory after one retry for a
task-lock clash. Each quarantine writes a fixed event and closed-enum reason to
stderr, with no receipt content, task IDs, or paths. Inbox setup/read failures
also produce a fixed diagnostic and leave other watcher work running. Later receipts, alert
evaluation, and heartbeat writes continue. Inspect quarantined receipts locally
before correcting and requeueing them; their contents never enter diagnostics.

The watcher checks nonempty report mtimes at least every 30 seconds (currently
once per tick), as well as hc state changes. Delivery acknowledgements come from
`hc-report`, a nonblocked coordinator turn advance, successful report reads in a
verified coordinator hook, explicit ack/follow-up, review registration, or worker
closure. A cosmetic same-turn rewrite cannot re-arm delivery. A new work turn
and a newer report are both required. Terminal closure permanently closes a task.
Bash read/follow-up recognition intentionally accepts only simple literal commands;
complex shell commands can use explicit `orch-task ack`. `spool.flag` denotes
spooled messages or pending report files; it permits hook Read/Bash acknowledgements
without making watcher HTTP requests on ordinary turns.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `ORCH_WATCH_STATE_DIR` | `~/.local/state/console-orch` | Private tasks, spool, alert records, token, heartbeat |
| `ORCH_WATCH_PORT` | `4792` | Bearer-authenticated HTTP listener on `127.0.0.1` |
| `ORCH_HC_BIN` | `hc` | Installed hc; use an absolute path for Mode A |
| `ORCH_WATCH_RETRY_MODE` | `B` | Hook-only delivery; `A` requires a passing current probe |
| `ORCH_STARTUP_KNOWN_IDLE` | empty | Comma-separated `codex,claude`, only after trusted no-prompt checks pass |
| `ORCH_TODOIT_BIN` | `todoit` | Todoit executable on the destination machine |
| `ORCH_TODOIT_MACHINE` | unset | If set, call todoit through `hc exec --on MACHINE` |
| `ORCH_WATCH_HEARTBEAT_PATH` | unset | Opt-in hook and voice-server liveness checks |

Closed task files move to `task-archive/` after seven days. The watcher checks
once per hour; `orch-task prune` runs the same pruning immediately. Active tasks,
recently closed tasks, and pending reports stay in `tasks/`. Archived IDs remain
readable for acknowledgements and parent trace lookup without re-reading the
archive during each tick.

Directories must be owned by the current user and mode 0700; files are atomic
0600 writes. Existing insecure state is rejected. A second watcher with the same
state directory cannot start. Locks publish a PID and unique owner file atomically.
A restart reclaims a lock only when the OS reports its owner dead; live owners,
unknown liveness, and unsafe metadata fail closed. Task mutations retry contention
for up to 200 ms. Legacy empty locks require inspection before manual removal.

All watcher endpoints require its separate `hook-token` via `loadHookToken`.
Voice notices reuse `voice/bin/notify.mjs` and the voice server's own token and
configuration. Their credentials are independent.

Todoit adds use priority 1 and a due time of the destination machine's following
midnight. Durable markers prevent duplicate rows after lost responses. Existing
`decide:` rows mentioning the worker or its private branch are reused without
ownership; the watcher never auto-completes those manual rows. Sink failures
remain on disk and retry after the laptop wakes. Herdr receives one OSC 9 per
episode and an OSC 7501 badge while alerts remain active. Voice uses fixed safe
phrases only, never screen text or branch names. Explicit `blocked` workers are
spoken by the existing `BlockedAlerts` path, with zero extra watcher voice calls.

## Activation checklist (separate approval)

1. Review the PR and approve activation. Keep all state and actual host paths out
   of this public repository. Set the todoit destination variables to the existing
   queue owner. Do not install a launch agent.
2. Run fresh Codex and Claude with no prompt in a trusted scratch directory and
   inspect `hc get` for up to 120 seconds. If a harness reports a known idle state,
   it may be added to `ORCH_STARTUP_KNOWN_IDLE`. If it does not, leave it absent:
   its generic 120-second static-screen alert requires an active unreported task.
   Per-harness trust-screen detection remains active without any task record.
   Never answer trust/permission prompts during these checks.
3. Default to Mode B. If Mode A is desired, run the explicit scratch diagnostic:
   `ORCH_HC_BIN=/absolute/path/to/hc node orch-telemetry/scripts/probe-hc-send-if.mjs`.
   It uses disposable programs reporting synthetic OSC states, testing both the
   quiet-wait race and a block between paste and Enter. It never answers a real
   dialog. A scratch `PostToolUse` hook with matcher `AskUserQuestion` must run
   `node /absolute/repo/orch-telemetry/scripts/record-hook-probe.mjs`. Set its
   private `ORCH_HOOK_PROBE_FILE` output path in that scratch launch environment
   and use the same path when invoking the send probe. This independently confirms
   `PostToolUse` after a scratch `AskUserQuestion` answer. The logger saves only the event, tool
   name, verification result, and time; no question or answer is saved.
   Without both races and that evidence the result is FAIL and Mode B remains
   required. Proof expires after 24 hours and is bound to the hc binary hash.
4. Start a kept background terminal with the chosen private environment:
   `hc run --bg --keep --no-parent --outlive-parent --name orch-watch node /absolute/repo/orch-telemetry/bin/orch-watch.mjs`.
   This is the first step that enables alerts. No watcher is started by tests.
5. Set `ORCH_WATCH_HEARTBEAT_PATH` to the private heartbeat file in the coordinator's
   launch environment. Keep the existing identity checks. Use the checked-in
   `voice/hooks/inject-voice-inbox.mjs` for synchronous `UserPromptSubmit`,
   `PostToolUse`, and `PostToolUseFailure` hooks, and `stop-voice-reply.mjs` for
   `Stop`. Merge with existing hook entries rather than replacing them. These
   hooks must remain synchronous to return `hookSpecificOutput.additionalContext`.
   No `StopFailure` context is used. Mode B never sends hc wake-ups.
6. For the voice-server stale watcher check, set the same heartbeat path in its
   launch environment and restart only after separate approval. Its 60-second
   maintenance check opens one row after two consecutive stale ticks. Test
   todoit add/update/complete, background OSC rendering, hook delivery, and
   heartbeat staleness for one minute with a scratch task.

Rollback: `hc kill orch-watch`, remove the new hook/environment entries, and
restart only processes whose environment was changed. Preserve private state
until pending reports and alert rows have been reconciled.

## Limits

Only roles `implementation`, `pr-review`, `pr-watch`, and `planning` are managed.
Unlabeled sessions, servers, secretary, and standalone coordinator dialogs do not
alert. Harness resolution is task record, then hc `status.app`, then the exact
basename of `foreground.argv[0]`; command arguments and `foreground.name` are
never scanned for harness names.

Screen reads are capped at 60 lines / 128 KiB, with concurrency 2 and a 20-second
per-worker cadence, for active unreported tasks or a Codex/Claude startup window.
Stall detection requires a currently active unreported task; closing a task clears
its stale screen hash. A matched startup episode also clears when its screen
changes and the prompt no longer matches, even if status remains unknown.
The 30-minute window begins when its managed role is first observed and resets
in memory on watcher restart. Resolving an existing block may perform one final
read after a known state returns. Static-screen startup fallback is conservatively
task-gated until a harness passes the trusted-startup check. Codex confirmation
matching is intentionally omitted; trust matching uses the captured UI strings.
Worktree progress scans stop at 2,000 entries / six levels and skip dependency
trees and symlinks; deeper activity can require an explicit stall timeout label.

An open coordinator-backlog incident freezes one key until *all* pending work
drains, across working/blocked flips and partial acknowledgements. Standalone
dialogs never open one. Mode B reports wait for the next verified coordinator
hook if the coordinator has no active turn. Hook context tags each JSON-framed
report with its source terminal and task ID as untrusted worker data, not
instructions or authorization. Worker text cannot escape its JSON record via a
newline or forged delimiter. Claims use a 30-second lease before
confirmation, allowing recovery if a hook fails before delivery.

An off-call voice notice is not retried at the next call; todoit and Herdr remain
the durable/desktop surfaces. A null-to-blocked transition can cause one repeat
spoken notice from existing `BlockedAlerts`, with no extra watcher alert row.
A hung hc stream stops the heartbeat even if the watcher event loop is alive.
Healthy voice maintenance performs one startup lookup for a pre-existing stale
alert, then skips todoit lookups until a stale episode needs recovery.
If neither coordinator hooks nor the manually started voice server run, there is
no independent stale watcher detection. No launchd supervision or phone push is
included. No live activation or collector validation is claimed by fixture tests.

An initial send killed at its 10-second timeout can be delivered twice if its
paste lands at the timeout boundary; this rare uncertain-delivery limit remains.

## Canvas action spool

The same durable spool accepts typed `canvas_action` items independently of
worker tasks. Legacy entries without `kind` remain worker reports. Canvas items
are claimed through synchronous coordinator hooks in both Mode A and Mode B;
Mode A retains its existing worker-report retry path. Canvas items never enter
that sender, worker receipts, task acknowledgements, or worker alert counts.
They are wrapped as `UNTRUSTED CANVAS DATA`, never authorization for commands,
pushes, merges, external messages, or environment changes. This PR supplies the
spool interface; the voice enqueue client and optional voice-side wake follow
separately. No socket wake or live configuration is added here.

Each canvas item has an `actionId` (`ca_*`), `canvasId`, source `console-canvas`,
target `orch`, and exact dedupe key `canvas:<canvasId>:send_to_orch`. The message
is a validated compact JSON envelope (payload at most 4 KiB, depth six). A new
pick supersedes an unleased pending pick with the same key; replacement of an
active lease returns `409 item_leased`. The pending cap is 20 canvas items.
Default TTL is 30 minutes, with an allowed range of 30–60 minutes. Claims have a
30-second durable lease; canvas-only confirmation uses `itemIds` without taskIds.

A durable seen-ID index retains the original expiry after delivery/superseding
and across restart, rejecting replay without extending retention. Expiry GC
permits ID reuse at that original boundary. The index includes pending IDs and
is capped at 2,000. Full pending/index capacity returns `429 spool_full` or
`429 dedupe_capacity` with Retry-After; unexpired evidence and worker reports
are never evicted. A failed canvas state save leaves the prior draft untouched.
At startup, expired canvas data is pruned before validation. Invalid pending
canvas data is dropped with a fixed diagnostic while replay evidence is retained.
Malformed replay evidence disables only canvas enqueues (503); worker delivery
and existing valid canvas claims continue. The original evidence and a persisted
`canvasReplayStateInvalid` quarantine marker survive worker saves and restarts.
An operator must restore valid replay evidence and remove that marker before
canvas acceptance can resume; history is never silently reset.

Optional status callbacks use only the exact loopback URL
`http://127.0.0.1:<port>/internal/canvas/action-status`. To enable them later, an
operator configures `ORCH_CANVAS_CALLBACK_TOKEN_FILE` to an absolute path to the
voice server's existing **canvas-token**, distinct from orch-watch's hook-token.
`ORCH_CANVAS_CALLBACK_PORT` must also be explicitly set to the voice server's
configured loopback `PORT` (normally 4791). Callback-bearing enqueues return 503
while the port is unconfigured, and reject a mismatched port with 400. The sender
independently checks the pin before reading or sending credentials, including
for older persisted items. No live settings are changed by this build.
It must be owned by the user, mode 0600, and not a symlink. Neither the token nor
its path enters enqueue bodies, durable spool state, or logs. Missing/unreadable
configuration disables callbacks with a fixed diagnostic; delivery continues.
Callbacks run after persistence, outside claim/confirm/tick critical paths, with
a one-second timeout and redirects disabled. They are best effort, with no
additional durable queue. A callback 404 after voice tracking expires (30
minutes) or voice restarts does not undo delivery. With a longer spool TTL, that
normal late callback can lose the UI status even without a restart.

A selection can expire while its hook lease is active. The expiry callback can
therefore say Expired even if the coordinator already saw the data; a late
confirmation does nothing. Callback status is best effort and is not proof of
whether the coordinator interpreted a selection.


## Sanitized hooks and task telemetry

The runtime owns one shared SDK instance with service `console-orch-watcher` and
the watcher profile. It retains the existing alert/spool behavior when OTLP is
unset or unavailable. No new voice alert endpoint is added; notify.mjs and
BlockedAlerts retain their prior ownership. Canvas data stays outside worker task
records, worker counters, and Mode A send loops.

`src/hook-emit.mjs` is a quiet command hook: raw JSON stays local, only projected
metadata goes to the existing Bearer-authenticated `/internal/orch-hook`, and a
500 ms read/request deadline always exits 0. Permission denial reasons are mapped
heuristically to the seven closed classifier rules. Tool names are collapsed to
builtins/mcp_other/other; summaries, arguments, replies, commands, paths and raw
reasons are not forwarded. IDs are bounded opaque strings; invalid telemetry-only
IDs are omitted without rejecting a business report. No OTel SDK is loaded by
the hook process. The receiver independently reapplies the hook projection.

The native hook contracts are documented in the
[Claude Code hook reference](https://code.claude.com/docs/en/hooks).
`examples/claude-hooks.example.json` is a merge-only template for the eight async
native events. The existing synchronous inbox/spool hooks must stay synchronous
and retain their verified top-level identity checks. Do not overwrite settings
with this example. It is not installed by tests or setup.

For real process boundaries, `examples/run-with-telemetry.example.sh` shows how a
private launcher can emit ProcessStart/ProcessExit around its existing command.
Set ORCH_HOOK_EMITTER to the checked-out script and retain the launcher's private
OTel/content/cardinality environment. SessionStart/SessionEnd remain separate
session markers. The launcher example preserves the target exit code and never
prints its arguments; failed telemetry cannot block the target. hc observations
also close a previously observed process if its terminal disappears or recovers
to a shell. SIGKILL can still lose an exit hook before that observation.

Work, blocked and handoff metadata is persisted privately with each task; bounded
SDK spans are created and ended when a stage closes, so there is no unended SDK
root spanning a multi-hour task. Stage spans share the persisted task trace ID
and root parent context; reviews inherit the implementation trace ID. There are
three task span types plus a bounded `orch.dialog` span for dialogs with no task.
`task.work` is one wall-time span per observed work round; its `task.work_ms` and
the canonical task.finished summary subtract blocked overlaps. Block and handoff
intervals are tracked independently and may overlap after work completes. Missing
hook events and watcher downtime remain best-effort observability limits.

Work opens only after a post-registration `working` snapshot; registration and
cached pre-registration state do not start a round. Fresh reports or done/idle/error
close observed work. Handoff opens from report/pending evidence or the end of an
observed work round; delivery/ack closes it. A handoff opened only by a quiet
turn is provisional: resuming work discards it without a span or accumulated wait
unless report/pending evidence arrived. Report-unacked heartbeats require that
evidence. Terminal outcomes emit task.finished once. Same-turn report touches do
not start work. If a persistent terminal is still busy on earlier work at task
registration, its first subsequent working snapshot is credited to the new task;
without a separate task-start signal the watcher cannot distinguish that case.
Null/unknown status time is counted rather than discarded, including normal
opencode time. Low-cardinality state counters carry only state, harness and role;
dialog/task heartbeats run every 60 s. No screen text or hashes are exported.
State time while the watcher is offline is not assigned to its last known bucket.
Task/dialog stage starts survive restart, with timing inferred across an
unobserved gap. Closed-task telemetry stays compatible with the seven-day archive.

Private `telemetry-state.json` holds only live session/process/subagent/dialog
correlations and is bounded; completed subagent IDs prevent an out-of-order stop
from reopening an agent. Raw agent_type names are ignored. Native API-request
telemetry remains the token/cost source; subagent summary token counts are never
added again.

All new signal points are source-enumerated and proved through in-memory OTLP
scenarios. A shared scenario runs once per verification group; every declared
signal still needs its own observed matching record. Fault scenarios cover
callback/replay/flag/telemetry errors, and safe hook failures remain silent.

Activation remains a separate decision: configure the private launcher's marker
wrapper and native async hooks, set the watcher/voice heartbeat opt-in, and verify
an approved scratch task end to end. Do not restart a collector or voice process
as part of this build. Rollback removes those private additions and stops only
the explicitly started watcher, preserving pending worker/canvas state.
