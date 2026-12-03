# Console Voice: Orchestrator transport

The selected transport is `hc send`, verified by the M4b-0 live round trip.
`src/orchestrator-transport.mjs` is shared by the spike and the voice bridge.
The bridge is a pure state machine; GPT-Live server wiring follows in M4b-4.

Run the dependency-free tests from this directory with `node --test` (Node 22).
Tests use fake tokens, temporary state, stubbed hc calls, and HTTP listeners on
port 0. They never send a message to a live terminal.

## Install the reply hooks (Orchestrator only)

Merge these handlers into the existing hook arrays in the Orchestrator's
settings; preserve existing handlers. This implementation does not edit that
project or restart sessions. No SessionStart handler is required.

```json
{
  "hooks": {
    "Stop": [{ "hooks": [{
      "type": "command",
      "command": "node \"$CONSOLE_ROOT/voice/hooks/stop-voice-reply.mjs\"",
      "timeout": 10
    }] }],
    "StopFailure": [{ "hooks": [{
      "type": "command",
      "command": "node \"$CONSOLE_ROOT/voice/hooks/stop-voice-reply.mjs\"",
      "timeout": 10
    }] }]
  }
}
```

Messages beginning `[voice:<id>]` receive a concise reply beginning
`[voice-reply:<id>] `, with the same ID. The spike asks for its exact reply.

`Stop` matches only a tagged `last_assistant_message`; it never reads a transcript
or falls back to pending state. `StopFailure` uses the pending ID only when
`sentAtMs` is less than the configured reply window old and is not in the future. It forwards a
fixed failure notice and an allowlisted error category, never raw API error
details. The hook is silent and always exits zero, including on malformed input,
insecure state, or an unreachable receiver.

## State and authentication

The default state directory is `~/.config/console-voice`, mode 0700, owned by the
current user. `VOICE_STATE_DIR` overrides it for isolated tests or installations.
Use the same override for the hooks and runner. `PORT` defaults to 4791 and must
agree between the hook and runner.

Server JSONL events append to `server.jsonl` in the state directory as well as
stdout. `VOICE_LOG_FILE` selects another filename in that same directory. The
file is mode 0600, rejects symlinks, and is preserved across restarts. JSONL logs
are gitignored. `VOICE_USD_PER_MINUTE` sets the active-minute price (default
`0.05` for gpt-live-1.1). Each known session usage is logged once with active
seconds, close reason and estimated USD; shutdown uses the last provider usage
if available and never substitutes elapsed wall time for unknown active usage.

An existing directory at mode 0755 is refused before token creation or delivery.
The CLI reports `state_directory_insecure_mode` and tells Tejas to run:

```sh
chmod 700 ~/.config/console-voice
```

For `VOICE_STATE_DIR`, apply `chmod 700` to that directory instead. Existing
permissions are never changed automatically. Mode 0700 hides runtime filenames
and pending-request activity in addition to the 0600 protection on each file.

The runner creates `hook-token` if absent at mode 0600, never prints it, and
preserves an existing token. The hook rejects wrong modes, symlinks, wrong
ownership, empty contents, or invalid header characters using the shared
race-safe file loader. The transport and spike never read the OpenAI API key.

The temporary receiver requires a constant-time bearer comparison, loopback
source, and no Tailscale/forwarded headers. The runner refuses to overwrite an
active `pending-request.json`. It removes its own pending state on completion or
timeout and retains the token.

## Delivery and cancellation

`OrchestratorTransport({ hcBin = 'hc', terminal = 'orch', ... })` invokes hc with
`execFile` and `shell: false`, passing text as one argument. It checks a live
Claude Code target with `hc get` before sending.

Only `idle` and `done` are deliverable; `done` is ready but unseen in the UI.
The installed `hc send --if` accepts only `idle` or `working`. For `idle`, the
transport uses `--if idle`. Working and blocked sessions are never typed into;
working requests wait for an idle/done state. This avoids Enter approving a
permission dialog that opens while a working-session send is pending. For `done`, it checks
`hc get` and sends without `--if`. It never uses `--force`.

A send refused during a state race returns `{ status: 'busy', completion }`. One retry loop polls
at two-second intervals until delivery, cancellation, or the 45-second default
request limit. A send refused with exit code 10 or `status_mismatch` joins that
loop, including errors on stderr with empty/whitespace stdout. Fatal errors
return immediately with the hc command, exit code, and redacted stderr.
`started: false` on a successful send is not retried, since text was delivered.
Blocked dialogs, wrong-app, and finished targets are refused. The bridge retains one-receipt support for a future non-keystroke delivery
channel while working; the current transport never types into working sessions. `VOICE_REPLY_TIMEOUT_MS` defaults to
120000; the reply window and hook freshness start from confirmed delivery. The
45-second delivery budget remains separate.

Pass an `AbortSignal` to cancel a superseded request, including a running hc
subprocess; `close()` cancels pending busy retries. An optional absolute
`deadlineMs` also bounds retries and subprocess time. Delivery errors with an
uncertain outcome are not blindly resent.

## Run the live spike (Orchestrator only)

Install the hooks, ensure port 4791 is free, and run from `voice/`:

```sh
node scripts/spike-orch-roundtrip.mjs --transport hc
```

The runner binds `127.0.0.1:4791`, records the pending `spike-1` ID, sends the
planned ping using the shared transport, and waits up to 60 seconds total for
both delivery and an authenticated Stop reply with ID `spike-1` and text `pong`.
Success prints latency, backend, and the filtered reply payload. Failure exits
nonzero with a fixed error category. The listener and retry work are stopped.

The runner and transport share the 60-second deadline. Before delivery, expiry
is `transport_busy_timeout` (with the last observed status) or
`transport_send_timeout`. `hook_timeout` means delivery succeeded but the reply
missed the deadline. Removing pending state is cleanup, not proof of delivery.

Diagnostics distinguish directory permissions/ownership, token validation or
creation, listener binding, pending-file conflicts, and transport failures.
hc errors print `exit_code` and bounded, sanitized `stderr`: known tokens,
echoed request text, credential patterns, paths, and terminal control characters
are redacted. Child-process error messages, which may echo arguments, are never
printed.


## Blocked-dialog alerts

While a client-mode voice session is live, the server reads `hc get` about every
3 seconds. It speaks a notice on a blocked transition, repeats about every
30 seconds, and says once when the dialog clears. Configure the timers with
`VOICE_BLOCKED_POLL_MS` and `VOICE_BLOCKED_REPEAT_MS`. Question/permission kinds
use fixed notices; dialog contents are never spoken, logged, answered or approved.
The dashboard polls the same safe state and shows a red banner. Pending voice
requests retry without typing into the blocked or working terminal.

Alerts use `session.instructions.append` with `delegation_id: null` and an
immediate spoken-notice instruction, supported for session-wide updates by the
[Live server-controls guide](https://developers.openai.com/api/docs/guides/voice-server-controls?api=live)
and [spoken disclosure example](https://developers.openai.com/api/docs/guides/live-conversations#deliver-a-disclosure).
GPT-Live controls audio generation; an append acknowledgement alone does not
prove playback. No Realtime conversation-item or response-create event is sent.


## Transcript delivery diagnostics

The transcript clock may lead server wall time. `VOICE_TRANSCRIPT_FUTURE_MARGIN_MS`
defaults to 120000 (two minutes); the absolute session timestamp bound remains.
Rejections log once per reason with numeric end/elapsed/ceiling timestamps, never
transcript text. Delegations and empty assemblies log offsets, the consumed
boundary and newest accepted user timestamps. After two empty delegations without
new accepted user speech, the third asks the user to disconnect and reconnect;
further empty delegations stay silent until user deltas arrive again.

## Private runtime configuration

JavaScript settings use environment variables and a private `voice/.env.local`.
Copy `config.example.env`, fill placeholders, and set mode 0600; explicit env vars
win. `VOICE_CONFIG_FILE` selects another private env file. Paths may begin with
`$HOME` or `~/`. Tailscale access requires both `TAILSCALE_HOST` and
`ALLOWED_TAILSCALE_LOGIN`; there is no real host or login fallback. With
`ALLOW_TAILSCALE=0`, loopback access works without either value. Hooks and the
server read the same configuration and reply timeout. Existing processes need a
manual restart to load config changes; editing files does not restart the server.
