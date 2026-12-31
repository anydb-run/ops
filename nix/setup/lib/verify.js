import { readdir } from 'node:fs/promises'
import { CONF_GIT, OPS_GIT } from 'conf/os/REPO.js'
import {
  VPS_DISK_LAYOUT,
  VPS_SOFT,
  vpsConfMapLoad,
  vpsConfResolve
} from '../../lib/gen.js'
import { DIR_DISK } from '../../lib/path.js'
import { sshBash } from '../../lib/ssh.js'
import { fullSample, fullVerify } from './fullVerify.js'
import { ROOT_SAMPLE_SH, rootVerify } from './rootVerify.js'

const VERIFY_BOOT_SH =
    ROOT_SAMPLE_SH +
    `
sample boot_id cat /proc/sys/kernel/random/boot_id
sample host hostname
echo "kernel=$(uname -r)"
echo "root_df=$(df -h / | tail -n 1)"
echo "boot_fs=$(findmnt -n -o FSTYPE /boot)"
echo "esp_fs=$(findmnt -n -o FSTYPE /boot/efi)"
echo "tmp_src=$(findmnt -n -o SOURCE /tmp)"
`,
  BOOT_DIAGNOSTIC_SH = `echo "tmp_attr=$(lsattr -d /tmp | awk '{print $1}')"
echo "ssh_key=$(stat -c '%a' /root/.ssh/id_ed25519 2>/dev/null)"
`,
  REPO_LI = [
    ['git_clone', OPS_GIT],
    ['git_clone_conf', CONF_GIT]
  ].filter(([, repo]) => repo),
  DIAGNOSTIC_SH = `echo "v6_ping=$(ping -6 -c 2 -W 3 2606:4700:4700::1111 >/dev/null 2>&1 && echo ok || echo fail)"
echo "swappiness=$(cat /proc/sys/vm/swappiness)"
echo "io_uring_disabled=$(cat /proc/sys/kernel/io_uring_disabled 2>/dev/null || true)"
echo "memlock=$(systemctl show anydbd -p LimitMEMLOCK --value 2>/dev/null || true)"
echo "backlog=$(cat /proc/sys/net/core/netdev_max_backlog)"
echo "rps_ens18=$(cat /sys/class/net/ens18/queues/rx-0/rps_cpus 2>/dev/null || echo n/a)"
echo "disk_sched=$(lsblk -dn -o NAME,SCHED,RA 2>/dev/null | grep -E '^(sd|vd|nvme)' | paste -sd';' - || true)"
`

export const hostVerify = async (
  name,
  ip,
  full = true,
  port = 22,
  jump = ''
) => {
  const conf = (await vpsConfMapLoad()).get(name) || vpsConfResolve(),
    soft_li = conf[VPS_SOFT],
    script = full
      ? VERIFY_BOOT_SH + DIAGNOSTIC_SH + fullSample(soft_li, REPO_LI)
      : VERIFY_BOOT_SH + BOOT_DIAGNOSTIC_SH,
    res = await sshBash(ip, script, port, false, jump)
  rootVerify(res.stdout, name, conf[VPS_DISK_LAYOUT])
  if (full) {
    const init_li = await readdir(DIR_DISK + '/opt/init')
    fullVerify(res.stdout, soft_li, init_li, REPO_LI)
  }
  return res.stdout.trim()
}
