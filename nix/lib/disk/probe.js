import { isIP } from 'node:net'
import { sshBash } from '../ssh.js'

export const DISK_NAME = 0,
  DISK_BYTES = 1,
  SECTOR_BYTES = 2,
  diskProbeScript = (name, ip, port) => {
    if (
      typeof name !== 'string' ||
      !/^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(name) ||
      !isIP(ip) ||
      !/^[0-9a-fA-F:.]+$/.test(ip) ||
      !Number.isInteger(port) ||
      port < 1 ||
      port > 65535
    ) {
      throw new Error('Invalid disk probe target')
    }
    return `set -euo pipefail
export LC_ALL=C
shopt -s nullglob
fail() { echo "Disk probe failed: $*" >&2; exit 1; }

[[ $(hostname) == '${name}' ]] || fail "hostname mismatch"
read -r client client_port server server_port extra <<< "\${SSH_CONNECTION:-}"
[[ "$server" == '${ip}' && "$server_port" == '${port}' && -z "$extra" ]] ||
  fail "SSH endpoint mismatch"

mount=$(findmnt -nro FSTYPE,SOURCE -M / --nofsroot)
[[ "$mount" != *$'\\n'* ]] || fail "ambiguous mount"
read -r fs src extra <<< "$mount"
[[ "$src" == /dev/* && -z "$extra" ]] || fail "non-local root"
root=$(readlink -e "$src")
[[ "$root" =~ ^/dev/[a-zA-Z0-9_-]+$ ]] || fail "invalid root"
node=/sys/class/block/\${root##*/}
case "$fs" in
  ext4|xfs) ;;
  btrfs)
    # A Btrfs mount source alone does not identify all its backing devices.
    match=(/sys/fs/btrfs/*/devices/"\${root##*/}")
    (( \${#match[@]} == 1 )) || fail "unknown Btrfs root"
    [[ "\${match[0]}" -ef "$node" ]] || fail "Btrfs device mismatch"
    tree=\${match[0]%/devices/*}
    active=("$tree"/devices/*)
    known=("$tree"/devinfo/*)
    (( \${#active[@]} == 1 && \${#known[@]} == 1 )) || fail "multiple Btrfs devices"
    ;;
  *) fail "unknown filesystem" ;;
esac

part=$node
if [[ -d $node/dm ]]; then
  read -r uuid < "$node/dm/uuid"
  [[ "$uuid" =~ ^LVM-[a-zA-Z0-9]{64}$ ]] || fail "unknown device mapper root"
  slave=("$node"/slaves/*)
  (( \${#slave[@]} == 1 )) || fail "ambiguous LVM backing"
  part=/sys/class/block/\${slave[0]##*/}
  [[ "\${slave[0]}" -ef "$part" ]] || fail "LVM partition mismatch"
fi
[[ -f "$part/partition" ]] || fail "root backing is not a partition"
if [[ "$part" != "$node" ]]; then
  # A single LV may use only one PV of a multi-PV group. Limit discovery to
  # that partition and check the group metadata, never sibling raw volumes.
  vg=$(vgs --readonly --nohints --devices "/dev/\${part##*/}" --noheadings -o vg_uuid,pv_count)
  [[ "$vg" != *$'\\n'* ]] || fail "ambiguous volume group"
  read -r id count extra <<< "$vg"
  [[ "\${id//-/}" == "\${uuid:4:32}" && "$count" == 1 && -z "$extra" ]] ||
    fail "unexpected volume group or PV count"
fi

path=$(readlink -e "$part")
parent=\${path%/*}
disk=\${parent##*/}
[[ "$disk" =~ ^[a-zA-Z0-9_-]+$ && "$parent" -ef "/sys/class/block/$disk" &&
   -d "$parent/device" && $(lsblk -dnro TYPE "/dev/$disk") == disk ]] ||
  fail "unknown parent disk"
backing=("$parent"/slaves/*)
(( \${#backing[@]} == 0 )) || fail "stacked parent disk"
for other in /sys/class/block/*/device; do
  [[ "\${other%/device}" -ef "$parent" ]] && continue
  if [[ -r "$other/type" ]] && [[ $(<"$other/type") == 5 ]]; then continue; fi
  fail "multiple disks"
done
read -r sectors < "$parent/size"
read -r logical < "$parent/queue/logical_block_size"
printf '%s %s %s\\n' "$disk" "$sectors" "$logical"`
  },
  diskProbeResult = (stdout) => {
    const match = /^([a-zA-Z0-9_-]+) ([1-9]\d*) ([1-9]\d*)\n?$/.exec(stdout)
    if (!match) throw new Error('Invalid disk probe output')
    const [, name, count, logical] = match,
      bytes = Number(count) * 512,
      sector = Number(logical)
    if (
      !Number.isSafeInteger(bytes) ||
      !Number.isSafeInteger(sector) ||
      sector < 512 ||
      !Number.isInteger(Math.log2(sector)) ||
      bytes % sector
    ) {
      throw new Error('Invalid disk geometry')
    }
    return [name, bytes, sector]
  },
  diskProbe = async (name, ip, port, jump = '') => {
    const script = diskProbeScript(name, ip, port),
      { stdout } = await sshBash(ip, script, port, false, jump)
    return diskProbeResult(stdout)
  }
