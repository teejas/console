# Monitoring coverage design

## Goal

Make telemetry gaps visible and keep them from regressing. Every instrumentable
point in the code appears in [instrumentation.json](../observability/instrumentation.json)
as `covered` or `pending`. A `covered` entry must emit its signal in a test.
A `pending` entry must say why it does not emit yet.

Run it offline:

```sh
make -C observability monitoring-coverage
```

This runs `node --test observability/monitoring-coverage.test.mjs` and then
`node observability/monitoring-coverage.mjs`. The second command prints
covered/total per component, the baseline status and the overall percentage,
and exits non-zero on any failure. It needs Node 22
and Python 3.11+ (`PYTHON`, `python3.12`, `uv python find --offline 3.12`, then
`python3`, the same lookup as `executors/Makefile`). It binds one ephemeral
loopback port and contacts no collector, model or live service.

## What is enumerated

The runner derives the list from code, not from the manifest:

| Component | Source | How |
|---|---|---|
| `voice.http` | `voice/src/server.mjs`, `voice/src/canvas.mjs` | Method maps, hook allowlist, single/multiple method guards (including GET/POST settings), expanded session regex, and delegated canvas operation/read routes |
| `voice.delivery` | `voice/src/bridge.mjs` | String literals in `record(...)` first arguments: dispatch, sent, busy, blocked, delivery_failed, hook_accepted/rejected, timeout, withdrawn, follow-up and transcript events |
| `voice.session` | `voice/src/server.mjs` | `record(...)` literals, including both ternary branches, and `event:` properties |
| `voice.alerts` | `voice/src/blocked-alerts.mjs` | `event:` properties |
| `voice.hook` | `voice/hooks/stop-voice-reply.mjs`, `voice/hooks/inject-voice-inbox.mjs` | Exported hook entry points |
| `voice.inbox.state` | `voice/src/inbox.mjs` | Create-state literal and transition destinations |
| `voice.inbox.delivery` | `voice/src/inbox-delivery.mjs` | Structured `event:` properties |
| `voice.canvas` | `voice/src/canvas.mjs` | CanvasStore emitted render/set-data/close transitions |
| `voice.transport` | `voice/src/orchestrator-transport.mjs` | Literal progress phases |
| `voice.settings` | `voice/src/settings.mjs` | Change/rejection events |
| `voice.telemetry` | `voice/src/telemetry.mjs` | Keys of a real `createTelemetry()` instance, minus `close` |
| `executor.state` | `executors/contract.py` | `RunState` values, imported from Python |
| `executor.phase` | `executors/contract.py` | `ExecutorTransport.__abstractmethods__` |
| `executor.quarantine` | `executors/quarantine.py` | Public methods of `QuarantineApply` |
| `cloud_worker.http` | `cloud-worker/server.py` | `self.path` checks per `do_<METHOD>` handler |

On main `f5fb338` this enumerates 97 points, including all 22 voice HTTP
method/route pairs. The durable inbox's six states (pending, delivered, acked,
answered, withdrawn, expired), delivery events, canvas mutations and settings
changes/rejections are explicit points. Tests add a hook route, canvas route,
inbox state and settings event and verify each requires a new manifest entry.
Unknown method guards fail instead of silently recording an `ANY` route.

Each component must yield at least one point. Otherwise the runner fails, so a
parser broken by a refactor cannot silently report 100%.

## Checks

1. **Schema.** IDs are unique. `covered` needs `signal {type, name}` and a known
   `scenario`. `pending` needs a `reason` and may not claim a scenario or signal.
   An optional `target` names the intended signal when the observability README
   defines one (`voice.request`, `empty_transcript`, `hook.accepted`,
   `session.usage`, `session.close`, `executor.finished`,
   `executor.quarantine_rejected`).
2. **Completeness.** A point found in code with no entry fails. An entry not
   found in code is stale and fails. `component`, `kind` and `source` must match
   what the code says. `--skeleton` prints pending stubs for missing points.
3. **Covered emission.** Each covered scenario runs real code with
   `OTEL_EXPORTER_OTLP_ENDPOINT` pointed at an in-memory OTLP/HTTP JSON receiver
   on `127.0.0.1:0`. The receiver decodes span names, metric names and log
   `event.name`. The entry passes only if its exact signal arrives within 2 s.
4. **Non-vacuity.** The tests rerun the covered scenarios with no endpoint, and
   again with a signal name that is never emitted. Every covered entry must then
   fail. This shows the check can tell emission from silence.
5. **Downgrade ratchet.** The manifest at `MONITORING_BASE_REF` is the
   baseline. A baseline `covered` entry that becomes `pending`, or disappears
   while its code still exists, fails. The only exception is an
   `allowed_downgrades` entry with a reason, which shows up in review.
   Baseline loading fails closed:
   - An explicit `MONITORING_BASE_REF` that does not resolve to a commit fails.
   - A baseline manifest that is not valid JSON, or lacks `version: 1` and
     `entries[]`, fails.
   - A valid base without the manifest (its first addition) skips the ratchet
     and says so.
   - The exact 40-zero ref (an initial push) skips the ratchet. A shorter run of
     zeros is treated as an invalid ref.
   - Unset, it tries `origin/main` then `main`, and skips with a message when
     neither exists.

   CI should set `MONITORING_BASE_REF` to the PR base, or the pushed-before SHA.
   It can leave the variable unset for an initial push.

## Current state

**3/98 covered (3.06%); 95 pending.** Only the three `voice.telemetry` export primitives
(`startSpan`, `counter`, `log`) are proven to emit. Nothing calls them yet:

- The voice server never instantiates `createTelemetry`. Request, delivery,
  session, inbox, settings and alert transitions go to private JSONL only; canvas
  notifications use local SSE without OTLP.
- Executors and quarantine write private JSON state and emit no OTel. The
  harness gets an allowlisted OTLP environment from `exec_runner.py`, but that
  is the harness's telemetry, not executor phase signals.
- The cloud worker deliberately has no exporter. The host is expected to emit
  from collected results, and that is not implemented.

Producer wiring is what changes this number. When a producer lands, flip its
entries to `covered`, add a scenario that drives the real code path, and the
ratchet keeps it covered. JSONL events are not counted as coverage, because the
dashboards and alerts query OTel `event_name`, not the JSONL files.

## Research

**Is this standard?** The parts are standard. The combination is unusual for a
repository this size.

- *In-memory exporters for assertions.* This is the documented OpenTelemetry
  testing pattern. JS ships `InMemorySpanExporter` in `@opentelemetry/sdk-trace-base`,
  which stores finished spans for `getFinishedSpans()`
  ([API docs](https://open-telemetry.github.io/opentelemetry-js/classes/_opentelemetry_sdk_trace_base.InMemorySpanExporter.html)).
  Go has `sdk/trace/tracetest`, described as in-memory exporters for verifying
  custom instrumentation ([pkg.go.dev](https://pkg.go.dev/go.opentelemetry.io/otel/sdk/trace/tracetest)).
  Rust has `opentelemetry_sdk::testing`
  ([source](https://docs.rs/crate/opentelemetry_sdk/0.32.0/source/src/testing/mod.rs)),
  Java has `opentelemetry-sdk-testing`, and Python has `InMemorySpanExporter`
  and `InMemoryMetricReader` in the SDK. This repo uses no OTel SDK.
  `voice/src/telemetry.mjs` writes OTLP/HTTP JSON itself. The in-memory point
  is therefore a loopback receiver rather than an SDK exporter. It exercises
  the real serializer and transport too, which an SDK exporter swap would skip.
- *Instrumentation policy and coverage tools.* OpenTelemetry Weaver checks a
  semantic-convention registry with `registry check`, and checks emitted
  telemetry against it with `registry live-check`, which exits 1 on violations
  and reports registry coverage
  ([OTel blog](https://opentelemetry.io/blog/2025/otel-weaver/),
  [repo](https://github.com/open-telemetry/weaver)). `instrumentation.json` is
  a small, local version of that registry-plus-live-check loop. Static linters
  cover a narrower property. For example, `spancheck` in golangci-lint flags
  spans that are never ended, with opt-in status and error checks
  ([go-spancheck](https://beta.pkg.go.dev/github.com/jjti/go-spancheck)). No
  common tool enumerates routes and state transitions and requires each one to
  be declared covered or pending. That enumeration is the unusual part.
- *Backend-level telemetry tests.* The OpenTelemetry Demo verifies emission by
  querying its backends rather than service internals
  ([demo tests](https://opentelemetry.io/docs/demo/tests/)). Backend-level
  tests require a running stack. This check runs offline.

**Counterargument.** Tests that assert exact instrumentation can become
change-detector tests. They fail on every refactor and add little clarity.
Google's Testing on the Toilet post argues this
([Change-Detector Tests Considered Harmful](https://testing.googleblog.com/2015/01/testing-on-toilet-change-detector-tests.html)),
and its later mutation-testing work avoids killing mutants when that would need
fragile tests ([2021](https://testing.googleblog.com/2021/04)). Here the risk is
real. Renaming a bridge event fails completeness even when behaviour is unchanged.

Mitigations:

- Completeness checks declaration, not wording. A rename costs one manifest
  line, and `--skeleton` generates it.
- Emission checks only assert the declared signal type and name. They do not
  check attribute sets or ordering.
- Static enumeration is heuristic. The unit tests pin the parser against
  today's code, and the empty-component guard catches a parser that stops
  matching.
- Weaver plus live-check against the collector would be the heavier standard
  route once a registry and live ingestion exist. This runner does not replace it.

## Files

- `observability/instrumentation.json`: manifest.
- `observability/monitoring-coverage.mjs`: enumerators, checks, receiver,
  scenarios and CLI.
- `observability/monitoring-coverage.test.mjs`: executable tests.
- `observability/Makefile`: `monitoring-coverage` target.

CI wiring and `docs/ci.md` are integrated separately.
