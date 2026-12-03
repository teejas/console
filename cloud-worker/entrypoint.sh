#!/bin/sh
set -eu
# Each Claude process starts after restore, with fresh process-local RNG state.
# Runtime credential discovery happens per invocation, never at snapshot startup.
exec python3.12 /opt/worker/server.py
