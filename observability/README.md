# Local observability (milestone 1, A–C)

These are **reviewable files only**. No daemon is downloaded, installed, loaded,
or enabled by this change. Part D waits for the voice inbox merge. The design is
[plan-observability.md](../docs/observability/plan-observability.md).

The intended path is voice / interactive agents / local executor → loopback
OTLP/HTTP collector → local OSS OpenObserve. All agent and executor telemetry
stays on the Mini. Cloud task JSON may carry correlation IDs; the cloud harness
gets neither `TRACEPARENT` nor an OTel exporter. The Mini must later emit its run
signals from collected results. No ADOT or additional cloud telemetry is enabled.

## Review and validation

```sh
cd observability
make validate
make install-dryrun
```

`validate` parses the JSON definitions and launchd templates and, **if already
present**, runs `otelcol-contrib validate` on both the loopback config and merged
tailnet overlay. It uses temporary placeholder credentials and queue directories;
it never starts a collector. Without that binary it explicitly reports the
collector check as **skipped**, with acquisition instructions. Override its path
with `make validate OTELCOL=/absolute/path/to/otelcol-contrib`.

`install-dryrun` only prints [install-steps.txt](install-steps.txt). It includes
the pinned native ARM64 download URLs, published checksum files, independently
pinned SHA-256 comparisons, extraction paths, credential placeholders, plist
rendering and linting, and exact `launchctl bootstrap`, `print`, and `bootout`
commands. Installation and loading require the coordinator's later review.
No `make install` target exists. Versions checked on 2026-12-02:

| Component | Version | Archive SHA-256 |
| --- | --- | --- |
| otelcol-contrib | 0.166.0 | `b7d9e47c0a09572eebc314ddebcea8773608bd3910d06164c57eb46bbc09adad` |
| OpenObserve OSS | 1.2.0 | `be508411b50430e237ade7bc7ace6628dc9b6b0f73ea03d49a5eae696a3f21d1` |

OpenObserve OSS downloads are under **`releases/openobserve/`**, with a
`.sha256sum` sidecar. Its download page defaults to Enterprise; do not substitute
the `o2-enterprise` / `openobserve-ee` build. Only release metadata and checksum
text were fetched while preparing these files; no archive was downloaded.

Runtime configuration belongs in `~/.config/console-observability/` (mode `0700`),
with `openobserve.env`, `collector.env`, YAML and tokens at `0600`. Data and
private daemon logs go under `~/.local/state/console-observability/`. The two
launchd **templates** use versioned binaries under
`~/.local/lib/console-observability/` and render into `~/Library/LaunchAgents/`.
Shell startup files are not sourced. Keep credentials outside this repository.

## Collector boundary and buffering

- The default receiver binds **127.0.0.1:4318**, HTTP only, with a 1 MiB request
  limit. OpenObserve HTTP and gRPC bind **127.0.0.1:5080/5081**. The exporter URLs
  are fixed loopback addresses in the `default` organization.
- Every logs pipeline runs `transform/blank_log_bodies` (`set(body, "")`) before
  redaction and export. Traces, logs and metrics all run `redaction` with
  `allow_all_keys: false`. Its exact key list includes resource and scope keys,
  and matches `SAFE_ATTRIBUTE_KEYS` in `voice/src/telemetry.mjs`. Token-shaped
  values are masked, and `summary: silent` avoids echoing rejected key names.
  Redaction precedes batching and persistent storage.
- Each signal has one persistent exporter queue, capped at 256 requests and
  **64 MiB per database** (`file_storage.max_size`); the three queue databases
  together are capped at 192 MiB. This excludes daemon logs and backend data.
  Queues reject overflow and retry with `max_elapsed_time: 0`, so retained data
  can survive overnight sleep. Full disks/queues still drop data. The memory
  limiter is a backpressure threshold, not an RSS guarantee.
- `openobserve.env.example` disables telemetry, usage/error reporting, synthetics,
  profiling, RUM and self tracing, and sets 30-day retention and local disk mode.
  Review native daemon log growth separately when installing.

The optional [otelcol-tailnet.yaml](otelcol-tailnet.yaml) overlay adds a **second,
bearer-authenticated** listener. It is absent from the default launchd arguments.
To enable it later, set `CONSOLE_OTLP_TAILNET_IP` to the Mini's actual
`100.64.0.0/10` address and `CONSOLE_OTLP_TOKEN_FILE` to a private `0600` file,
restrict the Tailscale ACL, and add
`--config="$1/otelcol-tailnet.yaml"` to the collector template's exec command.
Validate the merged configs with those real values before loading. Never bind a
wildcard address. HTTP on this listener relies on Tailscale for encryption.

A laptop collector should use the same redaction/body-blanking and bounded disk
queue policy, exporting through that authenticated receiver. Local harnesses
still target their **own loopback collector**, not the tailnet IP directly.

## Voice emitter and executor API

`voice/src/telemetry.mjs` has no dependencies. `createTelemetry()` silently drops
exports unless `OTEL_EXPORTER_OTLP_ENDPOINT` is a valid loopback HTTP(S) URL. It
appends `/v1/traces`, `/v1/metrics` or `/v1/logs`. No endpoint means no network
activity. At most two requests are in flight, each with a 200 ms absolute deadline
and 32 KiB payload cap. Busy/down/slow sinks drop data without retries; sockets
and timers do not keep Node alive. Log bodies are always blank. Names must be
static identifiers, and attributes must be allowlisted scalar metadata: no free
text, nested objects, prompts, transcripts, replies or credentials.

```js
import { createTelemetry } from './voice/src/telemetry.mjs';
const telemetry = createTelemetry();
const request = telemetry.startSpan('voice.request', {
  parent: incomingTraceparent, // optional validated W3C version 00 header
  attributes: { correlation_id: 'v-fake-1', 'voice.request_id': 'fake-request' },
});
// Persist request.traceparent, traceId and spanId beside the pending request.
request.end({ 'orch.session_id': 'fake-orch-session', duration_ms: 42 });
telemetry.counter('empty_transcript');
telemetry.log('hook.accepted', { 'orch.session_id': 'fake-orch-session' }, request);
// close() aborts outstanding work; there is deliberately no flush/shutdown wait.
```

`parseTraceparent` returns `{traceId, spanId, traceFlags}` or `null` and
`formatTraceparent` validates before formatting. Only version `00` is supported;
zero IDs, uppercase, whitespace and extensions are rejected. Unsampled parents
suppress span export. The returned context remains available with export disabled
so local JSONL correlation can still work.

Executor tasks accept optional `traceparent` and `correlation_id`; unknown fields
are still rejected. The router takes a valid `TRACEPARENT` from its Bash process
environment and derives the correlation ID from its trace ID, for either
transport. It never reads voice pending state. Bad inherited headers are ignored.
The runner passes only the **validated task header**, not an ambient header,
through `env -i` on the laptop.

The local telemetry env allowlist is exactly the two `CLAUDE_CODE_*TELEMETRY*`
flags in `exec_runner.py`, `OTEL_{TRACES,METRICS,LOGS}_EXPORTER` (`otlp`/`none`),
the generic and per-signal OTLP endpoint variables, and their protocol variables
(`http/protobuf`/`http/json`). A valid loopback base endpoint with explicit port
is required. Any invalid allowlisted setting disables the whole telemetry env
group. No `OTEL_LOG_*` flag, headers, arbitrary resource attributes, proxies or
other `OTEL_*` variables pass through. Remote endpoints are rejected.

## View the dashboards and alerts after installation

Open **http://127.0.0.1:5080**, log in with the local credentials, and select the
`default` organization. First confirm ingestion under Logs (`console`), Traces
(`console_traces`), and Metrics (one stream per metric). No application producers
are enabled by A–C; empty panels are expected until D and later producer wiring.

OpenObserve supports native JSON import. Under **Dashboards → Import**, import
these files individually and select the local `console` logs stream if prompted:

| Dashboard | Definition | Panels |
| --- | --- | --- |
| Voice Latency & Spend | [voice-latency-spend.json](definitions/voice-latency-spend.json) | Per-hop/session-create latency; active seconds and USD; busy/delivery/empty/drop counts; request-to-orchestrator join |
| Orchestrator & Queue Health | [orchestrator-queue-health.json](definitions/orchestrator-queue-health.json) | Turn/TTFT/tool latency; queue/decisions/spool; sweep/sync/asleep/errors; tokens |
| Executor Runs & Outcomes | [executor-runs-outcomes.json](definitions/executor-runs-outcomes.json) | Outcomes; cold start/wall time; tokens/USD; quarantine rejections |

They use OpenObserve's native v5 dashboard shape (retained in OSS v1.2.0), with
SQL table panels. SQL lives in each panel's `queries[0].query` for direct use in
Logs SQL mode too. No UI import or SQL execution has been live-tested here.

Under **Alerts → Import**, load [alerts.json](definitions/alerts.json), a native
array of four **disabled** scheduled SQL rules. Before importing, replace
`REPLACE_WITH_LOCAL_DESTINATION` with a reviewed local destination name. External
notification destinations would send telemetry off the Mini. Preview each query
on synthetic metadata and choose thresholds before enabling:

| Alert | Schedule / window | Condition |
| --- | --- | --- |
| Voice session close/age | Every minute / 24 hours | Latest close is unconfirmed, or latest open-session heartbeat exceeds 30 minutes |
| PR sweep / Linear sync | Every minute / 24 hours | Last two completed runs of the same job both have `error_class` |
| Send spool / orchestrator | Every minute / 5 minutes | Oldest spool item exceeds 1,800 s, or at least 5 `orch.error` events |
| Daily estimated spend | Every minute / current UTC day within 24 hours | Voice plus executor estimated USD exceeds **example threshold $10** |

These queries rely on a future safe-event contract, not parsing arbitrary agent
logs. OTLP attribute dots become underscores in OpenObserve SQL (`event.name` →
`event_name`, `orch.session_id` → `orch_session_id`); trace/span IDs are native
log-record fields. `service.name` groups producers. Producer conventions:

- Emit incremental `session.usage` and one `executor.finished` per run so spend
  and tokens are not double-counted. `usage_seconds` and `cost_usd` are increments.
- Session open/heartbeat/close events use the **session ID** as `correlation_id`.
  Emit a heartbeat every minute with elapsed `duration_ms`, including close
  attempts with `session.close_confirmed: false` until confirmed. The age alert
  depends on these heartbeats; a crashed producer needs a later missing-data rule.
- Per-request logs use `voice.request_id`, `orch.session_id` and W3C IDs. Join an
  interactive orchestrator by `orch_session_id` plus the request time window;
  inbound `TRACEPARENT` parenting by interactive Claude Code is not assumed.
- `pr_sweep.finished` and `linear_sync.finished` occur once per run. Success omits
  `error_class`; failures set a static class. Both last runs must lie in 24 hours.
- `hc.spool` uses `queue.depth` and `spool.oldest_age_s`. Queue and decide counts
  use `todoit.queue` / `todoit.decide`. Latency and orchestrator token panels need
  safe summary events from later producer instrumentation; this change does not
  translate Claude Code's native events into those summaries.
- Executor statuses are `succeeded`, `failed`, `timed_out`, `rate_limited`,
  `cancelled`, or `outcome_unknown`; use `executor.cold_start` and
  `executor.quarantine_rejected` for the other panels.

After live wiring, check a fake request by correlation ID in Logs, follow its
trace in Traces, and verify that secret/content fields and nonempty log bodies
never survive. Then export the configured dashboards/alerts from the UI as a
deployment-specific backup. Imports and alerts have not been activated by this
milestone.

## Part D, held for the inbox merge

1. Instantiate telemetry in the voice server; start a request span in the merged
   bridge dispatch path, persist context and stamp `trace_id`/`span_id` into JSONL.
2. Pass `orch_session_id: input.session_id` in the Stop hook, validate it on the
   internal hook endpoint, and stamp `orch.session_id` on the completed request
   and associated logs. Preserve inbox correlation/supersession behavior.
3. Add the `empty_transcript` counter at the merged bridge's empty-transcript
   path. Cover the orchestrator session join, pending context persistence, and
   empty counter with mocked tests.

`voice/src/bridge.mjs`, `voice/src/server.mjs` and `voice/hooks/*` are untouched.
Do not infer that A–C enable voice telemetry or implement later executor run-span
emission, scheduled-job producers, session heartbeat instrumentation or agent
configuration. Those require their own wiring and local ingestion verification.

## Upstream references

- [Collector 0.166.0 release](https://github.com/open-telemetry/opentelemetry-collector-releases/releases/tag/v0.166.0),
  [persistent exporter queues](https://github.com/open-telemetry/opentelemetry-collector/blob/v0.166.0/exporter/exporterhelper/README.md),
  [file storage limits](https://github.com/open-telemetry/opentelemetry-collector-contrib/blob/v0.166.0/extension/storage/filestorage/README.md),
  [redaction](https://github.com/open-telemetry/opentelemetry-collector-contrib/blob/v0.166.0/processor/redactionprocessor/README.md),
  [bearer auth](https://github.com/open-telemetry/opentelemetry-collector-contrib/blob/v0.166.0/extension/bearertokenauthextension/README.md).
- [OpenObserve downloads](https://openobserve.ai/downloads/),
  [OTLP ingestion](https://openobserve.ai/docs/ingestion/logs/otlp/),
  [environment reference](https://openobserve.ai/docs/administration/configuration/environment-variables/).
- Pinned native [dashboard import example](https://github.com/openobserve/openobserve/blob/v1.2.0/tests/test-data/dashboard1-import.json),
  [scheduled alert import example](https://github.com/openobserve/openobserve/blob/v1.2.0/tests/test-data/AlertMultiScheduled.json),
  [OTLP log field mapping](https://github.com/openobserve/openobserve/blob/v1.2.0/src/core/src/logs/otlp.rs).
