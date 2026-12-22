import { CONF_GIT, OPS_GIT } from 'conf/os/REPO.js'
import { sshBash } from '../../lib/ssh.js'

const VERIFY_BOOT_SH = `set -euo pipefail
echo "boot_id=$(cat /proc/sys/kernel/random/boot_id)"
echo "host=$(hostname)"
echo "kernel=$(uname -r)"
echo "root_df=$(df -h / | tail -n 1)"
echo "boot_fs=$(findmnt -n -o FSTYPE /boot)"
echo "esp_fs=$(findmnt -n -o FSTYPE /boot/efi)"
echo "db_src=$(findmnt -n -o SOURCE /mnt/db)"
echo "db_attr=$(lsattr -d /mnt/db | awk '{print $1}')"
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
