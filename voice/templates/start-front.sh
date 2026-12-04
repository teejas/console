#!/bin/sh
# Operator template only. Install the front project/settings before invoking.
set -eu
FRONT_DIR=${FRONT_DIR:-"$HOME/front"}
if hc get front --json 2>/dev/null | node -e 'let s="";for await(const c of process.stdin)s+=c;process.exit(JSON.parse(s).state==="live"?0:1)' --input-type=module; then
  exit 0
fi
hc run --bg --name front --label role=voice-front --cwd "$FRONT_DIR" -- \
  claude --model claude-sonnet-5-5 --effort medium --name front \
  --permission-mode dontAsk \
  --setting-sources project,local \
  --tools "Read,Glob,Grep,SendMessage,Bash" \
  --add-dir "$HOME/handoff" \
  --settings '{"crossSessionInbound":"accept"}'
