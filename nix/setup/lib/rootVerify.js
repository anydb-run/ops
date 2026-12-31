import { diskSizeBytes, LAYOUT_MIN_ROOT } from '../../lib/disk/plan.js'
// Inspect only the mounted root, its partition and its LVM metadata.
// Restrict LVM discovery to that partition, including on hosts with raw LVs.
export const ROOT_SAMPLE_SH = `set -euo pipefail
export LC_ALL=C
sample() {
  local key=$1 value
  shift
  value=$("$@")
  [[ -n "$value" && "$value" != *$'\\n'* ]] || return 1
  printf '%s=%s\\n' "$key" "$value"
}
lvm_value() {
  "$@" | tr -d ' '
}
available() {
  df -B1 --output=avail "$1" | awk 'NR==2 {print $1}'
}
btrfs_size() {
  btrfs filesystem usage -b / | awk '$1=="Device" && $2=="size:" {print $3}'
}
raw_aliases() {
  local link raw lv dm dm_name
  for link in /dev/anydb/raw*; do
    [[ -e "$link" || -L "$link" ]] || continue
    raw=\${link##*/}
    [[ "$raw" =~ ^raw[0-9]*$ ]] || continue
    lv=/dev/vg0/anydb_$raw
    [[ "$link" -ef "$lv" ]] || { echo "Wrong raw alias $link" >&2; return 1; }
    dm=$(readlink -e "$lv")
    read -r dm_name < "/sys/class/block/\${dm##*/}/dm/name"
    [[ "$dm_name" == "vg0-anydb_$raw" ]] || { echo "Wrong LV for $link" >&2; return 1; }
    sample "\${raw}_dev" stat -L -c '%U:%G:%a' "$link"
    echo "\${raw}_alias=$lv"
  done
}
timeout 90 bash -ec '
  while true; do
    state=$(systemctl show -p ActiveState --value auto-grow-root.service)
    case "$state" in
      active) break ;;
      activating|inactive) sleep 1 ;;
      *) echo "auto-grow-root state=$state" >&2; exit 1 ;;
    esac
  done
'
sample grow systemctl is-active auto-grow-root.service
sample grow_result systemctl show -p Result --value auto-grow-root.service
src=$(findmnt -nro SOURCE -t btrfs -M / --nofsroot)
root=$(readlink -e "$src")
echo "root_source=$root"
sample root_device_bytes blockdev --getsize64 "$root"
sample btrfs_bytes btrfs_size
sample fs_block_bytes stat -f -c %S /
if [[ "$root" -ef /dev/vg0/root ]]; then
  slave=(/sys/class/block/"\${root##*/}"/slaves/*)
  [[ \${#slave[@]} == 1 && -e "\${slave[0]}" ]] || exit 1
  part=/dev/\${slave[0]##*/}
  opt=(--readonly --nohints --devices "$part" --noheadings --units b --nosuffix)
  sample pv_bytes lvm_value pvs "\${opt[@]}" -o pv_size "$part"
  sample pe_start lvm_value pvs "\${opt[@]}" -o pe_start "$part"
  sample pe_bytes lvm_value vgs "\${opt[@]}" -o vg_extent_size vg0
  sample pe_count lvm_value vgs "\${opt[@]}" -o vg_extent_count vg0
  sample vg_free_count lvm_value vgs "\${opt[@]}" -o vg_free_count vg0
  sample pv_count lvm_value vgs "\${opt[@]}" -o pv_count vg0
  lvs "\${opt[@]}" -o lv_name,lv_size vg0 | awk '{print "lv_"$1"="$2}'
  for lv in /dev/vg0/anydb_raw*; do
    [[ -b "$lv" ]] || exit 1
    raw=\${lv##*/anydb_}
    dm=$(readlink -e "$lv")
    read -r sectors < "/sys/class/block/\${dm##*/}/size"
    echo "\${raw}_bytes=$(( sectors * 512 ))"
    echo "\${raw}_ra=$(cat "/sys/class/block/\${dm##*/}/queue/read_ahead_kb" 2>/dev/null || true)"
    echo "\${raw}_ar=$(cat "/sys/class/block/\${dm##*/}/queue/add_random" 2>/dev/null || true)"
  done
  raw_aliases
else
  part=$root
  sample db_src findmnt -nr -o SOURCE -M /mnt/db -t btrfs
  echo "db_attr=$(lsattr -d /mnt/db | awk '{print $1}')"
fi
sys=$(readlink -e "/sys/class/block/\${part##*/}")
disk=$(dirname "$sys")
sample sector_bytes cat "$disk/queue/logical_block_size"
for meta in "$disk"/*/partition; do
  index=$(cat "$meta")
  [[ "$index" == [123] ]] || continue
  node=\${meta%/partition}
  read -r sectors < "$node/size"
  echo "p\${index}_bytes=$(( sectors * 512 ))"
  case "$index" in
    2) esp=/dev/\${node##*/} ;;
    3) boot=/dev/\${node##*/} ;;
  esac
done
boot_src=$(findmnt -nr -o SOURCE -M /boot -t ext4)
esp_src=$(findmnt -nr -o SOURCE -M /boot/efi -t vfat)
[[ "$boot" -ef "$boot_src" && "$esp" -ef "$esp_src" ]] || exit 1
sample esp_version blkid -p -s VERSION -o value "$esp"
arch=$(uname -m)
echo "arch=$arch"
case "$arch" in
  x86_64) fallback=BOOTX64.EFI ;;
  aarch64) fallback=BOOTAA64.EFI ;;
  *) exit 1 ;;
esac
efi="/boot/efi/EFI/BOOT/$fallback"
cfg=/boot/grub/grub.cfg
[[ -f "$efi" && -s "$efi" && -f "$cfg" && -s "$cfg" ]] || exit 1
grep -Fq 'menuentry ' "$cfg"
grep -Fq 'linux ' "$cfg"
echo "efi_fallback=$fallback"
sample efi_bytes stat -Lc %s "$efi"
sample boot_free available /boot
sample efi_free available /boot/efi
generation=$(stat -Lc %s /run/current-system/kernel /run/current-system/initrd "$cfg" |
  awk '{n+=$1} END {printf "%.0f", n}')
echo "generation_bytes=$generation"
sample partition cat "$sys/partition"
read -r total < "$disk/size"
read -r start < "$sys/start"
read -r sectors < "$sys/size"
echo "part_bytes=$(( sectors * 512 ))"
echo "tail_sectors=$(( total - start - sectors ))"
`

export const rootReport = (report) => {
  const map = new Map()
  for (const line of report.split('\n')) {
    const pos = line.indexOf('=')
    if (pos < 1) continue
    const key = line.slice(0, pos)
    if (map.has(key)) throw new Error('Duplicate field ' + key)
    map.set(key, line.slice(pos + 1))
  }
  return map
}

export const rootVerify = (report, name, layout) => {
  const [raw_size, raw_cnt, root_size, bios, esp, boot] = layout,
    map = rootReport(report),
    expect = (key, expected) => {
      const actual = map.get(key)
      if (actual !== String(expected)) {
        throw new Error(
          name + ' ' + key + '=' + actual + ', expected ' + expected
        )
      }
    },
    num = (key, min = 1) => {
      const val = map.get(key),
        n = Number(val)
      if (!/^\d+$/.test(val) || !Number.isSafeInteger(n) || n < min) {
        throw new Error(name + ' invalid ' + key + '=' + val)
      }
      return n
    }
  expect('host', name)
  expect('grow', 'active')
  expect('grow_result', 'success')
  const arch = map.get('arch')
  if (arch !== 'aarch64' && arch !== 'x86_64') {
    throw new Error(name + ' unknown architecture ' + arch)
  }
  expect('efi_fallback', arch === 'aarch64' ? 'BOOTAA64.EFI' : 'BOOTX64.EFI')
  if (diskSizeBytes(esp) < 256 * 2 ** 20) expect('sector_bytes', 512)
  expect('p1_bytes', diskSizeBytes(bios))
  expect('p2_bytes', diskSizeBytes(esp))
  expect('p3_bytes', diskSizeBytes(boot))
  if (num('root_device_bytes') < diskSizeBytes(layout[LAYOUT_MIN_ROOT]))
    throw new Error(name + ' insufficient root capacity')
  expect('esp_version', 'FAT32')
  if (num('boot_free') < num('generation_bytes')) {
    throw new Error(name + ' insufficient /boot free space')
  }
  if (num('efi_free') < num('efi_bytes')) {
    throw new Error(name + ' insufficient EFI free space')
  }
  expect('partition', 4)
  // Match grow_gpt_part in boot/grow.sh. Sysfs reports 512-byte units on 4Kn too.
  if (num('tail_sectors', 0) > 2081) {
    throw new Error(name + ' unexpanded partition')
  }
  const part = num('part_bytes'),
    root = num('root_device_bytes'),
    btrfs = num('btrfs_bytes')
  // A plain GPT partition may end in a partial block. LVM roots are aligned.
  if (
    btrfs !== root &&
    (raw_size || btrfs > root || root - btrfs >= num('fs_block_bytes'))
  ) {
    throw new Error(name + ' Btrfs size ' + btrfs + ' mismatches root ' + root)
  }
  if (!raw_size) {
    if (map.has('pv_bytes') || root_size || raw_cnt) {
      throw new Error(name + ' unexpected LVM layout')
    }
    expect('root_device_bytes', part)
    return
  }
  expect('pv_count', 1)
  const pe = num('pe_bytes'),
    pv = num('pv_bytes'),
    gap = part - num('pe_start', 0) - pv,
    rounded = (size) => Math.ceil(diskSizeBytes(size) / pe) * pe,
    raw = rounded(raw_size)
  if (gap < 0 || gap >= pe)
    throw new Error(name + ' PV size mismatches partition')
  if (num('pe_count') * pe !== pv)
    throw new Error(name + ' invalid extent count')
  if (
    !Number.isInteger(raw_cnt) ||
    raw_cnt < 1 ||
    [...map.keys()].filter((key) => key.startsWith('lv_')).length !==
      raw_cnt + 1
  ) {
    throw new Error(name + ' unexpected LV count')
  }
  for (let idx = 0; idx < raw_cnt; ++idx) {
    const key = 'raw' + (raw_cnt === 1 ? '' : idx)
    expect('lv_anydb_' + key, raw)
    expect(key + '_bytes', raw)
  }
  const target = root_size ? rounded(root_size) : pv - raw_cnt * raw
  if (target + raw_cnt * raw > pv)
    throw new Error(name + ' insufficient PV size')
  expect('lv_root', target)
  expect('root_device_bytes', target)
  expect('vg_free_count', (pv - target - raw_cnt * raw) / pe)
}
