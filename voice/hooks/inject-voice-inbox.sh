#!/bin/sh
dir="${VOICE_STATE_DIR:-$HOME/.config/console-voice}"
[ -e "$dir/pending.flag" ] || { [ -n "${HC_TERMINAL_ID:-}" ] && [ -e "$dir/orch-idle.flag" ]; } \
  || [ -n "${VOICE_CONFIG_FILE:-}" ] || [ -f "$(dirname "$0")/../.env.local" ] || exit 0
exec node "$(dirname "$0")/inject-voice-inbox.mjs"
