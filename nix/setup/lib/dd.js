import { diskProbeScript } from '../../lib/disk/probe.js'
import { bootGuard } from './bootId.js'
import { scpPut, sshBash } from '../../lib/ssh.js'

export const FLASH_SH = `#!/dev/shm/busybox sh
BB=/dev/shm/busybox
umask 077

fail() {
  echo "nix-flash failed: $*" >&2
  exit 1
}

# Test the uploaded applets before detaching or remounting anything.
(set -o pipefail; ! false | true) || fail "shell lacks pipefail"
set -o pipefail
if [ "$#" -eq 0 ]; then
  probe=/run/nix-flash-probe-$$
  trap '$BB rm -f "$probe"' EXIT
  printf x | $BB dd of="$probe" bs=4M conv=fsync || fail "dd fsync probe"
  [ -s "$probe" ] || fail "empty dd probe"
  exit 0
fi

swaps_empty() {
  read -r first rest && [ "$first" = Filename ] || return 1
  if read -r first rest; then return 1; fi
  return 0
}

mounts_readonly() {
  root_seen=0
  while read -r source point type opts rest; do
    case "$point" in
      /|/boot|/boot/efi)
        case ",$opts," in *,ro,*) ;; *) return 1 ;; esac
        if [ "$point" = / ]; then root_seen=1; fi ;;
    esac
  done
  [ "$root_seen" = 1 ]
}

DISK="$1"
$BB sleep 1 || fail "initial wait"
$BB swapoff -a || fail "swapoff"
swaps_empty < /proc/swaps || fail "swap still active"
$BB sync || fail "pre-write sync"
echo u > /proc/sysrq-trigger || fail "read-only remount request"
# SysRq queues the remount. Do not write until every relevant mount is read-only.
tries=30
until mounts_readonly < /proc/mounts; do
  [ "$tries" -gt 0 ] || fail "read-only remount timeout"
  tries=$((tries - 1))
  $BB sleep 1 || fail "remount wait"
done
( /dev/shm/zstd -dc /dev/shm/nix.raw.zst || fail "decompression" ) |
  ( $BB dd of="/dev/$DISK" bs=4M conv=fsync || fail "disk write or fsync" ) ||
  fail "image pipeline"
$BB sync || fail "post-write sync"
echo b > /proc/sysrq-trigger || $BB reboot -f || fail "reboot"
`

export const diskCheck = (bytes) => {
  if (!Number.isSafeInteger(bytes) || bytes <= 0) {
    throw new Error('Invalid exact disk capacity')
  }
  return `set -euo pipefail
src=$(findmnt -nro SOURCE -M / --nofsroot)
[[ $(findmnt -nro FSTYPE -M /) == ext4 ]] || exit 1
src=$(readlink -e "$src")
[[ $(lsblk -dnro TYPE "$src") == part ]] || exit 1
disk=$(lsblk -dnro PKNAME "$src")
[[ "$disk" =~ ^[a-zA-Z0-9_-]+$ ]] || exit 1
dev=/dev/$disk
[[ $(lsblk -dnro TYPE "$dev") == disk ]] || exit 1
[[ $(blockdev --getss "$dev") == 512 ]] || exit 1
[[ $(blockdev --getsize64 "$dev") -eq ${bytes} ]] || exit 1
mounts=$(lsblk -nr -o MOUNTPOINTS "$dev")
while IFS= read -r point; do
  case "$point" in
    ''|/|/boot|/boot/efi) ;;
    *) echo "Unexpected mount on root disk" >&2; exit 1 ;;
  esac
done <<< "$mounts"
printf '%s\\n' "$disk"`
}

export const flashGuard = (name, ip, port, disk, bytes, min_disk, boot_id) => {
    if (
      typeof disk !== 'string' ||
      !/^[a-zA-Z0-9_-]+$/.test(disk) ||
      !Number.isSafeInteger(bytes) ||
      bytes % 512 ||
      !Number.isSafeInteger(min_disk) ||
      min_disk <= 0 ||
      bytes < min_disk
    )
      throw new Error('Invalid target disk')
    return [
      'set -euo pipefail',
      bootGuard(boot_id),
      'probe_disk() {\n' + diskProbeScript(name, ip, port) + '\n}',
      'geometry=$(probe_disk)',
      '[[ "$geometry" == "' + disk + ' ' + bytes / 512 + ' 512" ]] || exit 1',
      'check_disk() {\n' + diskCheck(bytes) + '\n}',
      'target=$(check_disk)',
      '[[ "$target" == "' + disk + '" ]] || exit 1'
    ].join('\n')
  },
  ddFlash = async (
    name,
    target_ip,
    disk,
    bytes,
    zst_path,
    sha256,
    static_zstd,
    static_busybox,
    min_disk,
    boot_id,
    port = 22,
    jump = ''
  ) => {
    const guard = flashGuard(
      name,
      target_ip,
      port,
      disk,
      bytes,
      min_disk,
      boot_id
    )
    await sshBash(target_ip, guard, port, false, jump)

    console.log(
      '==> Uploading static tools & raw image to ' + target_ip + ':/dev/shm/'
    )
    await scpPut(static_zstd, target_ip, '/dev/shm/zstd', port, jump)
    await scpPut(static_busybox, target_ip, '/dev/shm/busybox', port, jump)
    await scpPut(zst_path, target_ip, '/dev/shm/nix.raw.zst', port, jump)

    const check_script = [
      'set -euo pipefail',
      guard,
      'chmod +x /dev/shm/zstd /dev/shm/busybox',
      "got=$(/dev/shm/busybox sha256sum /dev/shm/nix.raw.zst | awk '{print $1}')",
      'if [ "$got" != "' + sha256 + '" ]; then',
      '  echo "SHA256 mismatch: $got != ' + sha256 + '" >&2',
      '  exit 1',
      'fi',
      '/dev/shm/zstd -t /dev/shm/nix.raw.zst',
      guard
    ].join('\n')
    await sshBash(target_ip, check_script, port, false, jump)

    console.log(
      '==> SHA256 verified! Flashing /dev/' +
        disk +
        ' on ' +
        target_ip +
        ' from RAM...'
    )

    const launch_script = [
      'set -eu',
      guard,
      'umask 077',
      "cat > /dev/shm/flash.sh <<'EOF'",
      FLASH_SH.trimEnd(),
      'EOF',
      'chmod +x /dev/shm/flash.sh',
      '/dev/shm/busybox sh /dev/shm/flash.sh',
      guard,
      'if command -v systemd-run >/dev/null 2>&1; then',
      '  systemd-run --unit=nix-flash --service-type=simple /dev/shm/busybox sh /dev/shm/flash.sh ' +
        disk,
      'else',
      '  setsid /dev/shm/busybox sh /dev/shm/flash.sh ' +
        disk +
        ' </dev/null >/run/nix-flash.log 2>&1 &',
      'fi',
      'echo launched'
    ].join('\n')

    await sshBash(target_ip, launch_script, port, false, jump)
    console.log(
      'Flash started. If reboot stalls, check journalctl -u nix-flash or /run/nix-flash.log on the console.'
    )
    return disk
  }
