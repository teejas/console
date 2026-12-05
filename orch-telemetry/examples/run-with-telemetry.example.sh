#!/usr/bin/env bash
# Generic private-launcher building block. This file is not installed or run.
set -u
if [ "$#" -eq 0 ]; then
  printf '%s\n' 'usage: run-with-telemetry.example.sh command [args...]' >&2
  exit 2
fi
orch_node=${ORCH_NODE_BIN:-node}
orch_emitter=${ORCH_HOOK_EMITTER:-/path/to/console/orch-telemetry/src/hook-emit.mjs}
ORCH_PROCESS_INSTANCE_ID=$("$orch_node" -e 'process.stdout.write(require("node:crypto").randomUUID())' 2>/dev/null || true)
export ORCH_PROCESS_INSTANCE_ID
printf '%s\n' '{"hook_event_name":"ProcessStart"}' | "$orch_node" "$orch_emitter" >/dev/null 2>&1 || true
orch_exit() {
  orch_status=$?
  printf '{"hook_event_name":"ProcessExit","exit_code":%d}\n' "$orch_status" | "$orch_node" "$orch_emitter" >/dev/null 2>&1 || true
  exit "$orch_status"
}
trap orch_exit EXIT
"$@"
exit "$?"
