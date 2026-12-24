import { CONF_GIT, OPS_GIT } from 'conf/os/REPO.js'
import { sshBash } from '../../lib/ssh.js'

const VERIFY_BOOT_SH = `set -euo pipefail
echo "boot_id=$(cat /proc/sys/kernel/random/boot_id)"
echo "host=$(hostname)"
echo "kernel=$(uname -r)"
echo "root_df=$(df -h / | tail -n 1)"
echo "boot_fs=$(findmnt -n -o FSTYPE /boot)"
echo "esp_fs=$(findmnt -n -o FSTYPE /boot/efi)"
if compgen -G '/dev/vg0/anydb_raw[0-9]' >/dev/null; then
  echo "root_lv=$(lvs --noheadings --units g -o lv_size vg0/root | tr -d ' ')"
  echo "vg_free=$(vgs --noheadings --units g -o vg_free vg0 | tr -d ' ')"
  for lv in /dev/vg0/anydb_raw[0-9]; do
    name=$(basename "$lv")
    idx=\${name#anydb_raw}
    echo "raw\${idx}_lv=$(lvs --noheadings --units g -o lv_size "vg0/$name" | tr -d ' ')"
    echo "raw\${idx}_fs=$(blkid -o value -s TYPE "$lv" || echo none)"
    echo "raw\${idx}_dev=$(stat -L -c '%U:%G:%a' "/dev/anydb/raw\${idx}" 2>/dev/null || stat -L -c '%U:%G:%a' "$lv")"
    raw_dm=$(basename "$(readlink -f "$lv")")
    echo "raw\${idx}_ra=$(cat "/sys/block/$raw_dm/queue/read_ahead_kb" 2>/dev/null || true)"
    echo "raw\${idx}_ar=$(cat "/sys/block/$raw_dm/queue/add_random" 2>/dev/null || true)"
    echo "raw\${idx}_zero256k=$(head -c 262144 "$lv" | tr -d '\\0' | wc -c)"
  done
elif [[ -b /dev/vg0/anydb_raw ]]; then
  echo "raw_lv=$(lvs --noheadings --units g -o lv_size vg0/anydb_raw | tr -d ' ')"
  echo "root_lv=$(lvs --noheadings --units g -o lv_size vg0/root | tr -d ' ')"
  echo "raw_fs=$(blkid -o value -s TYPE /dev/vg0/anydb_raw || echo none)"
  echo "raw_dev=$(stat -L -c '%U:%G:%a' /dev/anydb/raw 2>/dev/null || stat -L -c '%U:%G:%a' /dev/vg0/anydb_raw)"
  raw_dm=$(basename "$(readlink -f /dev/vg0/anydb_raw)")
  echo "raw_ra=$(cat "/sys/block/$raw_dm/queue/read_ahead_kb" 2>/dev/null || true)"
  echo "raw_zero256k=$(head -c 262144 /dev/vg0/anydb_raw | tr -d '\\0' | wc -c)"
else
  echo "db_src=$(findmnt -n -o SOURCE /mnt/db)"
  echo "db_attr=$(lsattr -d /mnt/db | awk '{print $1}')"
fi
echo "tmp_src=$(findmnt -n -o SOURCE /tmp)"
echo "tmp_attr=$(lsattr -d /tmp | awk '{print $1}')"
echo "ssh_key=$(stat -c '%a' /root/.ssh/id_ed25519)"
echo "grow=$(systemctl is-active auto-grow-root || true)"
`,
  VERIFY_FULL_SH =
    VERIFY_BOOT_SH +
    `echo "v6_ping=$(ping -6 -c 2 -W 3 2606:4700:4700::1111 >/dev/null 2>&1 && echo ok || echo fail)"
echo "zram=$(zramctl --noheadings --output NAME,ALGORITHM,DISKSIZE 2>/dev/null | head -n 1 || true)"
echo "ntpd=$(systemctl is-active ntpd-rs || true)"
echo "tune=$(systemctl is-active sys-tune || true)"
echo "swappiness=$(cat /proc/sys/vm/swappiness)"
echo "io_uring_disabled=$(cat /proc/sys/kernel/io_uring_disabled 2>/dev/null || true)"
echo "memlock=$(systemctl show anydbd -p LimitMEMLOCK --value 2>/dev/null || true)"
echo "backlog=$(cat /proc/sys/net/core/netdev_max_backlog)"
echo "rps_ens18=$(cat /sys/class/net/ens18/queues/rx-0/rps_cpus 2>/dev/null || echo n/a)"
echo "disk_sched=$(lsblk -dn -o NAME,SCHED,RA 2>/dev/null | grep -E '^(sd|vd|nvme)' | paste -sd';' - || true)"
echo "bun=$(/opt/mise/shims/bun --version 2>/dev/null || echo missing)"
echo "rustc=$(CARGO_HOME=/opt/rust RUSTUP_HOME=/opt/rust rustc --version 2>/dev/null || echo missing)"
echo "git_clone=$(git ls-remote '${OPS_GIT}' HEAD | awk '{print $1}')"
echo "git_clone_conf=$(git ls-remote '${CONF_GIT}' HEAD | awk '{print $1}')"
echo "git_user=$(git config --global --includes user.name || true)"
init_done=$(find /var/lib/tool-init -maxdepth 1 -name '*.done' -printf '%f\n' 2>/dev/null | sed 's/\\.done$//' | sort | paste -sd, - || true)
echo "init_done=\${init_done:-missing}"
`

export const hostVerify = async (ip, full = true, port = 22, jump = '') => {
  const res = await sshBash(
    ip,
    full ? VERIFY_FULL_SH : VERIFY_BOOT_SH,
    port,
    false,
    jump
  )
  return res.stdout.trim()
}
