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
  if (( total - start - size >= 20480 )); then
    sgdisk -e "$parent_dev" || return 1
    growpart "$parent_dev" "$part_num" || return 1
    return 0
  fi
  return 2
}

if [[ -z ${RAW_LV_SIZE:-} ]]; then
  part_dev=$(readlink -e /dev/disk/by-label/NIXOS) || exit 0
  src=$(findmnt -nro SOURCE -t btrfs -M / --nofsroot) || exit 0
  [[ "$src" -ef "$part_dev" ]] || exit 0
  grow_gpt_part "$part_dev" || true
  btrfs filesystem resize max / || echo "auto-grow-root: resize failed" >&2
  exit 0
fi

# LVM2 linear VG mode (vg0/root + vg0/anydb_raw or dual vg0/anydb_raw0, vg0/anydb_raw1).
target_bytes=$(to_bytes "$RAW_LV_SIZE") || {
  echo "auto-grow-root: invalid RAW_LV_SIZE=$RAW_LV_SIZE" >&2
  exit 1
}

pv_raw=$(pvs --noheadings -o pv_name -S vg_name=vg0 2>/dev/null | head -n 1 | tr -d '[:space:]') || exit 0
[[ -n $pv_raw ]] || exit 0
part_dev=$(readlink -e "$pv_raw") || exit 0

grew=0
if grow_gpt_part "$part_dev"; then
  pvresize "$part_dev"
  grew=1
else
  rc=$?
  # rc=1 means non-standard disk layout; rc=2 means already full.
  if (( rc == 1 )); then
    echo "auto-grow-root: skipped partition resize on $part_dev" >&2
  fi
fi

raw_cnt=${RAW_LV_CNT:-1}
if (( raw_cnt <= 1 )) && lvs vg0/anydb_raw >/dev/null 2>&1; then
  cur_raw=$(lvs --noheadings --units b --nosuffix -o lv_size vg0/anydb_raw 2>/dev/null | tr -d '[:space:]') || exit 0
  if [[ $cur_raw =~ ^[0-9]+$ ]] && (( cur_raw < target_bytes )); then
    # Only grow vg0/anydb_raw up to configured initial size; never shrink or touch data.
    lvextend -L "$RAW_LV_SIZE" /dev/vg0/anydb_raw
  fi
else
  for (( idx = 0; idx < raw_cnt; idx++ )); do
    lv_name="vg0/anydb_raw${idx}"
    cur_raw=$(lvs --noheadings --units b --nosuffix -o lv_size "$lv_name" 2>/dev/null | tr -d '[:space:]') || continue
    if [[ $cur_raw =~ ^[0-9]+$ ]] && (( cur_raw < target_bytes )); then
      lvextend -L "$RAW_LV_SIZE" "/dev/$lv_name"
    fi
  done
fi

cur_root=$(lvs --noheadings --units b --nosuffix -o lv_size vg0/root 2>/dev/null | tr -d '[:space:]') || exit 0
vg_free=$(vgs --noheadings --units b --nosuffix -o vg_free vg0 2>/dev/null | tr -d '[:space:]') || exit 0
if [[ $cur_root =~ ^[0-9]+$ && $vg_free =~ ^[0-9]+$ ]] && (( vg_free > 0 )); then
  if [[ -n ${ROOT_LV_SIZE:-} ]]; then
    root_target=$(to_bytes "$ROOT_LV_SIZE") || {
      echo "auto-grow-root: invalid ROOT_LV_SIZE=$ROOT_LV_SIZE" >&2
      exit 1
    }
    if (( cur_root < root_target )); then
      # Honor explicit ROOT_LV_SIZE cap so free PE stays reserved for live raw LV expansion.
      lvextend -L "$ROOT_LV_SIZE" /dev/vg0/root
    fi
  elif (( grew == 1 || cur_root < 17179869184 )); then
    # Expand vg0/root only on fresh disk growth or initial small image (< 16 GiB) so
    # future manual lvreduce of root (to donate space to anydb_raw) is never undone.
    lvextend -l +100%FREE /dev/vg0/root
  fi
fi

btrfs filesystem resize max / || echo "auto-grow-root: resize failed" >&2
