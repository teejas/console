#!/bin/sh
# Operator template only. Install the secretary project/settings before invoking.
set -eu
SECRETARY_DIR=${SECRETARY_DIR:-"$HOME/secretary"}
if hc get secretary --json 2>/dev/null | node -e 'let s="";for await(const c of process.stdin)s+=c;process.exit(JSON.parse(s).state==="live"?0:1)' --input-type=module; then
  exit 0
fi
hc run --bg --name secretary --label role=voice-secretary --cwd "$SECRETARY_DIR" -- \
  claude --model claude-sonnet-5-5 --effort medium --name secretary \
  --permission-mode dontAsk \
  --setting-sources project,local \
  --strict-mcp-config \
  --tools "Read,Glob,Grep,SendMessage,Bash" \
  --add-dir "$HOME/handoff/secretary" \
  --settings '{"crossSessionInbound":"accept"}'
