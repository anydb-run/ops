#!/usr/bin/env bash

set -uo pipefail
DIR=$(realpath "$0") && DIR=${DIR%/*}
cd "$DIR"

HOSTS=${HOSTS:-"c1 c2 c3 n1 pj"}
cmd="$*"
if [ -z "$cmd" ]; then
  echo "usage: $0 <command...>" >&2
  exit 1
fi

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

pids=()
for h in $HOSTS; do
  (
    ssh -o BatchMode=yes -o ConnectTimeout=10 -o LogLevel=ERROR "$h" "$cmd" >"$tmp/$h.log" 2>&1
    echo $? >"$tmp/$h.rc"
  ) &
  pids+=($!)
done

for p in "${pids[@]}"; do
  wait "$p"
done

fail=0
for h in $HOSTS; do
  sed "s/^/[$h] /" "$tmp/$h.log"
  rc=$(cat "$tmp/$h.rc" 2>/dev/null || echo 255)
  if [ "$rc" != 0 ]; then
    echo "[$h] FAILED (exit $rc)" >&2
    fail=1
  fi
done

exit $fail
