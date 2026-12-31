# Invoked by anydbOps.js through a single remote bash session.
set -euo pipefail
old=$stage/old
new=$stage/new
prev=$bin.prev
changed=0
committed=0
installed=0
active=0
# Shared retry budget for activation and the health probe, in whole seconds.
budget=0
probe_gap=0.25

unit_matches() {
  local pid target=${1:-$bin}
  systemctl is-active --quiet "$unit" &&
    pid=$(systemctl show -p MainPID --value "$unit") &&
    [[ $pid =~ ^[1-9][0-9]*$ && /proc/$pid/exe -ef "$target" ]]
}

check_health() {
  local target=${1:-$bin} code
  # Activation and the HTTP probe share one 30s budget.
  (( budget )) || budget=$((SECONDS + 30))
  while :; do
    # A crashed or replaced process never becomes healthy, so stop waiting.
    unit_matches "$target" || exit 1
    if [[ -z $health ]]; then return 0; fi
    code=$(curl -fsS --max-time 3 -o /dev/null -w '%{http_code}' -- "$health") ||
      code=000
    [[ $code == 2[0-9][0-9] ]] && return 0
    (( SECONDS < budget )) || exit 1
    # A fresh execve can still be binding its port, so retry before rollback.
    sleep "$probe_gap"
  done
}

unit_wait() {
  local target=${1:-$bin}
  budget=$((SECONDS + 30))
  while :; do
    if unit_matches "$target"; then return 0; fi
    (( SECONDS < budget )) || {
      echo "Service $unit did not activate the expected executable" >&2
      return 1
    }
    sleep 1
  done
}

restore() {
  if (( installed )); then
    mv -f -- "$old" "$bin" || return 1
  else
    rm -f -- "$bin" || return 1
  fi
  if (( !activate )); then return 0; fi
  if (( active )); then
    systemctl restart "$unit" && unit_wait
  else
    systemctl stop "$unit" &&
      case $(systemctl show -p ActiveState --value "$unit") in
        inactive|failed) ;;
        *) return 1 ;;
      esac
  fi
}

finish() {
  local status=$?
  trap - EXIT HUP INT TERM
  # A truncated SSH input can end with status zero before the commit marker.
  if (( changed )); then
    status=1
    if [[ ! -e $new ]] && ! restore; then
      echo "Restoring $unit failed. Retaining $stage for recovery." >&2
      exit 1
    fi
  fi
  rm -f -- "$new" "$old"
  rmdir -- "$stage"
  if (( !committed )); then exit 1; fi
  printf 'anydb-swap-ok %s\n' "${stage##*.}"
  exit "$status"
}

trap finish EXIT
trap 'exit 1' HUP INT TERM
exec 9>>"$bin.lock"
flock -n 9
[[ ! -L $bin && ! -L $prev ]] || exit 1
[[ ! -e $bin || -f $bin ]] || exit 1
[[ ! -e $prev || -f $prev ]] || exit 1
if [[ -n $expected ]]; then
  [[ -f $new && ! -L $new ]] || exit 1
  printf '%s  %s\n' "$expected" "$new" | sha256sum -c -
else
  # Rollback uses a private copy. A failed attempt leaves the previous version intact.
  [[ -f $prev ]] || exit 1
  cp -p -- "$prev" "$new"
fi
chmod 0755 "$new"

state=$(systemctl show -p ActiveState --value "$unit")
case $state in
  active)
    active=1
    [[ -f $bin ]] || exit 1
    if ! unit_matches; then
      # A disk-only update can leave the live executable at the rollback path.
      if [[ -n $expected ]] || ! unit_matches "$prev"; then
        echo "Running $unit differs from disk. Verify the live version before rollback." >&2
        exit 1
      fi
      check_health "$prev"
      # Cancel the staged update without restarting or publishing it as a backup.
      trap '' HUP INT TERM
      mv -f -- "$prev" "$bin"
      committed=1
      exit 0
    fi
    ;;
  inactive|failed) ;;
  *) echo "Cannot replace $unit during state $state" >&2; exit 1 ;;
esac
# Keep the original inode, including when it is still being executed.
if [[ -f $bin ]]; then
  ln -- "$bin" "$old"
  installed=1
fi
changed=1
mv -f -- "$new" "$bin"
if (( activate )); then
  # ExecReload can signal the old process without loading the replacement.
  if (( active )); then systemctl restart "$unit"; else systemctl start "$unit"; fi
  unit_wait
  if [[ -n $health ]]; then check_health "$bin"; fi
fi
# Parse publication and both state changes together before moving the rollback file.
{
  trap '' HUP INT TERM
  if (( installed )); then mv -f -- "$old" "$prev"; fi
  changed=0
  committed=1
}
