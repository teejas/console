# State and durability

Executor state is stored as private JSON under the configured run directory.
Updates use a file lock, atomic replacement and checked state transitions.
`starting` is persisted before launch; an uncertain outcome is reconciled rather
than silently relaunched. Terminal states remain final.

The shared wrapper writes bounded events, a report and a binary patch, then
atomically writes `result.json` last. Collection checks the patch size and hash
before mirroring artifacts or applying a successful result to quarantine.

Voice session and bridge state live in the server process. Private correlation
files validate hook replies, while structured JSONL logs append across restarts.
Those files do not restore a WebRTC session after a process restart.

Keep configuration, credentials, logs and task artifacts in their configured
private locations. See the [voice](../../voice/README.md) and
[executor](../../executors/README.md) documentation for exact limits and setup.
