# Executed by disk-compact.service (post-install and weekly maintenance).
set -euo pipefail
export LC_ALL=C

[[ ${INVOCATION_ID:-} =~ ^[0-9a-f]{32}$ ]] || {
  echo "Missing systemd invocation ID" >&2
  exit 1
}
marker=/var/lib/disk-compact.done
pending=
nix_dev=
nix_mnt=/run/disk-compact/$INVOCATION_ID
hashfile=/var/cache/duperemove.$INVOCATION_ID.hash
store=$nix_mnt/store
created=0
mounted=0
hash_started=0

cleanup() {
  if [[ -n "$pending" ]]; then rm -f "$pending" || true; fi
  if (( hash_started )); then rm -f "$hashfile" || true; fi
  if (( mounted )); then umount "$nix_mnt" || true; fi
  if (( created )); then rmdir "$nix_mnt" || true; fi
}
trap cleanup EXIT

optional() {
  "$@" || echo "disk-compact warning: $* failed" >&2
}

# Use the live Btrfs mounts, never a label that may also name a second volume.
active_device() {
  local record src dev
  record=$(findmnt -nro SOURCE,FSROOT -t btrfs -M "$1" --nofsroot) || return 1
  src=${record%% *}
  [[ $record == "$src $2" && $src == /dev/* && $src != /dev/disk/by-label/* ]] || return 1
  dev=$(readlink -e "$src") || return 1
  [[ $dev == /dev/* ]] || return 1
  test -b "$dev" || return 1
  printf '%s\n' "$dev"
}

check_device() {
  local root nix
  root=$(active_device / /@root) && nix=$(active_device /nix /@nix) &&
    [[ $root == "$nix" && ( -z $nix_dev || $nix == "$nix_dev" ) ]] || {
      echo "Cannot verify the active root and Nix store device" >&2
      exit 1
    }
  nix_dev=$nix
}

# Verify the private subvolume and reject nested mounts, even same-device binds.
store_ready() {
  local tree attr
  tree=$(findmnt -nrR -M "$nix_mnt" -o FSTYPE,FSROOT) || return 1
  [[ $tree == "btrfs /@nix" && -d $store && ! -L $store &&
     ! -L /nix/store && "$store" -ef /nix/store ]] || return 1
  attr=$(lsattr -d "$store") || return 1
  [[ -n ${attr%% *} && ${attr%% *} != *C* ]]
}

# Some ioctl failures are printed even when duperemove exits successfully.
dedup_report() {
  local line einval_cnt=0 other_err_cnt=0
  while IFS= read -r line || [[ -n $line ]]; do
    printf '%s\n' "$line"
    if [[ $line == *"Invalid argument"* || $line == *EINVAL* ]]; then
      einval_cnt=$((einval_cnt + 1))
    elif [[ $line == *FAILURE* || $line == *error* ]]; then
      other_err_cnt=$((other_err_cnt + 1))
    fi
  done
  if (( einval_cnt > 0 || other_err_cnt > 0 )); then
    echo "disk-compact warning: duperemove summary einval=$einval_cnt other_error=$other_err_cnt" >&2
    return 1
  fi
  return 0
}

# Upgrade live mount compression ratio when switching from an older generation.
check_device
optional mount -o remount,compress=zstd:6 /

echo "=== disk-compact: BEFORE ==="
df -h / /boot

# Require a usable boot configuration before collecting old store paths.
guard_generations --delete-generations +2
nix-collect-garbage
optional systemd-tmpfiles --clean

# Native hardlink deduplication inside /nix/store survives Btrfs defragment intact.
nix-store --optimise

# Mount @nix read-write because /nix/store is normally a read-only bind mount.
check_device
mkdir -m 0700 "$nix_mnt"
created=1
mount -o subvol=/@nix,noatime,ssd,compress=zstd:6 "$nix_dev" "$nix_mnt"
mounted=1

# Avoid live application data, legacy NoCOW trees and the hash database itself.
if store_ready; then
  optional compsize -x "$store"
  # Recompress before deduplication so defragmentation does not unshare reflinks.
  optional btrfs filesystem defragment -r -czstd "$store"
  rm -f "$hashfile"
  hash_started=1
  if ! duperemove -rdh --io-threads=2 --cpu-threads=2 --hashfile="$hashfile" "$store" 2>&1 | dedup_report; then
    echo "disk-compact warning: duperemove failed" >&2
  fi
  rm -f "$hashfile"
  hash_started=0
  optional compsize -x "$store"
else
  echo "disk-compact warning: skipping recursive maintenance on an unverified Nix store" >&2
fi
umount "$nix_mnt"
mounted=0
rmdir "$nix_mnt"
created=0

# Reclaim empty and sparse Btrfs block groups and trim free blocks.
optional btrfs balance start -dusage=0,limit=20 -musage=0,limit=20 /
optional btrfs balance start -dusage=20,limit=10 /
for mp in / /boot; do
  optional fstrim -v "$mp"
done

echo "=== disk-compact: AFTER ==="
df -h / /boot
optional ls -lh /boot/kernels/

# The first-boot timer checks existence. A caller awaiting a particular run
# must also observe a fresh ID. Preserve the last successful ID on failure.
pending=$(mktemp "$marker.XXXXXXXX")
printf '%s\n' "$INVOCATION_ID" > "$pending"
mv -fT "$pending" "$marker"
trap - EXIT
