# Executed by auto-grow-root.service.
set -euo pipefail

to_bytes() {
  local spec=$1 num unit
  if [[ $spec =~ ^([1-9][0-9]*)([GM])$ ]]; then
    num=${BASH_REMATCH[1]}
    unit=${BASH_REMATCH[2]}
    if [[ $unit == G ]]; then
      echo $(( num * 1073741824 ))
    else
      echo $(( num * 1048576 ))
    fi
    return 0
  fi
  return 1
}

grow_gpt_part() {
  local part_dev=$1 part_name part_num parent_name parent_dev start size total
  part_name=$(basename "$part_dev")
  [[ -r /sys/class/block/$part_name/partition ]] || return 1
  read -r part_num < "/sys/class/block/$part_name/partition" || return 1
  [[ $part_num == 4 ]] || return 1
  parent_name=$(lsblk -dnro PKNAME "$part_dev") || return 1
  [[ -n $parent_name ]] || return 1
  parent_dev="/dev/$parent_name"
  [[ $(lsblk -dnro TYPE,PTTYPE "$parent_dev") == "disk gpt" ]] || return 1
  # Sysfs sizes are in 512-byte sectors, including on 4Kn devices.
  read -r start < "/sys/class/block/$part_name/start" || return 1
  read -r size < "/sys/class/block/$part_name/size" || return 1
  read -r total < "/sys/class/block/$parent_name/size" || return 1
  (( total > start + size )) || return 1
  if (( total - start - size > 2081 )); then
    sgdisk -e "$parent_dev" || return 1
    growpart --fudge 0 "$parent_dev" "$part_num" || return 1
    read -r size < "/sys/class/block/$part_name/size" || return 1
    (( total > start + size && total - start - size <= 2081 )) || return 1
    return 0
  fi
  return 2
}

die() {
  echo "auto-grow-root: $*" >&2
  exit 1
}

grow_partition() {
  grow_gpt_part "$1" || [[ $? == 2 ]] || die "cannot extend partition $1"
}

min_root=0
if [[ -n ${MIN_ROOT_SIZE:-} ]]; then
  min_root=$(to_bytes "$MIN_ROOT_SIZE") || die "invalid MIN_ROOT_SIZE"
fi

if [[ -z ${RAW_LV_SIZE:-} ]]; then
  part_dev=$(readlink -e /dev/disk/by-label/NIXOS)
  src=$(findmnt -nro SOURCE -t btrfs -M / --nofsroot)
  [[ "$src" -ef "$part_dev" ]] || die "root filesystem does not match NIXOS"
  grow_partition "$part_dev"
  read -r sectors < "/sys/class/block/${part_dev##*/}/size"
  (( sectors * 512 >= min_root )) || die "root partition smaller than minimum"
  btrfs filesystem resize max /
  exit 0
fi

lv_bytes() {
  local size
  size=$(lvs --noheadings --units b --nosuffix -o lv_size "$1" | tr -d '[:space:]') || return 1
  [[ $size =~ ^[1-9][0-9]*$ ]] || return 1
  echo "$size"
}

read_capacity() {
  local capacity count extra
  capacity=$(vgs --noheadings --units b --nosuffix -o vg_extent_size,vg_free_count,lv_count vg0)
  [[ $capacity != *$'\n'* ]] || die "ambiguous volume group"
  read -r extent free count extra <<< "$capacity"
  [[ $extent =~ ^[1-9][0-9]*$ && $free =~ ^(0|[1-9][0-9]*)$ && -z $extra ]] || die "invalid extent counts"
  # Each expected name is checked by lv_bytes before the first extension.
  [[ $count == "$(( raw_cnt + 1 ))" ]] || die "unexpected logical volume count"
}

raw_cnt=${RAW_LV_CNT:-1}
[[ $raw_cnt =~ ^([1-9]|1[0-6])$ ]] || die "invalid RAW_LV_CNT"
target_bytes=$(to_bytes "$RAW_LV_SIZE") || die "invalid RAW_LV_SIZE"
root_target=0
if [[ -n ${ROOT_LV_SIZE:-} ]]; then
  root_target=$(to_bytes "$ROOT_LV_SIZE") || die "invalid ROOT_LV_SIZE"
fi

src=$(findmnt -nro SOURCE -t btrfs -M / --nofsroot)
[[ "$src" -ef /dev/vg0/root ]] || die "root filesystem does not match vg0/root"
pv_raw=$(pvs --noheadings -o pv_name -S vg_name=vg0)
[[ $pv_raw =~ ^[[:blank:]]*(/dev/[^[:space:]]+)[[:blank:]]*$ ]] || die "expected exactly one vg0 PV"
part_dev=$(readlink -e "${BASH_REMATCH[1]}")
grow_partition "$part_dev"
# A previous boot may have extended the partition but stopped before pvresize.
pvresize "$part_dev"
read_capacity

# Validate all volumes and the total cost before extending any LV. Do not
# shrink a larger volume when a later image specifies a smaller initial size.
raw_names=()
raw_sizes=()
needed=0
for (( idx = 0; idx < raw_cnt; idx++ )); do
  name=vg0/anydb_raw
  if (( raw_cnt > 1 )); then name+="$idx"; fi
  size=$(lv_bytes "$name") || die "cannot read $name"
  raw_names+=("$name")
  raw_sizes+=("$size")
  if (( size < target_bytes )); then
    needed=$(( needed + (target_bytes - size + extent - 1) / extent ))
  fi
done
cur_root=$(lv_bytes vg0/root) || die "cannot read vg0/root"
root_required=$(( (min_root + extent - 1) / extent ))
if (( root_target > 0 )); then
  cap=$(( (root_target + extent - 1) / extent ))
  (( cap >= root_required )) || die "root cap smaller than minimum"
  root_required=$cap
fi
if (( cur_root / extent < root_required )); then
  needed=$(( needed + root_required - cur_root / extent ))
fi
(( needed <= free )) || die "not enough free extents for requested layout"

for (( idx = 0; idx < raw_cnt; idx++ )); do
  name=${raw_names[idx]}
  if (( raw_sizes[idx] < target_bytes )); then
    lvextend -L "$RAW_LV_SIZE" "/dev/$name"
    actual=$(lv_bytes "$name") || die "cannot verify $name"
    (( actual >= target_bytes && actual - target_bytes < extent )) || die "wrong size for $name"
  fi
done

read_capacity
(( cur_root / extent + free >= root_required )) || die "root reservation no longer available"
if (( root_target > 0 )); then
  # Only an explicit cap reserves free extents for a future expansion.
  if (( cur_root < root_target )); then
    lvextend -L "$ROOT_LV_SIZE" /dev/vg0/root
    actual=$(lv_bytes vg0/root) || die "cannot verify root"
    (( actual >= root_target && actual - root_target < extent )) || die "wrong root size"
  fi
elif (( free > 0 )); then
  expected=$(( cur_root + free * extent ))
  lvextend -l +100%FREE /dev/vg0/root
  read_capacity
  actual=$(lv_bytes vg0/root) || die "cannot verify root"
  (( free == 0 && actual == expected )) || die "root did not consume remaining extents"
fi

# Complete a previously interrupted filesystem resize even when VG free is zero.
btrfs filesystem resize max /
