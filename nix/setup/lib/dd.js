import { scpPut, sshBash } from '../../lib/ssh.js'

const FLASH_SH = `#!/dev/shm/busybox sh
BB=/dev/shm/busybox
DISK="$1"
$BB sleep 1
$BB swapoff -a 2>/dev/null || true
echo 1 > /proc/sys/kernel/sysrq 2>/dev/null || true
echo s > /proc/sysrq-trigger 2>/dev/null || true
$BB sleep 1
echo u > /proc/sysrq-trigger 2>/dev/null || true
$BB sleep 1
/dev/shm/zstd -dc /dev/shm/nix.raw.zst | $BB dd of="/dev/$DISK" bs=4M conv=fsync
$BB sync 2>/dev/null || true
echo s > /proc/sysrq-trigger 2>/dev/null || true
$BB sleep 2
echo b > /proc/sysrq-trigger 2>/dev/null || true
$BB reboot -f
`

export const ddFlash = async (
  target_ip,
  zst_path,
  sha256,
  static_zstd,
  static_busybox,
  port = 22,
  jump = ''
) => {
  const fs_type = (
    await sshBash(target_ip, 'findmnt -n -o FSTYPE /', port, false, jump)
  ).stdout.trim()
  if (fs_type === 'btrfs') {
    throw new Error(
      'Refusing live dd over mounted Btrfs root on ' +
        target_ip +
        '; pass --reset or run ./nix/setup/reset.js <host> --yes first'
    )
  }

  console.log(
    '==> Uploading static tools & raw image to ' + target_ip + ':/dev/shm/'
  )
  await scpPut(static_zstd, target_ip, '/dev/shm/zstd', port, jump)
  await scpPut(static_busybox, target_ip, '/dev/shm/busybox', port, jump)
  await scpPut(zst_path, target_ip, '/dev/shm/nix.raw.zst', port, jump)

  const check_script = [
      'set -euo pipefail',
      'chmod +x /dev/shm/zstd /dev/shm/busybox',
      "got=$(/dev/shm/busybox sha256sum /dev/shm/nix.raw.zst | awk '{print $1}')",
      'if [ "$got" != "' + sha256 + '" ]; then',
      '  echo "SHA256 mismatch: $got != ' + sha256 + '" >&2',
      '  exit 1',
      'fi',
      "src=$(findmnt -n -o SOURCE / | sed 's/\\[.*\\]//')",
      'disk=$(lsblk -no PKNAME "$(readlink -f "$src")")',
      'if [ -z "$disk" ]; then',
      '  echo "Cannot detect root disk for $src" >&2',
      '  exit 1',
      'fi',
      'echo "$disk"'
    ].join('\n'),
    disk = (await sshBash(target_ip, check_script, port, false, jump)).stdout
      .trim()
      .split('\n')
      .pop()

  console.log(
    '==> SHA256 verified! Flashing /dev/' +
      disk +
      ' on ' +
      target_ip +
      ' from RAM...'
  )

  const launch_script = [
    "cat > /dev/shm/flash.sh <<'EOF'",
    FLASH_SH.trimEnd(),
    'EOF',
    'chmod +x /dev/shm/flash.sh',
    'if command -v systemd-run >/dev/null 2>&1; then',
    '  systemd-run --unit=nix-flash --service-type=simple /dev/shm/busybox sh /dev/shm/flash.sh ' +
      disk,
    'else',
    '  setsid /dev/shm/busybox sh /dev/shm/flash.sh ' +
      disk +
      ' </dev/null >/dev/null 2>&1 &',
    'fi',
    'echo launched'
  ].join('\n')

  await sshBash(target_ip, launch_script, port, true, jump)
  return disk
}
