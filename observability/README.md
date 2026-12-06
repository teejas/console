# Local observability (milestone 1, A–C)

These are **reviewable files only** (**privacy/security hold** remains in effect
until the pinned `otelcol-contrib 0.166.0` image validates both configs and
passes live synthetic-secret surface tests after explicit deployment approval).
No container runtime is installed, no image is pulled, and no service is started
by this change. Part D waits for the voice inbox merge. Part C uses
**Docker Compose** so the same stack runs on macOS (via **Colima**,
never Docker Desktop) and Ubuntu Linux (via native Docker Engine).

The intended path is voice / interactive agents / local executor → loopback
OTLP/HTTP collector (`127.0.0.1:4318`) → local OSS OpenObserve (`127.0.0.1:5080`).
All agent and executor telemetry stays local. Cloud task JSON may carry
correlation IDs; the cloud harness gets neither `TRACEPARENT` nor an OTel
exporter. The host must later emit its run signals from collected results. No
ADOT or additional cloud telemetry is enabled.

## Review and validation

```sh
cd observability
make validate
make install-dryrun
```

`validate` parses the JSON definitions, runs
[validate_policy.ts](validate_policy.ts) (YAML parsing of `compose.yaml`,
`compose.tailnet.yaml`, `otelcol.yaml`, and `otelcol-tailnet.yaml`; digest
pinning and `127.0.0.1`-only port checks; allowlist parity with
`voice/src/telemetry.ts`; surface-sanitization rules; and RE2 fake-secret
regression checks), runs `docker compose config --quiet` if `docker compose` is
present, and runs `otelcol-contrib validate` if a local binary is present. It
never pulls images or starts containers. When `docker compose` or
`otelcol-contrib` is absent, it explicitly reports those checks as **skipped**.
Offline YAML/policy checks do **not** clear the privacy/security hold or
substitute for real `otelcol-contrib 0.166.0` validation.

`install-dryrun` only prints [install-steps.txt](install-steps.txt), showing the
one-time runtime setup, private credential setup, container-based config
validation, `docker compose up -d`, verification, stop, and rollback commands.
No `make install` target exists. Multi-arch (`linux/arm64` + `linux/amd64`)
manifest list digests checked on 2026-12-03:

| Component | Image & Tag | Manifest List Digest |
| --- | --- | --- |
| OpenObserve OSS | `public.ecr.aws/zinclabs/openobserve:v1.2.0` | `sha256:896361d533cac56ef346d940b1ddd6664e04d5f9606bd80b4a2e28069a33020e` |
| otelcol-contrib | `otel/opentelemetry-collector-contrib:0.166.0` | `sha256:3e18fe04181de50bdd72e23ad4a4d6214b54351e63d496f1c58127cc4541ad7f` |

Use the OSS `public.ecr.aws/zinclabs/openobserve` image; do not substitute
`openobserve-enterprise`. Only registry manifest metadata was queried while
pinning these digests; no image layers were downloaded.

Private credentials live outside this repository in
`~/.config/console-observability/` (mode `0700`), with `openobserve.env`,
`collector.env`, and optional `tailnet.token` at `0600`. Persistent state lives
in Docker named volumes (`openobserve_data` and `otelcol_queue`). Keep
credentials outside this repository.

## Setup, start, verify, stop, and roll back

### One-time runtime setup

**macOS (Colima — never Docker Desktop):**

Homebrew is optional. Colima, Lima, the Docker CLI, and Docker Compose can be
installed as pinned release binaries: choose explicit versions and the matching
Mac architecture, download from the upstream release pages, and check each
archive or binary against its published SHA-256 before installing. Follow the
[Colima binary installation instructions](https://github.com/abiosoft/colima/blob/main/docs/INSTALL.md#binary),
[Lima archive installation instructions](https://lima-vm.io/docs/installation/),
[Docker CLI binary instructions](https://docs.docker.com/engine/install/binaries/#install-client-binaries-on-macos),
and [Compose releases](https://github.com/docker/compose/releases). Put `colima`,
`limactl`, and `docker` on `PATH`, install Lima's matching support files, and
install the executable Compose binary at
`$HOME/.docker/cli-plugins/docker-compose`. Avoid `latest` download URLs when
pinning versions.

Alternatively, install with Homebrew:

```sh
brew install colima docker docker-compose
mkdir -p "$HOME/.docker/cli-plugins"
ln -sfn "$(brew --prefix)/opt/docker-compose/bin/docker-compose" \
  "$HOME/.docker/cli-plugins/docker-compose"
```

After either installation method:

```sh
# Run from observability/ BEFORE the first Colima start.
obs_colima_home="${COLIMA_HOME:-$HOME/.colima}"
mkdir -p "$obs_colima_home/_lima/_config"
[ -e "$obs_colima_home/_lima/_config/override.yaml" ] || \
  cp lima-override.yaml "$obs_colima_home/_lima/_config/override.yaml"
colima start --runtime docker --port-forwarder ssh \
  --network-address=false --network-host-addresses=false
colima status
```

Install [lima-override.yaml](lima-override.yaml) before starting Colima so guest
DNS port 53 is never published on the Mac; Compose publishes the stack's HTTP
ports on `127.0.0.1` only. If `override.yaml` already exists, **prepend** this
file's `portForwards` entry to its existing list instead of replacing the file
or adding a duplicate top-level key. The existence check leaves existing files
unchanged; verify the rule is present before starting. This override applies to **all
Colima profiles** under the selected `COLIMA_HOME`.

The stack does not autostart at Mac boot; LaunchAgents were declined. Start it
manually with `colima start --runtime docker --port-forwarder ssh --network-address=false --network-host-addresses=false`,
then run `docker compose -f compose.yaml up -d` from `observability/`.

**Ubuntu (native Docker Engine + Compose plugin):** follow
[Install Docker Engine on Ubuntu](https://docs.docker.com/engine/install/ubuntu/)
to configure Docker's official `apt` repository, then install and start:

```sh
sudo apt-get update
sudo apt-get install -y docker-ce docker-ce-cli containerd.io docker-compose-plugin
sudo systemctl enable --now docker
```

### Apply DNS forwarding hardening to an existing Mac VM

The following commands are for a later maintenance window; they interrupt the
stack while Colima restarts. They have **not** been run for this change. From
`observability/` (merge the override first if it already exists, as above):

```sh
obs_colima_home="${COLIMA_HOME:-$HOME/.colima}"
mkdir -p "$obs_colima_home/_lima/_config"
[ -e "$obs_colima_home/_lima/_config/override.yaml" ] || \
  cp lima-override.yaml "$obs_colima_home/_lima/_config/override.yaml"
colima stop
colima start --port-forwarder ssh \
  --network-address=false --network-host-addresses=false

# Expected: no TCP listener on port 53 (127.0.0.1 only is also acceptable).
lsof -nP -iTCP:53 -sTCP:LISTEN
# An empty lsof result exits 1; any *:53 / [::]:53 / 0.0.0.0:53 fails this check.

# The stack's existing restart policy should bring it back; verify it.
docker compose -f compose.yaml ps
docker compose -f compose.yaml port openobserve 5080
docker compose -f compose.yaml port otelcol 4318
curl -fsS http://127.0.0.1:5080/healthz
```

**Why this rule:** In Lima 2.3.0, the macOS SSH forwarder handles privileged
loopback ports with a wildcard listener, checking the client's source address
only after accepting the TCP connection. That explains a successful remote TCP
connect followed by unanswered DNS queries
([pinned macOS forwarder source](https://github.com/lima-vm/lima/blob/v2.3.0/pkg/hostagent/port_darwin.go)).
The rule skips forwarding guest port 53 for TCP and UDP on every guest address;
`guestIPMustBeZero: false` also covers `127.0.0.1` and `::1`.
Lima prepends global override rules and stops at the first matching rule
([pinned merge logic](https://github.com/lima-vm/lima/blob/v2.3.0/pkg/limayaml/defaults.go),
[matching logic](https://github.com/lima-vm/lima/blob/v2.3.0/pkg/hostagent/port.go),
[override documentation](https://github.com/lima-vm/lima/blob/v2.3.0/templates/default.yaml#L674-L711)).
Colima 0.10.3 regenerates broad forwarding rules, so editing its generated
`lima.yaml` would not persist
([pinned Colima generator](https://github.com/abiosoft/colima/blob/v0.10.3/environment/vm/lima/yaml.go)).
Setting `network.dns` disables Lima's host resolver but still configures the
guest's dnsmasq service, so it does not prevent this forwarding
([pinned DNS setup](https://github.com/abiosoft/colima/blob/v0.10.3/environment/vm/lima/dns.go)).
The override leaves guest DNS resolution and the Docker socket forwarding
rules intact. Offline validation with Lima 2.3.0 and a copy of the VM config
confirmed that the port-53 ignore rule comes first and all three existing
Docker/containerd socket forwards remain. Post-restart listener removal and
DNS/stack health remain **unverified** until the commands above are run.

### Private credentials and pre-start validation

Run from `observability/` after approval:

```sh
umask 077
mkdir -p "$HOME/.config/console-observability"
chmod 700 "$HOME/.config/console-observability"
[ -e "$HOME/.config/console-observability/openobserve.env" ] || \
  cp openobserve.env.example "$HOME/.config/console-observability/openobserve.env"
[ -e "$HOME/.config/console-observability/collector.env" ] || \
  cp collector.env.example "$HOME/.config/console-observability/collector.env"
chmod 600 "$HOME/.config/console-observability/"*.env
# Edit both files to set unique local credentials (keep secrets out of shell history).
```

Before starting the stack, validate the Compose files and run the pinned
`otelcol-contrib:0.166.0` image's `validate` command against both `otelcol.yaml`
and the merged `otelcol-tailnet.yaml` (exact commands are printed by
`make install-dryrun`).

### Start, verify, stop, and roll back

```sh
# Start detached (restart: unless-stopped)
docker compose -f compose.yaml up -d

# Verify running state and 127.0.0.1-only host bindings
docker compose -f compose.yaml ps
docker compose -f compose.yaml port openobserve 5080
docker compose -f compose.yaml port otelcol 4318
curl -fsS http://127.0.0.1:5080/healthz
docker compose -f compose.yaml logs --tail=50

# Stop (preserves openobserve_data and otelcol_queue named volumes)
docker compose -f compose.yaml down

# Roll back completely (removes containers AND local telemetry volumes)
docker compose -f compose.yaml down -v
```

## Collector boundary, container networking, and buffering

- **Host ↔ container networking:** Host-side producers (voice, Claude Code,
  Codex, local executor) export to **`http://127.0.0.1:4318`** and users open
  OpenObserve at **`http://127.0.0.1:5080`**. Inside the containers, the OTLP
  receiver binds **`0.0.0.0:4318`** and OpenObserve HTTP binds
  **`0.0.0.0:5080`** because Docker/Colima port publishing forwards from host
  `127.0.0.1` to each container's bridge interface rather than container
  loopback. Host exposure is locked strictly to **`127.0.0.1`** in
  [compose.yaml](compose.yaml) (`127.0.0.1:4318:4318` and
  `127.0.0.1:5080:5080`). OpenObserve gRPC stays container-loopback-only
  (`ZO_GRPC_ADDR=127.0.0.1`) and is not published. The collector exports to
  OpenObserve over the private Compose network at
  `http://openobserve:5080/api/default`.
- **Surface sanitization (`transform/sanitize_surfaces`):** Every logs, traces
  and metrics pipeline runs `transform/sanitize_surfaces` (`error_mode: propagate`)
  before `redaction` and exporter-level `sending_queue.batch` + persistent storage. Because `redaction`
  targets attribute maps (and does not scrub span/metric names, span links,
  exemplars, or free-text fields), `transform/sanitize_surfaces` enforces:
  - **All signals (scope):** drop `scope.attributes` (`set(scope.attributes, nil)`);
    normalize non-identifier or secret-shaped `scope.name` to `"redacted.scope"`
    and clear non-identifier or secret-shaped `scope.version`.
  - **Logs:** keep string bodies only from service `console-voice` and scope `console.voice` with
    `event.name=voice.transcript`, with
    string `voice.session_id` and a `voice.turn.role` of `user` or `assistant`.
    Redact the same secret regex set as `blocked_values`, then cap at 8,192 UTF-8
    bytes without splitting a character. All other bodies are blank (`""`).
    Normalize non-identifier or secret-shaped `log.event_name` to
    `"redacted.event"`, and clear non-standard `log.severity_text`.
  - **Traces:** drop `span.links` (including span-link attributes), clear
    `span.status.message` and `span.trace_state`, and normalize non-identifier or
    secret-shaped `span.name` (`"redacted.span"`) and `spanevent.name` (`"redacted.event"`).
  - **Metrics:** normalize non-identifier or secret-shaped `metric.name`
    (`"redacted.metric"`), blank `metric.description`, drop `metric.metadata`, and
    drop `datapoint.exemplars` on non-Summary metrics.
- **Attribute redaction:** Traces, logs and metrics then run `redaction` with
  `allow_all_keys: false`. Its exact key list includes resource and scope keys,
  and matches `SAFE_ATTRIBUTE_KEYS` in `voice/src/telemetry.ts`.
  `blocked_values` masks Bearer, `sk-`, GitHub (`gh[pousr]_`, `github_pat_`),
  Slack (`xox[abpr]-`), AWS access key (`AKIA...`), 40-character AWS-secret
  shapes, and JWT patterns, and `summary: silent` avoids echoing rejected key
  names.
- **Persistent queues, exporter batching, and container hardening:** Exporters
  use `otlp_http/*` (the canonical non-deprecated exporter type in
  `otelcol-contrib 0.166.0`, where `otlphttp` is deprecated). Batching runs on
  each exporter via `sending_queue.batch` (`sizer: items`, `flush_timeout: 1s`,
  `min_size: 128`, `max_size: 128`) rather than the deprecated `batch`
  processor; `batch.sizer: items` is set explicitly because `sending_queue.sizer`
  is `requests`. Each signal has one persistent exporter queue stored in the
  `otelcol_queue` named volume (`/var/lib/otelcol/queue`), bounded by both
  `sending_queue` (`sizer: requests`, `queue_size: 256`,
  `block_on_overflow: false`) and `file_storage.max_size` (`67108864` bytes =
  **64 MiB per bbolt database**, 192 MiB across the three exporters). Retries
  use `max_elapsed_time: 0` so retained data can survive overnight sleep. Both
  services use `read_only: true`, `cap_drop: [ALL]`,
  `security_opt: [no-new-privileges:true]`, and rotating `json-file` logs
  (`10m` × 3). Because `otel/opentelemetry-collector-contrib` is `FROM scratch`
  (default UID `10001`), `otelcol` sets `user: "0:0"` with zero capabilities so
  Docker's `0:0`-owned `otelcol_queue` named volume is writable without an extra
  init image.
- **OpenObserve hardening:** [compose.yaml](compose.yaml) sets `ZO_TELEMETRY=false`
  and disables usage/error reporting, synthetics, profiling, RUM, and self
  tracing, with 30-day retention and local disk mode (`openobserve_data:/data`).
  It also sets `ZO_MODEL_PRICING_ENABLED=false` and
  `ZO_MMDB_DISABLE_DOWNLOAD=true`: these independent switches disable the
  startup/periodic GitHub pricing sync and MaxMind GeoIP downloads, respectively.
  Model costs must then come from ingested spans, and GeoIP enrichment needs
  locally supplied databases. Verified against the pinned v1.2.0
  [configuration declarations](https://github.com/openobserve/openobserve/blob/v1.2.0/src/config/src/config.rs)
  and [job startup guards](https://github.com/openobserve/openobserve/blob/v1.2.0/src/jobs/src/job/mod.rs).
  The [environment reference](https://openobserve.ai/docs/administration/configuration/environment-variables/#maxmind-geoip)
  documents the MMDB switch; it does not currently list the model-pricing switch,
  so the pinned source is authoritative for that setting. These flags take
  effect when OpenObserve is next recreated with this Compose configuration;
  suppression of the two outbound jobs is **unverified** in a running container
  because this change does not recreate it. To apply them later, from
  `observability/`, run `docker compose -f compose.yaml config --quiet` followed
  by `docker compose -f compose.yaml up -d --no-deps openobserve`; this recreates
  OpenObserve when its environment changes.
  [openobserve.env.example](openobserve.env.example) carries only the root login
  credentials.

The optional [compose.tailnet.yaml](compose.tailnet.yaml) +
[otelcol-tailnet.yaml](otelcol-tailnet.yaml) overlay adds a **second,
bearer-authenticated** receiver listening on container port `0.0.0.0:4319`
(distinct from loopback `otlp`'s `4318`) and published on the host strictly as
`${CONSOLE_OTLP_TAILNET_IP}:4318:4319`. It is not loaded by default. **The
tailnet bind is unverified under Colima on macOS**; Compose validation does not
confirm that the VM can publish on the Mac's Tailscale interface. To enable
it later, set `CONSOLE_OTLP_TAILNET_IP` to the host's `100.64.0.0/10` Tailscale
IP and `CONSOLE_OTLP_TOKEN_FILE` to a private `0600` token file, restrict the
Tailscale ACL, validate the merged configs first, and start with:

```sh
CONSOLE_OTLP_TAILNET_IP=<100.64.x.y> \
CONSOLE_OTLP_TOKEN_FILE="$HOME/.config/console-observability/tailnet.token" \
docker compose -f compose.yaml -f compose.tailnet.yaml up -d
```

Never bind a wildcard host IP. HTTP on this listener relies on Tailscale for
encryption. A laptop collector should use the same sanitization/redaction and
bounded disk queue policy, exporting through that authenticated receiver while
local harnesses still target their **own loopback collector**.

## Rationale and design-proposal check

- **Why Docker Compose + Colima (macOS) / Docker Engine (Ubuntu):** This stack
  needs to stay OS-agnostic so it can move from a Mac Mini to an Ubuntu EC2
  instance without rewriting service definitions, config layouts, or upgrade
  mechanics. Official multi-arch images (`arm64` + `amd64`) pinned by digest
  keep macOS and Ubuntu identical:
  - [OpenObserve self-hosted Docker docs](https://openobserve.ai/docs/getting-started/)
    publish the OSS image at `public.ecr.aws/zinclabs/openobserve` (`ZO_DATA_DIR=/data`, port `5080`).
  - [OpenTelemetry Collector Docker installation docs](https://opentelemetry.io/docs/collector/install/docker/)
    show running the collector in Compose with `0.0.0.0:4318` inside the
    container and a mounted config file.
  - [Colima README](https://github.com/abiosoft/colima/blob/main/README.md)
    provides an MIT-licensed Docker runtime on macOS via Lima with automatic
    port forwarding and Homebrew installation (`brew install colima docker docker-compose`).
  - [Docker Subscription Service Agreement](https://www.docker.com/legal/docker-subscription-service-agreement/)
    (Section 3.2, *Specific License Limitations for Standalone use of Docker
    Desktop*) restricts free standalone Docker Desktop use to non-commercial OSS
    or businesses under 250 employees and $10M annual revenue; using Colima on
    macOS and open-source Docker Engine on Ubuntu avoids Docker Desktop
    licensing constraints altogether.
- **Standardness:** **Standard.** Digest-pinned multi-arch images in Docker
  Compose with `127.0.0.1`-bound ports and named volumes is the standard
  portable single-host deployment pattern across macOS (Colima) and Linux.
- **Credible sources against:**
  - **macOS VM overhead:** Unlike native macOS ARM64 binaries, Colima runs a
    Linux VM ([Colima VM sizing docs](https://github.com/abiosoft/colima/blob/main/README.md#customizing-the-vm)
    default to 2 CPUs, 2 GiB RAM, and 100 GiB disk), adding guest-OS memory
    overhead, a filesystem-sharing hop, and a port-forwarding hop on a 16 GB Mac
    Mini. If the stack never leaves macOS, native binaries use less RAM.
  - **Linux firewall caveat:** [Docker Engine Ubuntu firewall docs](https://docs.docker.com/engine/install/ubuntu/#firewall-limitations)
    warn that Docker-published ports bypass `ufw`; any accidental removal of the
    `127.0.0.1:` host bind prefix on Ubuntu would expose ports directly to the
    network unless `DOCKER-USER` iptables rules also block them.
- **Explicitly unverified (no runtime installed or images pulled here):**
  - Live `docker compose config`, `docker compose up -d`, and containerized
    `otelcol-contrib validate` against `0.166.0` on macOS (Colima) and Ubuntu.
  - Actual idle RAM/CPU footprint of Colima + OpenObserve + collector on a 16 GB
    Mac Mini.
  - Container runtime write/read permissions under `read_only: true` +
    `cap_drop: [ALL]` (`otelcol` `user: "0:0"` writing `otelcol_queue`,
    OpenObserve writing `openobserve_data` + `/tmp`, and optional `0600`
    `tailnet.token` bind-mount readability across Colima virtiofs and Ubuntu).
  - Binding a non-loopback Tailscale IP (`compose.tailnet.yaml`) via Colima's
    macOS port forwarder.
  - OpenObserve UI dashboard/alert import, SQL execution, and live
    synthetic-secret surface probes through the running collector.

## Voice emitter and executor API

`voice/src/telemetry.ts` fixes the voice service/profile over the shared
`observability/telemetry-core.ts`, which wraps the lean OpenTelemetry JS SDK (8 exact-pinned
`@opentelemetry/*` packages in `voice/package.json` + `voice/package-lock.json`,
no auto-instrumentation or `sdk-node`). The SDK is lazy-loaded via
`createRequire` only when `OTEL_EXPORTER_OTLP_ENDPOINT` is a valid loopback
HTTP(S) URL; when unset or invalid, zero OTel packages load and all calls are
silent no-ops (and if `voice/node_modules` is absent, it fails open to the
no-op emitter). It exports OTLP/HTTP JSON to `/v1/traces`, `/v1/metrics`, and
`/v1/logs` using `BatchSpanProcessor` (1 s delay, 2048 queue, 512 batch),
`BatchLogRecordProcessor` (1 s delay, 2048 queue, 512 batch), and
`PeriodicExportingMetricReader` (10 s interval, 2000-series cardinality limit,
`LOWMEMORY` temporality). Export retries follow the OTLP/HTTP spec (429/502/503/504
and `Retry-After`; never 400). Idle timers and keep-alive sockets are `unref()`'d
so they do not keep Node alive, while `close({ timeoutMs: 2000 })` flushes
pending batches within a bounded 2-second deadline. Reproducible overhead
measured via `voice/scripts/bench-telemetry.mjs` on Node `v22.22.2` (4 runs
each): disabled +24.4 ms wall / +7.4 MB RSS over empty Node (zero OTel packages
loaded), enabled +77.1 ms wall / +20.9 MB RSS (median 129.0 ms / 56.8 MB vs
51.9 ms / 35.9 MB baseline).

Export and queue-full drops are tracked in-process and exported as a cumulative
`ObservableCounter` named `telemetry.dropped` with low-cardinality `error_class`
(`span_queue_full`, `log_queue_full`, `span_export_failed`, `log_export_failed`,
`metric_export_failed`). Because `LOWMEMORY` exports synchronous counters
(`empty_transcript`, `reply_outbox_*`) as **DELTA** (`aggregationTemporality: 1`)
and `telemetry.dropped` as **CUMULATIVE** (`aggregationTemporality: 2`), drop
totals survive multi-interval collector outages without losing counts; query
`telemetry.dropped` with `max` or `last` per `error_class` (never `sum(value)`
across time buckets). `server.mjs` also writes a rate-limited local JSONL
summary (`telemetry.dropped`, at most once per 60 s per `error_class`).

Log bodies are blank except for the explicit `voice.transcript` event described
below. Names must be static identifiers, and attributes must be allowlisted scalar
metadata (`VOICE_SAFE_ATTRIBUTE_KEYS`, also exported as `SAFE_ATTRIBUTE_KEYS`; the
collector accepts the exact union of scoped profiles): free text,
prompts, transcripts, replies, nested objects, and credentials stay out of attributes.
Ambient `OTEL_RESOURCE_ATTRIBUTES` are not exported.

```js
import { createTelemetry } from './voice/src/telemetry.ts';
const telemetry = createTelemetry();
const request = telemetry.startSpan('voice.request', {
  parent: incomingTraceparent, // optional validated W3C version 00 header
  attributes: { correlation_id: 'v-fake-1', 'voice.request_id': 'fake-request' },
});
// Persist request.traceparent, traceId and spanId beside the pending request.
request.end({ 'orch.session_id': 'fake-orch-session', duration_ms: 42 });
telemetry.counter('empty_transcript');
telemetry.log('session.close', { 'orch.session_id': 'fake-orch-session' }, request);
await telemetry.flush();
await telemetry.close({ timeoutMs: 2000 });
```

`parseTraceparent` returns `{traceId, spanId, traceFlags}` or `null` and
`formatTraceparent` validates before formatting. Only version `00` is supported;
zero IDs, uppercase, whitespace and extensions are rejected. Unsampled parents
suppress span export. The returned context remains available with export disabled
so local JSONL correlation can still work.

Executor tasks accept optional `traceparent` and `correlation_id`; unknown fields
are still rejected. Precedence: a valid `TRACEPARENT` in the router's Bash
process environment **overrides both caller-supplied `traceparent` and
`correlation_id`**, setting `correlation_id` to the environment trace ID, for
either transport. When environment `TRACEPARENT` is absent or invalid, the router
preserves caller-supplied values and ignores the bad header. It never reads voice
pending state. The interactive laptop transport passes only the **validated
task header**, not an ambient control-plane header, through `/usr/bin/env`
without clearing the laptop environment or changing its configured permissions.
The headless cloud runner keeps trace IDs in task JSON and excludes them from
the harness environment.

The local telemetry env allowlist is exactly the two `CLAUDE_CODE_*TELEMETRY*`
flags in `exec_runner.py`, `OTEL_{TRACES,METRICS,LOGS}_EXPORTER` (`otlp`/`none`),
the generic and per-signal OTLP endpoint variables, and their protocol variables
(`http/protobuf`/`http/json`). A valid loopback base endpoint with explicit port
is required. Any invalid allowlisted setting disables the whole telemetry env
group. No `OTEL_LOG_*` flag, headers, arbitrary resource attributes, proxies or
other `OTEL_*` variables are forwarded from the control plane. Remote endpoints
are rejected. Interactive sessions retain the laptop's own environment settings.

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

[alerts.json](definitions/alerts.json) contains 12 scheduled SQL rules: exactly
8 enabled and 4 held. The queries were previewed against the local v1.2.0 engine
on 2026-12-05 before this enablement change; repeat the preview after changing
SQL or deploying against a fresh stream schema.

| Enabled alert | Window / condition |
| --- | --- |
| `voice_session_unconfirmed_or_long` | 24 hours / latest close unconfirmed or open heartbeat older than 30 minutes |
| `voice_routing_target_changed` | 60 minutes / delivery target changed |
| `voice_routing_target_wrong` | 60 minutes / latest client delivery target is not `secretary` |
| `voice_announcer_target_wrong` | 60 minutes / latest announcer target is not `orch` |
| `voice_announcer_poll_unavailable` | 5 minutes / at least three failed status polls |
| `voice_announcer_notice_dropped` | 15 minutes / blocked notice dropped |
| `voice_telemetry_export_gap` | 24 hours / heartbeat gap over five minutes without clean stop |
| `voice_escalation_latency_high` | 15 minutes / e2e minus orch work >120 s, secretary return >15 s, or dispatch >20 s |

| Held alert | Why it stays disabled |
| --- | --- |
| `voice_duplicate_spoken_reply` | Receipts measured 143–301 B (median 194 B), exceeding the 160 B threshold. Normal receipt plus update produced 18 false groups in 24 hours; recalibrate first. |
| `daily_estimated_voice_spend` | $10 is an example threshold that fires daily; Tejas has not chosen a real limit. |
| `voice_announcer_silent_while_orch_blocked` | Zero orch-watcher events in seven days; needs orch-watch telemetry, gate R2-7. |
| `voice_speaker_self_answer` | The 12 unprompted-speaker hits in 24 hours still need classification as real or noise. |

All twelve rules use `destinations: []`. No destination or template needs to be
created. OpenObserve evaluates the alerts and records firings in its own history;
the client-mode voice server polls
`GET http://127.0.0.1:5080/api/v2/default/alerts/history` once per minute and routes
each firing using `ALERT_ROUTING_POLICY` in `alert-policy.ts`. Only explicit
`spoken` entries call the existing `VoiceNotices.route`: a currently broken
voice-to-orch path, security, or spend. Today only `voice_routing_target_wrong`
is spoken; the disabled spend alert is classified for later enablement. All
routine alerts and unknown safe names go to `VOICE_BLOCKED_TERMINAL` (default
`orch`) through the existing `OrchestratorTransport`, with poller-owned retries,
a fixed `[voice-alert] ` prefix on orch messages, and an `alert.routed` log
containing name, route, and status. This avoids the
Docker/Colima outbound loopback boundary. Nothing sends a webhook or makes an HTTP request back to the
voice server. History recording is independent of usage reporting in the pinned
[v1.2.0 source](https://github.com/openobserve/openobserve/blob/v1.2.0/src/usage_reporting/src/lib.rs).

The poller reads the existing owner-only, mode-0600
`~/.config/console-observability/openobserve.env` credentials at each tick, using
the unquoted `ZO_ROOT_USER_EMAIL` and `ZO_ROOT_USER_PASSWORD` assignments documented
in [openobserve.env.example](openobserve.env.example). Values never enter logs,
notice text, or cursor state. The endpoint is fixed to `127.0.0.1:5080`; redirects
are rejected. The live `GET` was verified with a 200 response and empty history;
no synthetic live firing, import, or voice-server restart was performed.

`alertNoticesEnabled` is a live voice setting, default `true`; set it to `false`
in the existing private voice settings file or through `/api/settings` to stop
polling without a restart. The first poll runs one minute after server startup.
Responses mode never creates the poller. Shutdown cancels its interval and request.
There is no separate service or launchd job.

The private `VOICE_STATE_DIR/alert-poller.json` stores an atomic mode-0600 cursor
and dedupe entries keyed by alert name plus trigger timestamp. Each tick reads
at most 1,000 history rows / 1 MiB, with a three-second timeout, and admits at most
five deliveries across both routes, retaining the rest for later ticks. Catch-up
covers at most the last 24 hours; a five-minute overlap catches delayed history ingestion. Records arriving
later than that overlap, older downtime, and sustained history volume exceeding
the page/catch-up limits are outside the delivery guarantee. Dedupe state is bounded
to 1,000 entries and pruned behind the overlap. Only bounded alert identifiers
(lowercase letters, digits and underscores) in the
`default` organization with `status: firing` and `is_silenced: false` are admitted.
Unknown names always go to orch. This does not enable any disabled definition.

No active call (`409`) or a full notice rate limit (`429`) leaves the firing
eligible for a later tick. Other notice admission failures and non-success orch
deliveries (busy, blocked, or hc failure) retain the firing and limit cursor
advancement for retry next tick, without moving behind the tick-start cursor.
The tick keeps processing the other route; later
firings on the failed route wait for the next tick. Successful deliveries beyond
the pinned cursor remain deduped across restart.
Normal, error, suppressed, silenced, malformed-name, and foreign events do not
generate deliveries. Both routes use the same fixed wording and alert name only;
query rows, response/error content, and secrets are excluded. Successful queue admission is the receipt: the existing
floor gate can still drop an accepted notice, and a crash between admission and
cursor persistence can replay it. Corrupt/unsafe state or credentials fail closed
with a fixed local `alert.poll_failed` log and never silently reset the cursor.
The existing `VoiceNotices` two-minute dedupe and six-per-minute limit also apply.

After review, orch can import these definitions using the native alert importer,
or run the following from the repository root to create/update each rule by name.
This command makes live writes and is an operator step; CI does not run it. It
creates no destination and keeps the four held rules disabled. The definition's
`enabled` field is applied directly, so load the reviewed voice-server code at an
approved restart before import if proactive notice delivery is required immediately.

```sh
node --input-type=module <<'JS'
import { readFileSync } from 'node:fs';
import { loadAlertAuthorization } from './voice/src/alert-poller.ts';
const base = 'http://127.0.0.1:5080/api/v2/default/alerts';
const authorization = loadAlertAuthorization();
async function request(url, method = 'GET', body) {
  const response = await fetch(url, {
    method, headers: { Authorization: authorization, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    redirect: 'error', signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error(`OpenObserve returned HTTP ${response.status}`);
  return response;
}
const { list } = await (await request(base)).json();
if (!Array.isArray(list)) throw new Error('Unexpected alert list');
const definitions = JSON.parse(readFileSync('observability/definitions/alerts.json', 'utf8'));
for (const definition of definitions) {
  const matches = list.filter(item => item.name === definition.name);
  if (matches.length > 1) throw new Error('Duplicate alert name; resolve before import');
  const existing = matches[0];
  await request(existing ? `${base}/${encodeURIComponent(existing.alert_id)}` : base,
    existing ? 'PUT' : 'POST', definition);
}
console.log('Imported 12 alert definitions: 8 enabled, 4 held.');
JS
```

Verify the enabled set through a read-only `GET /api/v2/default/alerts`, then check
Alert History and the next active call. Do not use the API's manual trigger endpoint
as a read-only verification step. To roll back notices, set `alertNoticesEnabled`
to `false`; to stop alert evaluation as well, disable the eight imported rules.
The separately planned sweep/sync and send-spool rules remain in
[alerts.planned.json](definitions/alerts.planned.json), outside these twelve.

These queries use structured producer events rather than parsing arbitrary agent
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

After approval and startup (before enabling live producers), run a synthetic
probe through the running `otelcol-contrib 0.166.0` container placing fake
sensitive values (including `xoxb-...`, 40-char AWS-secret shapes, `sk-...`, and
free text) on every covered surface — scope attributes/names, log body/event_name,
span name/status/links/events, metric name/description/metadata/exemplars, and
allowlisted/disallowed attributes — and confirm credentials never survive into
OpenObserve. Safe text should survive in every string log body.
After live wiring, check a fake request by correlation ID in Logs, follow its
trace in Traces, and verify that secret/content attributes never survive; log
bodies must retain ordinary text with secrets redacted and the byte cap enforced. Then export the configured dashboards/alerts from the UI as a
deployment-specific backup. Imports and alerts have not been activated by this
milestone.

## Local log bodies

Accepted `session.input_transcript.delta` and `session.output_transcript.delta`
events now emit `voice.transcript` through the existing voice telemetry logger.
Each log body contains that accepted transcript chunk, with `voice.session_id`
and `voice.turn.role` (`user` or `assistant`) as allowlisted attributes. Invalid,
future-dated, duplicate, empty, and post-close events are not exported. The source
is the spoken transcript, including ordinary assistant speech and question answers,
rather than unspoken orchestrator reply text. Upstream speech can arrive in deltas,
so one utterance may span multiple records; filter by session and role to read it.
Transcript text is never written to the private JSONL log.
String bodies from every producer are retained independently of service, scope,
event name, or transcript metadata. Non-string bodies are blanked.

The server's JSONL logger reuses the existing SDK and exports each entry as
`server.log`: `message` when it is a string, otherwise the serialized JSON entry.
This separate event keeps existing named lifecycle event counts unchanged, and
attributes still pass through the same voice allowlist. File/stdout output stays
unchanged if OTLP fails. SDK drop diagnostics remain local to avoid feeding
export failures back into the exporter.

**Split-secret limit:** redaction runs separately on each accepted delta. A secret
whose pattern spans adjacent records can escape both producer and collector
redaction, and phrase search across those boundaries is limited. This change does
not buffer or join turns: the current log path has no reliable turn-completion
signal. Do not treat regex redaction as a guarantee that transcript bodies contain
no secrets.

The voice transcript producer redacts secrets before enqueuing the OTLP log and
truncates to at most 8,192 UTF-8 bytes. Ordinary SDK string bodies pass through to
the local collector. The collector redacts every string body independently using the
same regex set as `blocked_values`: Bearer tokens, `sk-`, GitHub tokens, Slack tokens,
AWS access-key IDs and 40-character base64-shaped secrets, and JWTs. JWTs are scrubbed
before their components can match a base64-secret rule, and a second base64 pass
catches adjacent secrets that share a delimiter. Redaction runs before truncation,
including when a secret crosses the byte limit. Collector `Substring(..., true)`
keeps the cap UTF-8 safe in the pinned [0.166.0 implementation](https://github.com/open-telemetry/opentelemetry-collector-contrib/blob/v0.166.0/pkg/ottl/ottlfuncs/func_substring.go).
The voice wrapper still rejects malformed transcript metadata. The collector
accepts ordinary strings without requiring that metadata, and its attribute
allowlist still excludes free text.

Storage is local: the producer permits only a loopback OTLP endpoint; the collector
exports to the Compose stack's OpenObserve, published at `127.0.0.1:5080`. No external
transcript exporter is added. Sanitized transcripts persist in the local
`openobserve_data` volume and may wait in `otelcol_queue` during exporter retries.
The configured OpenObserve retention is 30 days
(`ZO_COMPACT_DATA_RETENTION_DAYS=30`), with deletion handled by its compactor.

To purge persisted transcripts and pending queued copies, first stop the voice
producer or disable its OTLP export using the approved service procedure, then
run the following from the **deployed** `observability/` directory using the same
Compose project name and overlays as the running stack:

```sh
# Destructive: removes OpenObserve data AND the collector's pending queue.
docker compose -f compose.yaml down -v
# After the approved restart, both named volumes are recreated empty.
docker compose -f compose.yaml up -d
```

`down` without `-v` preserves both volumes and does not purge data. Clearing both
volumes prevents queued transcripts from being re-imported on startup. These
commands remove all local telemetry in those volumes, not just transcript logs.
This change supplies code and instructions only; it does not execute a purge or
restart any service.

## Part D: voice request instrumentation

The voice server creates a `voice.request` span when the bridge starts sending
an assembled request. Its request ID is the `correlation_id`. Pending-state
callbacks and the private inbox retain `traceparent` and `correlation_id` through
requeues, compaction and recovery. Request JSONL records include `trace_id` and
`span_id`, even when export is disabled. No legacy `pending-request.json` file
is created.

Each request span ends once. A span ends as `delivered` only when the voice
session closes after the request was sent and before another outcome. Otherwise,
a sent request ends as `answered`, `timed_out`, `superseded` or `failed` in
`event.name`. Closing before delivery ends it as `failed`. `duration_ms` measures
the dispatch-to-outcome window. JSONL also records a `request.finished` event
with the outcome and duration.

Stop and StopFailure send `orch_session_id` from hook input. The authenticated
reply endpoint validates its shape and checks it against the hook identity's
`sessionId`. Invalid or mismatched values are treated as absent: the server skips
the join, logs `hook.orch_session_id_invalid` without the value, and continues
normal reply delivery. This telemetry field is stored separately from the inbox's
existing session-matching identity. Older hooks may omit it. Request spans and
associated JSONL records attach the safe `orch.session_id` from this join or an existing
inbox acknowledgement. Use that session ID and the request's time window to
find the orchestrator interaction; Stop's environment or payload does not supply
a trace parent.

Accepted late answers create a `voice.reply` child of the persisted request
context, with the session join and an `answered` or `failed` outcome. The original
request's completion remains intact. This also handles replies recovered from
the inbox after the voice session ends. Duplicate answers create no new span.
Every empty-transcript dispatch increments `empty_transcript`, including the
stalled-transcript path. Attributes carry only allowlisted metadata. The bridge
also exports accepted user/assistant transcript text as explicit `voice.transcript`
log bodies; the private inbox is unchanged. JSONL remains a local file and is not
forwarded. The invalid-session diagnostic and all other event bodies remain blank.

To enable exports after deploying this code, restart the voice server with
`OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318` in its process environment and
a local collector listening there. Leaving the variable unset keeps exports
disabled. No additional hook environment variable or dependency is required.
The code and tests do not start a collector or restart the running voice server.

Mock tests cover all outcomes, pending and requeued context, session validation,
late replies, empty transcripts, privacy and disabled exports. Real collector
and backend ingestion remain unverified. Executor run-span emission, scheduled
job producers, session heartbeats and agent configuration remain separate work.

## Upstream references

- [OpenObserve self-hosted Docker docs](https://openobserve.ai/docs/getting-started/),
  [OpenObserve OSS ECR gallery](https://gallery.ecr.aws/zinclabs/openobserve),
  [OTLP ingestion](https://openobserve.ai/docs/ingestion/logs/otlp/),
  [environment reference](https://openobserve.ai/docs/administration/configuration/environment-variables/).
- [OTel Collector Docker install](https://opentelemetry.io/docs/collector/install/docker/),
  [Collector 0.166.0 release](https://github.com/open-telemetry/opentelemetry-collector-releases/releases/tag/v0.166.0),
  [persistent exporter queues](https://github.com/open-telemetry/opentelemetry-collector/blob/v0.166.0/exporter/exporterhelper/README.md),
  [file storage limits](https://github.com/open-telemetry/opentelemetry-collector-contrib/blob/v0.166.0/extension/storage/filestorage/README.md),
  [transform](https://github.com/open-telemetry/opentelemetry-collector-contrib/blob/v0.166.0/processor/transformprocessor/README.md),
  [redaction](https://github.com/open-telemetry/opentelemetry-collector-contrib/blob/v0.166.0/processor/redactionprocessor/README.md),
  [bearer auth](https://github.com/open-telemetry/opentelemetry-collector-contrib/blob/v0.166.0/extension/bearertokenauthextension/README.md).
- [Colima README](https://github.com/abiosoft/colima/blob/main/README.md),
  [Docker Subscription Service Agreement](https://www.docker.com/legal/docker-subscription-service-agreement/),
  [Docker Engine on Ubuntu](https://docs.docker.com/engine/install/ubuntu/).
- Pinned native [dashboard import example](https://github.com/openobserve/openobserve/blob/v1.2.0/tests/test-data/dashboard1-import.json),
  [scheduled alert import example](https://github.com/openobserve/openobserve/blob/v1.2.0/tests/test-data/AlertMultiScheduled.json),
  [OTLP log field mapping](https://github.com/openobserve/openobserve/blob/v1.2.0/src/core/src/logs/otlp.rs).


## Orchestrator producer profiles and native Claude Code

`safe-attributes.ts` defines the 69-key voice profile,
38-key watcher profile and 31-key Claude Code profile. The watcher additionally permits opaque `tool_use_id` for denied-tool joins;
it was already in the collector union and remains forbidden on metrics.
The 20 common keys include
`failure.count` and `orch.session_id` in both voice and watcher profiles. Collector
redaction allows exactly their deduplicated union (117 keys). It still rejects
bare `type`, `source`, `outcome`, `decision`, `trigger`, and `tool_name`, as well as
content, host identity, paths, user email, and repository identity keys.

The voice entrypoint imports the exported `createVoiceTelemetryForWrapper`
factory, which clamps voice options and carries a module-private symbol. The
symbol is never exported or accepted as a generic caller option. It identifies
the voice transcript path's metadata validation and producer-side redaction/cap.
The voice entrypoint forcibly uses its voice profile, service, and scope even if
a caller supplies different options. The core defaults to the common metadata
allowlist. All producers may export string bodies; collector secret redaction and
the 8 KiB cap apply to every body independently of the attribute profile.
The shared SDK accepts only keys in the voice/watcher producer profiles; native
Claude-specific keys are collector-only. Other producers can import the shared core:

```js
import { createTelemetry } from './observability/telemetry-core.ts';
import { ORCH_SAFE_ATTRIBUTE_KEYS } from './observability/safe-attributes.ts';
const telemetry = createTelemetry({
  serviceName: 'console-orch-watcher', scopeName: 'console.orch',
  allowedKeys: ORCH_SAFE_ATTRIBUTE_KEYS,
});
```

The core refuses keys outside the SDK producer profiles. Watcher enums, opaque task
and branch IDs, and duration fields have additional value checks. Task, parent,
worker-session, native-session, prompt, tool-use, branch, and terminal identifiers
stay on logs/spans and are stripped from metric datapoints and metric resources.
The watcher itself remains on its no-op emitter until the separate PR 3 wiring.
The core deliberately resolves SDK packages via `voice/package.json` and imports
voice's secret redactor; deploy/move these files together if voice is relocated.

Collector normalization is gated on native `service.name=claude-code` or scope
`com.anthropic.claude_code`. It maps built-in tool names to `tool_name_safe`,
collapses custom `mcp__*` names to `mcp_other`, and uses `other` for unsupported
names/types. This fixed list is intentionally conservative; extend it only from
a reviewed real native capture. The fixture is synthetic: native alias values
and user-defined `agent_type` names still require an activation-time privacy probe.
Generic native attributes become `claude.*`, metric `type` becomes
`claude.metric_type`, and `status_code` becomes `http.status_code`. All original
body/link/status/scope/exemplar redaction stays in place, with error propagation
and `allow_all_keys: false` unchanged. See the pinned
[transform processor contract](https://github.com/open-telemetry/opentelemetry-collector-contrib/blob/v0.166.0/processor/transformprocessor/README.md).

`make -C observability validate` includes a synthetic Claude Code 2.1.336 fixture
through the digest-pinned 0.166.0 collector. It validates the actual base and
merged tailnet configs, then reads/writes temporary OTLP JSON files in a read-only
container with networking disabled and no published ports. No production service,
state or credentials are used. Docker absence is reported as a local skip;
`REQUIRE_COLLECTOR_FIXTURE=1` makes it required, and the observability CI job sets
that flag. Temporary `.collector-fixture-*` directories are removed after tests.

### Private launcher example (documentation only)

After separate activation approval, set native telemetry in the private launcher
rather than project settings. Keep real host paths, tokens, and launcher files
outside this repository. Claude Code documents the content and cardinality flags
in its [monitoring reference](https://code.claude.com/docs/en/monitoring-usage).

```sh
export CLAUDE_CODE_ENABLE_TELEMETRY=1
export CLAUDE_CODE_ENHANCED_TELEMETRY_BETA=1
export OTEL_METRICS_EXPORTER=otlp
export OTEL_LOGS_EXPORTER=otlp
export OTEL_TRACES_EXPORTER=otlp
export OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318
export OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
export OTEL_METRIC_EXPORT_INTERVAL=15000
export OTEL_LOGS_EXPORT_INTERVAL=5000
export OTEL_TRACES_EXPORT_INTERVAL=5000
export OTEL_RESOURCE_ATTRIBUTES="console.role=orchestrator,hc.terminal=${HC_TERMINAL_ID:-orch}"
export OTEL_METRICS_INCLUDE_SESSION_ID=false
export OTEL_METRICS_INCLUDE_RESOURCE_ATTRIBUTES=false
export OTEL_METRICS_INCLUDE_ACCOUNT_UUID=false
export OTEL_METRICS_INCLUDE_REPOSITORY=false
export OTEL_LOG_USER_PROMPTS=0
export OTEL_LOG_ASSISTANT_RESPONSES=0
export OTEL_LOG_TOOL_DETAILS=0
export OTEL_LOG_TOOL_CONTENT=0
export OTEL_LOG_RAW_API_BODIES=0
export OTEL_RESOURCE_INCLUDE_HOST=0
```

The collector is a second privacy boundary; source flags remain required.
Activation still requires pinned validation, synthetic wire probes, and explicit
approval before collector recreation or orchestrator restart. Rollback unsets
`CLAUDE_CODE_ENABLE_TELEMETRY` in the private launcher. This PR does not edit that
launcher, settings, hook configuration, or a running collector.
