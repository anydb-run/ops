# Executed by disk-compact.service (post-install and weekly maintenance).
set -euo pipefail

nix_mnt=/run/disk-compact-nix
hashfile=/var/cache/duperemove.hash

cleanup() {
  rm -f "$hashfile"
  if mountpoint -q "$nix_mnt" 2>/dev/null; then
    umount "$nix_mnt" || true
  fi
  rmdir "$nix_mnt" 2>/dev/null || true
}
trap cleanup EXIT

# Upgrade live mount compression ratio when switching from an older generation.
mount -o remount,compress=zstd:6 / || true

echo "=== disk-compact: BEFORE ==="
df -h / /boot
compsize / 2>/dev/null || true

# Retain only current + 1 previous generation and prune stale kernels from /boot/kernels/.
nix-env --profile /nix/var/nix/profiles/system --delete-generations +2
nix-collect-garbage
/run/current-system/bin/switch-to-configuration boot || true
systemd-tmpfiles --clean || true

# Native hardlink deduplication inside /nix/store survives Btrfs defragment intact.
nix-store --optimise

# Mount @nix read-write privately because /nix/store is normally a read-only bind mount.
mkdir -m 0700 -p "$nix_mnt"
mount -o subvol=/@nix,noatime,ssd,compress=zstd:6 /dev/disk/by-label/NIXOS "$nix_mnt"

cow_dirs=()
for dir in "$nix_mnt/store" /opt /var/lib /var/cache /root /home /etc; do
  if [[ -d $dir ]]; then
    cow_dirs+=("$dir")
  fi
done

# Recompress writable CoW directories BEFORE extent dedup so reflinks are not unshared.
for dir in "${cow_dirs[@]}"; do
  btrfs filesystem defragment -r -czstd "$dir" || true
done

# Extent-level Btrfs deduplication (FIDEDUPERANGE). Never touch NoCOW paths.
dedup_dirs=()
for dir in "$nix_mnt/store" /opt /var/lib /var/cache /root /home; do
  if [[ -d $dir ]]; then
    dedup_dirs+=("$dir")
  fi
done
rm -f "$hashfile"
duperemove -rdh --io-threads=2 --cpu-threads=2 --hashfile="$hashfile" "${dedup_dirs[@]}" || true

umount "$nix_mnt"
rmdir "$nix_mnt"

# Reclaim empty and sparse Btrfs block groups and trim free blocks.
btrfs balance start -dusage=0,limit=20 -musage=0,limit=20 / || true
btrfs balance start -dusage=20,limit=10 / || true
for mp in / /boot; do
  fstrim -v "$mp" || true
done

touch /var/lib/disk-compact.done

echo "=== disk-compact: AFTER ==="
df -h / /boot
compsize / 2>/dev/null || true
ls -lh /boot/kernels/ || true
