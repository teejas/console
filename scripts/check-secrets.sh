#!/bin/sh
set -eu
base=${BASE:-origin/main}
head=${HEAD:-HEAD}
base=$(git rev-parse --verify "$base^{commit}")
head=$(git rev-parse --verify "$head^{commit}")
if [ "$base" = "$head" ]; then
  echo 'TruffleHog: empty commit range.'
  exit 0
fi
exec trufflehog git "file://$(pwd)" --since-commit "$base" --branch "$head" \
  --fail --no-verification --no-update --fail-on-scan-errors
