# Executed by the NixOS service wrapper.
set -euo pipefail

clamp() {
  local v=$1
  if (( v < $2 )); then v=$2; elif (( v > $3 )); then v=$3; fi
  echo "$v"
}

# Optional knobs may be absent, read-only or rejected by the running kernel.
write() {
  local file=/proc/sys/$1
  [[ -e $file ]] || return 0
  if ! { printf '%s\n' "$2" > "$file"; } 2>/dev/null; then
    echo "sys-tune: skipped $1" >&2
  fi
}

# Never shrink a larger OS or service limit.
raise() {
  local value
  if [[ -r /proc/sys/$1 ]] && read -r value < "/proc/sys/$1" &&
    [[ $value =~ ^[0-9]+$ ]] && (( value < $2 )); then
    write "$1" "$2"
  fi
}

tcp_buffer() {
  local min def max
  if [[ -r /proc/sys/$1 ]] && read -r min def max < "/proc/sys/$1" &&
    [[ $max =~ ^[0-9]+$ ]] && (( max < buf_max )); then
    write "$1" "$min $def $buf_max"
  fi
}

nix_config() {
  local disk min jobs cores budget tmp
  disk=$(df -BM --output=size /nix | tail -1) || return 0
  [[ $disk =~ ^[[:space:]]*([1-9][0-9]{0,13})M$ ]] || return 0
  min=$(clamp $(( BASH_REMATCH[1] / 20 )) 1 10240)
  # Prioritize per-derivation cores for heavy builds (kernel, Rust) while keeping jobs * cores <= budget.
  budget=$(clamp $(( mem_mb / 1024 )) 1 "$cpus")
  jobs=$(clamp $(( budget / 12 )) 1 4)
  cores=$(( budget / jobs ))
  tmp=$(mktemp /run/nix-tune.XXXXXXXX) || return 0
  if ! cat > "$tmp" <<EOF_NIX
min-free = $(( min * 1048576 ))
max-free = $(( min * 3 * 1048576 ))
max-jobs = $jobs
cores = $cores
EOF_NIX
  then
    rm -f "$tmp"
    return 0
  fi
  if ! chmod 644 "$tmp" || ! mv -fT "$tmp" /run/nix-tune.conf; then
    rm -f "$tmp"
    return 1
  fi
}

cpus=$(nproc) || cpus=1
[[ $cpus =~ ^[1-9][0-9]{0,6}$ ]] || cpus=1
mem_kb=
while read -r key value _; do
  if [[ $key == MemTotal: ]]; then mem_kb=$value; break; fi
done 2>/dev/null < /proc/meminfo || mem_kb=
if [[ ! $mem_kb =~ ^[1-9][0-9]{0,15}$ ]] || (( mem_kb < 1024 )); then
  echo "sys-tune: invalid MemTotal, keeping system defaults" >&2
  exit 0
fi
mem_mb=$(( mem_kb / 1024 ))

# Spread softirq load on single-queue virtio_net NICs across available vCPUs.
rps_tune() {
  local sys_net=${SYS_NET_DIR:-/sys/class/net} nic drv rxq_cnt mask_bits mask f
  [[ -d $sys_net ]] || return 0
  (( cpus > 1 )) || return 0
  mask_bits=$(( cpus > 64 ? 64 : cpus ))
  if (( mask_bits == 64 )); then
    mask="ffffffff,ffffffff"
  elif (( mask_bits > 32 )); then
    mask=$(printf '%x,%08x' $(( (1 << (mask_bits - 32)) - 1 )) 4294967295)
  else
    mask=$(printf '%x' $(( (1 << mask_bits) - 1 )))
  fi
  for nic in "$sys_net"/*; do
    [[ -d $nic/device && -L $nic/device/driver ]] || continue
    [[ $(basename "$nic") != lo ]] || continue
    drv=$(basename "$(readlink -f "$nic/device/driver")") || continue
    [[ $drv == virtio_net ]] || continue
    rxq_cnt=0
    for f in "$nic"/queues/rx-*; do
      [[ -d $f ]] && rxq_cnt=$(( rxq_cnt + 1 ))
    done
    (( rxq_cnt == 1 )) || continue
    if [[ -e $nic/queues/rx-0/rps_cpus ]]; then
      printf '%s\n' "$mask" > "$nic/queues/rx-0/rps_cpus" 2>/dev/null || true
    fi
    if [[ -e $nic/queues/rx-0/rps_flow_cnt ]]; then
      printf '%s\n' "4096" > "$nic/queues/rx-0/rps_flow_cnt" 2>/dev/null || true
    fi
    raise net/core/rps_sock_flow_entries 32768
  done
}

# Disable read-ahead and entropy sampling on raw AnyDB LVM volumes.
raw_lv_tune() {
  local dev real dm q
  for dev in ${RAW_LV_DEV:-/dev/vg0/anydb_raw /dev/vg0/anydb_raw[0-9]}; do
    [[ -b $dev ]] || continue
    real=$(readlink -f "$dev") || continue
    dm=$(basename "$real")
    q=/sys/block/$dm/queue
    [[ -d $q ]] || continue
    # Write add_random before read_ahead_kb; committing queue limits on Linux 6.12+ resets bdi read-ahead.
    printf '0\n' > "$q/add_random" 2>/dev/null || true
    printf '0\n' > "$q/read_ahead_kb" 2>/dev/null || true
  done
}

# Socket limits are ceilings. Keep the kernel's page-size-aware pressure
# thresholds and initial windows, especially on 16/64 KiB arm64 kernels.
buf_max=$(clamp $(( mem_mb * 4096 )) 8388608 67108864)
buf_def=$(clamp "$buf_max" 212992 4194304)
raise net/core/rmem_default "$buf_def"
raise net/core/wmem_default "$buf_def"
raise net/core/rmem_max "$buf_max"
raise net/core/wmem_max "$buf_max"
tcp_buffer net/ipv4/tcp_rmem
tcp_buffer net/ipv4/tcp_wmem
somax=$(clamp $(( mem_mb * 8 )) 8192 131072)
raise net/core/somaxconn "$somax"
raise net/ipv4/tcp_max_syn_backlog "$somax"
rps_tune
raw_lv_tune

# Keep live conntrack tables intact and bound the average hash chain length.
if [[ -r /proc/sys/net/netfilter/nf_conntrack_buckets ]] &&
  read -r buckets < /proc/sys/net/netfilter/nf_conntrack_buckets &&
  [[ $buckets =~ ^[1-9][0-9]{0,9}$ ]]; then
  ct=$(clamp $(( mem_mb * 64 )) 32768 2097152)
  ct=$(( ct < 4*buckets ? ct : 4*buckets ))
  # Explicit hashsize selects the kernel's 8x default. Only replace that
  # specific default on managed hosts with ample room for existing flows.
  if [[ ${CT_BUCKETS:-0} == "$buckets" ]] &&
    read -r max 2>/dev/null < /proc/sys/net/netfilter/nf_conntrack_max &&
    [[ $max == "$(( 8*buckets ))" ]] &&
    read -r count 2>/dev/null < /proc/sys/net/netfilter/nf_conntrack_count &&
    [[ $count =~ ^(0|[1-9][0-9]{0,9})$ ]] && (( count < ct / 4 )); then
    write net/netfilter/nf_conntrack_max "$ct"
  else
    raise net/netfilter/nf_conntrack_max "$ct"
  fi
fi

raise fs/file-max "$NOFILE"
dirty=$(clamp $(( mem_mb * 65536 )) 67108864 268435456)
write vm/dirty_bytes "$dirty"
write vm/dirty_background_bytes "$(( dirty / 4 ))"
nix_config || echo "sys-tune: skipped Nix settings" >&2
echo "sys-tune: CPUs=$cpus RAM=${mem_mb}MiB socket_floor=$buf_max dirty=$dirty"
