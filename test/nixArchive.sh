#!/usr/bin/env bash
# Run on Linux with GNU tools, Bash and zstd.
set -euo pipefail
base=$(mktemp -d)
trap 'rm -rf -- "$base"' EXIT
export LOGS_DIRECTORY=$base/log RETENTION_DAYS=185
mkdir -p "$LOGS_DIRECTORY/2023/07/01" "$LOGS_DIRECTORY/2024/01/01"
script=$(realpath nix/mod/journal-archive.sh)
cd "$LOGS_DIRECTORY"
timedatectl() { echo "${SYNC:-yes}"; }
df() { echo "${SPACE:-99000000000}"; }
date() { echo 1704078100; }
journalctl() {
  case "$*" in
    *short-unix*) echo '1704067200.000000 first' ;;
    *'@1704067200 --until @1704070799.999999') echo '{"hour":0}' ;;
    *'@1704070800 --until @1704074399.999999') echo '{"hour":1}'; return "${FAIL:-0}" ;;
    *'@1704074400 --until @1704077999.999999') echo '{"hour":2}' ;;
    *) return 9 ;;
  esac
}
export -f timedatectl df date journalctl
cutoff=$((1704078000 - 185 * 86400))
old=2023/07/01
day=2024/01/01
touch -d "@$cutoff" "$old/02.jsonl.zst" "$old/keep"
touch -d "@$((cutoff + 3600))" "$old/03.jsonl.zst"
touch "$old/01.jsonl.zst.partial"
SYNC=no bash "$script"
[[ -e $old/02.jsonl.zst ]]
if SPACE=1 bash "$script"; then exit 1; fi
[[ ! -e $old/02.jsonl.zst && -e $old/03.jsonl.zst && -e $old/keep ]]
[[ ! -e $old/01.jsonl.zst.partial && ! -e $day/02.jsonl.zst ]]
if FAIL=1 bash "$script"; then exit 1; fi
[[ -f $day/02.jsonl.zst && -f $day/00.jsonl.zst ]]
[[ ! -e $day/01.jsonl.zst && ! -e $day/01.jsonl.zst.partial ]]
bash "$script"
FAIL=1 bash "$script"
[[ ! -e $day/03.jsonl.zst ]]
for i in 0 1 2; do
  file="$day/0$i.jsonl.zst"
  [[ $(zstd -dc "$file") == "{\"hour\":$i}" ]]
  [[ $(stat -c %a "$file") == 600 ]]
done
echo "archive regression passed"
