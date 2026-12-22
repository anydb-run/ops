set -euo pipefail
umask 077
export TZ=UTC LC_ALL=C
cd "${LOGS_DIRECTORY:?}"

# Never age out archives using an unverified RTC.
if [[ $(timedatectl show -p NTPSynchronized --value) != yes ]]; then
  echo "Clock not synchronized, deferring journal archival" >&2
  exit 0
fi
now=$(date +%s)
end=$((now / 3600 * 3600))
cutoff=$((end - RETENTION_DAYS * 86400))
find . -regextype posix-extended -type f \
  -regex './[0-9]{4}/[0-9]{2}/[0-9]{2}/[0-9]{2}\.jsonl\.zst' \
  ! -newermt "@$cutoff" -delete
find . -regextype posix-extended -type f \
  -regex './[0-9]{4}/[0-9]{2}/[0-9]{2}/[0-9]{2}\.jsonl\.zst\.partial' -delete
find . -regextype posix-extended -depth -type d \
  -regex './[0-9]{4}(/[0-9]{2}){0,2}' -empty -delete

# Catch up after downtime. Closed hours end one microsecond before the next.
first=$(journalctl -q --no-pager -o short-unix -n +1)
[[ -n $first ]] || exit 0
start=$((${first%%.*} / 3600 * 3600))
if ((start < cutoff)); then start=$cutoff; fi
tmp=
trap 'if [[ -n $tmp ]]; then rm -f -- "$tmp"; fi' EXIT
failed=0
for ((t = end - 3600; t >= start; t -= 3600)); do
  printf -v file '%(%Y/%m/%d/%H)T.jsonl.zst' "$t"
  [[ ! -e $file ]] || continue
  free=$(df -B1 --output=avail . | tail -1)
  if ((free < 13 * 1024 * 1024 * 1024)); then
    echo "Insufficient space for journal archive, preserving 12 GiB" >&2
    exit 1
  fi
  mkdir -p "${file%/*}"
  tmp="$file.partial"
  if journalctl -q --no-pager -o json --all --since "@$t" --until "@$((t + 3599)).999999" |
    zstd -q -T1 -3 > "$tmp" && zstd -qt "$tmp"; then
    touch -d "@$((t + 3600))" "$tmp"
    mv -T "$tmp" "$file"
  else
    echo "Failed to archive $file, will retry" >&2
    rm -f -- "$tmp"
    failed=1
  fi
  tmp=
done
exit "$failed"
