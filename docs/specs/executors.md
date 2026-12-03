# Executor contract

The Python [API](../../executors/contract.py) provides `start`, `stream`, `status`,
`cancel`, `collect` and `cleanup`. The [task](../../executors/task.schema.json) and
[result](../../executors/result.schema.json) schemas define their data.

A task pins its base commit, model, run ID and timeout. The current harness is
Claude Code. Laptop trust comes from configured repository bindings and main
ancestry; cloud execution is a separately configured POC. Caller-supplied trust
and non-empty credential requests are rejected.

Run state advances from `queued` through `starting` and `running` to a terminal
result. A transport interruption becomes `outcome_unknown` and is reconciled
before any new launch. Cancellation stops the wrapper's process group.

Collection verifies artifact sizes and patch hashes. Successful patches are
applied in a disposable quarantine, inspected and secret-scanned for manual
review. Cleanup retains failed work for explicit handling. See the
[executor README](../../executors/README.md) for configuration and operational details.
