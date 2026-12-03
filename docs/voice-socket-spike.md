# Voice delivery through Claude Code's session socket

Date: 2026-12-03. Tested on macOS with Claude Code **2.1.335**, interactive
`claude --model opus`, low effort. **Recommendation: yes for the local MVP,
with the existing inbox acknowledgement retained.** Delivery worked at idle
and during a foreground tool call. This is a feasible replacement for terminal
typing, but socket-write success alone cannot establish delivery. The JSON
message format is an implementation detail of the tested build. [B1, E1]

## Scope and evidence

All session connections targeted throwaways created for this experiment with
`hc run --bg --parent "$SPIKE_PARENT_TERMINAL" --no-notify --label role=spike`.
The original exchange used receiver `t3s` and sender `t3v`; additional throwaways
`t3w`, `t3x`, and `t3y` tested hold, refuse, and hooks. Every throwaway used Opus and was killed
after its results were collected. No permission dialog was answered. The
orchestrator's inbox was never opened or messaged; the voice service was not
restarted or modified. Five sessions were created in total, at most two live
at once. [E1]

Sources below distinguish documentation, installed implementation, and direct
observations. Native Windows and Linux behavior is **source-backed but not
experimentally verified here**. [D1, B1]

## Finding the target

The supported discovery surfaces are `/status` → **Peer address**, which shows
`uds:<path>`, and `CLAUDE_CODE_MESSAGING_SOCKET` in the target's hooks and Bash
commands. The variable is exported before `SessionStart`. Do not assume the
launching shell's environment contains a subsequently created session's
address. Our private SessionStart hook captured the socket and child token to
a mode-0600 file without printing either credential. [D1, E1]

The installed `ListAgents` implementation reads session registrations under
`$CLAUDE_CONFIG_DIR/sessions`, defaulting to `~/.claude/sessions`. Each
`<pid>.json` includes `sessionId`, `messagingSocketPath`, `name`, and process
identity fields. The receiver's registration matched its captured environment.
Its directory was mode 0700; the JSON record was 0644. Real `SendMessage`
resolves the named session and validates endpoint process identity. [B2, E1]

The default Unix address is based on the runtime/temp directory, under
`cc-socks/<pid>.sock`, with `/tmp/cc-socks-<uid>/<pid>.sock` as a fallback.
Paths can move aside on collisions. The receiver's socket was mode 0600 and
its containing directory 0700. **Do not discover the orchestrator by blindly
choosing the newest socket or by guessing a PID.** A server integration should
register the intended session ID and socket from its own SessionStart hook,
refresh them on restart, and validate the live registration. [D1, B1, E1]

## Authentication and wire format

The stream is UTF-8 newline-delimited JSON. There is no challenge/response
handshake. If used, this is the first line; send the message immediately after
it on the same connection, then half-close the write side: [D1, B1, B2]

```json
{"type":"auth","token":"<redacted>"}
```

On macOS/Linux the auth line is **optional**. On native Windows it is required.
In the installed implementation, an invalid optional auth frame does not
establish token identity, but does not itself close a Unix connection. Missing
or invalid required auth closes the connection. The receiver closes a
connection that supplies no complete line within 30 seconds. [D1, B1]

There are two independently generated per-session tokens, each 16 random bytes
encoded as 32 hex characters: [B2]

| Token | Location and use | Evidence |
| --- | --- | --- |
| Peer token | Published in `sessions/<pid>.<sha256-of-canonical-socket-path>.key`; used by the built-in sender for the target | B2; receiver's key file inspected without displaying its contents |
| Child token | Exported as `CLAUDE_CODE_MESSAGING_TOKEN` to the target's children; distinct from the peer token | B1, B2; private SessionStart capture |

The key file was 0600 inside the 0700 sessions directory. A separate process
running as the same OS user could read it, and our experiment did so without
printing it. The exported child token is not the published peer token. Its
storage outside the target depends on whether a hook or child saves it; our
capture was only for this experiment. [B1, B2, E1]

The distinction matters for default inbound policy: child-token authentication
can support an own-child classification when process evidence is unavailable.
On macOS, a live process positively identified as a non-child does not become
an own-child merely by presenting that token. Explicit `hold` and `refuse`
still apply. Do not use the target's child token to claim that an independent
voice server is its child. [D1, B1]

The prototype sends this message line, with a fresh UUID: [B1, E1]

```json
{"type":"user","message":{"role":"user","content":"[voice:request-id] text"},"from":"console-voice","priority":"next","msg_id":"<uuid>"}
```

`message.content` must be a nonempty string. `priority:"next"` queues ordinary
processing. Optional `session_id` restricts the target session ID; a mismatch
is dropped. The prototype leaves it out because its required CLI takes only a
socket and text. The receiver mints its own message UUID for a default socket;
a supplied `uuid` is preserved only with an explicit `--messaging-socket-path`.
There is a 1,048,576-character receive-buffer limit, rate limiting, duplicate
suppression, and bounded queues. The prototype uses a conservative 1,000,000-byte
frame limit and a five-second connection deadline. It implements no retries.
[B1, B2; prototype]

The native sender adds `msgV:1`, a message ID, its real `from:"uds:..."` reply
address, and a content wrapper of this form. Names, paths, and message IDs below
are placeholders: [B2]

```text
<cross-session-message from="uds:<sender-socket>" from-name="<sender-name>" from-mode="prompting">
message text
</cross-session-message>
```

That envelope differs from the minimal prototype and gives the native exchange
its compact sender-name rendering. The prototype's `from:"console-voice"` is
an attribution string, not a valid reply socket or authenticated voice identity.
It intentionally does not impersonate a Claude session. [B1, B2, E1]

**No in-band delivery acknowledgement:** the Unix server closes the connection
after EOF, while queued processing can continue. Native peer status receipts,
where applicable, use a separate reply address. They are not a synchronous
positive receipt on this connection. The prototype reports
`{"status":"written","acknowledged":false,"messageId":"..."}`; hold and
refuse returned the same result as successful delivery. [B1, B2, E1]

## What the receiver and model see

The native sender used `ListAgents`, then `SendMessage` to only the named
throwaway receiver. These selected lines are literal `hc read` excerpts; blank
lines and unrelated screen content are omitted between separate blocks. [E1]

```text
› Message from @voice-spike-tx-ibb7: [peer:spike] Reply exactly PEER_EXCHANGE_OK and do not send a reply back. (ctrl+o to expand)

⏺ PEER_EXCHANGE_OK
```

For an idle receiver, the standalone prototype started a new turn. Its screen
began with the following lines, then displayed Claude Code's peer-origin
warning before the assistant response: [E1]

```text
❯ Another Claude session sent a message:
  [voice:spike-idle] Reply exactly SOCKET_IDLE_OK. Do not use any tools.
```

```text
⏺ SOCKET_IDLE_OK
```

The saved transcript records an idle delivery as a **user-role message with
`isMeta:true`, `origin.kind:"peer"`, `promptSource:"system"`, and
`turnOrigin:"peer"`**. It includes a warning distinguishing peer input from
human consent. Thus user-role transport does not make it a typed human request
or permission approval. The raw prototype does not display an `@console-voice`
name; the `[voice:…]` prefix stays visible. [B1, E1]

For the mid-turn test, `hc read` first showed `Bash(sleep 20)` still running;
`hc get` reported `working`. The message was queued at **19:06:36.090 UTC** and
removed with reason `absorbed_mid_turn` at **19:06:45.255 UTC**. The final screen
contained these consecutive lines: [E1]

```text
⏺ Bash(sleep 20)
  ⎿  (No output)
  ⎿  (timeout 30s)

❯ [voice:spike-mid-turn] The required final response is SOCKET_MID_TURN_OK. Do not use any more tools after the current sleep finishes.

⏺ SOCKET_MID_TURN_OK
```

Here the transcript stores a `queued_command` attachment, rendered with
`renderedRole:"system"`. The recorded API request contains the tool result
followed by a `<system-reminder id="...">` text block saying that another
session sent a message while Claude was working. It is consumed at a tool
boundary, not by interrupting the running tool. [E1]

A separate hook-instrumented throwaway confirmed that both idle and absorbed
mid-turn socket messages invoke **UserPromptSubmit with the original raw
`[voice:…]` prompt**, and that Stop fires with the final answer. Its mid-turn
sequence was: [E1]

```text
UserPromptSubmit  [voice:hook-busy] ...
PostToolUse       Bash
UserPromptSubmit  [voice:hook-mid] ...
Stop              HOOK_MID_OK
```

This is relevant to the existing ack hook, which matches `[voice:<id>]` at the
start of `input.prompt`. These were isolated recording hooks: the running voice
server and its authenticated hook round trip were **not tested**. [E1, R1]

## Inbound policy results

| Setting | Observed outcome | Sender result |
| --- | --- | --- |
| `accept` | Started idle turns and delivered at the next tool boundary mid-turn | Written, unacknowledged |
| `hold` | A notice said `not delivered to Claude (1 held)`; the requested answer did not appear | Written, unacknowledged |
| `refuse` | No incoming-message line or answer; no model input containing the marker appeared in the transcript | Written, unacknowledged |

These observations used fresh sessions with explicit `--settings` values.
Changing the contents of the already loaded flag-settings file did **not**
update policy in our initial attempt: the marker was still delivered under the
original `accept`. That attempt is not counted as a hold test. [E1]

The docs and installed policy implementation say a later effective `accept`
releases explicitly held messages; release was **not experimentally tested**.
Without an explicit setting, prompting receivers generally accept unclassified
senders, while receivers bypassing permissions hold messages without a matching
sender permission class. Own-child verification is a separate default-policy
exception. Repo/local settings can tighten `accept` to `hold` or `refuse`, and
invalid values hold messages. The experiment did not probe bypass-mode approval
dialogs or override any managed policy. [D1, B1]

## Security boundary and voice attribution

This is an **OS-user boundary**, not an application identity boundary. Other
ordinary OS users cannot traverse the private socket directory or open its
0600 socket. Code running as this user, unsandboxed apps, other local sessions,
and privileged processes can inject; on Unix they need no token. The published
peer token is also readable by the same user. The prototype's owner/mode and
symlink checks reduce accidental disclosure to an unsafe endpoint, but do not
verify the listening process or prevent same-user replacement races. [D1, B1,
B2, E1; prototype]

`from`, sender names, and `[voice:<id>]` are not signatures. OS-derived peer PID
is useful attribution but is not proof of voice intent. The orchestrator cannot
authenticate voice solely from this payload. A server integration should use
the existing private inbox and trusted hook to match a live request ID and
retrieve its canonical transcript, rather than trust arbitrary message text.
That distinguishes normal cooperating senders; protection from hostile code
under the same UID requires stronger process/credential isolation. Never treat
a peer message as consent to a pending permission dialog. [D1, B1, E1, R1]

## Proposed server change, not implemented

Use a small socket transport behind the existing transport interface, rather
than terminal typing. Keep the durable inbox, request IDs, UserPromptSubmit ack,
Stop reply tag, and blocked-state reporting. Both idle and mid-turn hook tests
support this reuse. The implementation would: [E1, R1; recommendation]

1. Register the intended session's socket and session ID from SessionStart into
   owner-only voice state; reject stale/mismatched registrations. Include
   `session_id` in each message and retain endpoint ownership checks. The
   prototype does not provide native `SendMessage`'s peer-PID validation.
2. Require an effective `crossSessionInbound:"accept"` for the intended session,
   with an explicit configuration decision. Do not forge `from-mode` or borrow
   a child token to evade holds. Never answer permission prompts through the
   socket.
3. Persist the delivery attempt before writing, with a new `session-socket`
   transport label. Keep hook-claim and socket paths mutually exclusive so a
   PostToolUse hook cannot duplicate a request already queued through the socket.
   Allow a busy turn to consume a queued message at its next tool boundary.
4. Use the observed UserPromptSubmit callback as the application acknowledgement
   and Stop as the answer. A closed socket means only written. Preserve an
   uncertain attempt rather than immediately resend after an ambiguous failure;
   retain request-ID deduplication and recovery through the inbox.
5. Pin/compatibility-test the Claude build, and surface unavailable, held,
   refused, or unacknowledged delivery honestly. Do not silently fall back to
   terminal typing after a possible socket delivery.

**Decision: yes**, replace `hc send` typing for ordinary local voice requests
once those integration changes are made. The spike proves the transport and
hook entry points; it does not prove a production voice round trip, stable wire
API, exactly-once delivery, or distinct trust for voice versus other same-user
processes. `server.mjs` and the live service remain unchanged. [E1, R1;
recommendation]

## Prototype use and verification

```sh
node voice/bin/send-to-session.mjs "$TEST_SESSION_SOCKET" '[voice:test] Reply pong'
node --test voice/test/send-to-session.test.mjs
(cd voice && npm test)
```

Only use an explicitly selected session you own/created. Optional auth reads
`CLAUDE_CODE_MESSAGING_TOKEN` only when `CLAUDE_CODE_MESSAGING_SOCKET` matches the
CLI target. Do not put a token in command arguments or print it. The prototype
has zero package dependencies and emits neither the text nor path in errors.
It rejects missing/non-socket endpoints, symlink leaves, foreign ownership,
group/other-accessible socket parents or sockets, invalid arguments, and large
frames. It has no native-Windows support, registry discovery, endpoint PID
attestation, durable deduplication, or automatic retry. [Prototype]

Original spike verification: **5 focused tests and all 346 voice tests passed**. Focused cases
cover JSON framing/Unicode/newlines, auth ordering, truthful receipt semantics,
a stalled connection deadline, and unsafe endpoints. The real-session tests
covered native peer exchange, unauthenticated idle and mid-turn sends,
child-token auth-line delivery, hold/refuse, and idle/mid-turn hooks. All five
throwaways were confirmed finished after being killed. [E1]

The port to main also tests CLI help, sanitized argument errors, and target-scoped
environment authentication.

## Source registry and reproducibility

Only first-party documentation, the installed native bundle, our own
throwaways, and the repository's integration code were used. No third-party
protocol descriptions were used. [D1, B1, B2, E1, R1]

- **D1:** Anthropic, [Message your other Claude Code sessions](https://code.claude.com/docs/en/cross-session-messaging.md),
  fetched 2026-12-03 with the shell. Covers discovery, auth, inbound policy,
  presentation, delivery timing, and limits. Discovered through the official
  [documentation index](https://code.claude.com/docs/llms.txt). The payload JSON
  after auth is not specified there.
- **B1:** Installed Claude Code 2.1.335 native bundle at
  `$HOME/.local/share/claude/versions/2.1.335`, SHA-256
  `b76fab0438c7eecafb5461d11bec1fa038268f393795bed932f3b124bb12d27c`.
  Its embedded `chunk-vfckmh6s.js` starts at byte 350863981. Entry points include
  `cXd`/`mn` (bind/export), `nn` (line/auth parsing), `Qe` (user-message queue),
  and `Se` (own-child classification). Policy was also checked via the
  `crossSessionInbound`, `vbn`, and `Dxr` symbols. These minified symbols and
  offsets are build-specific.
- **B2:** Same bundle: `chunk-06cbzrwp.js` contains `fUd`, `pUd`, `mUd`, `T3a`,
  and `_Ud` for token generation/publication/read/auth framing and classification.
  The client chunk starting at byte 328467187 contains `Ae` (write/close and
  endpoint validation), `F`/`q` (session registry), and native message construction.
  `q4e` builds the cross-session content wrapper; `BIe` adds protocol version/ID.
- **E1:** Our `hc read` screens, target-only registry/key metadata, private
  SessionStart capture, debug logs, and JSONL/API-request records for the five
  throwaways listed above. Sensitive captures and full screens were kept outside
  the repository. The excerpts above omit account details, local user paths,
  credentials, and unrelated terminal content. No raw bundle or token is committed.
- **Prototype:** [zero-dependency sender](../voice/bin/send-to-session.mjs) and
  [focused tests](../voice/test/send-to-session.test.mjs), added by this spike.
- **R1:** Existing [transport](../voice/src/orchestrator-transport.mjs),
  [inbox delivery](../voice/src/inbox-delivery.mjs),
  [ack/injection hook](../voice/hooks/inject-voice-inbox.mjs), and
  [Stop reply hook](../voice/hooks/stop-voice-reply.mjs), read on this branch.

To reproduce static inspection without dumping credentials, read the installed
binary as bytes, search the symbols above with `rg -a` or Python byte searches,
and extract the NUL-delimited JavaScript segment containing each symbol. Inspect
only the throwaways' registration/key files, and report key presence/mode rather
than content. For live verification, start fresh named sessions under the
specified parent, capture their own env through SessionStart into private files,
use only those addresses, and collect screens with `hc read` before killing them.
[E1; methodology]
