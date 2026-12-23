import { sleep } from 'bun'
import $ from 'lib/zx.js'
import { sshBash } from '../../lib/ssh.js'

export const sshWaitOs = async (
  ip,
  os_id,
  timeout_sec = 240,
  port = 22,
  jump = ''
) => {
  const deadline = Date.now() + timeout_sec * 1000,
    probe = '. /etc/os-release 2>/dev/null && printf \'%s\' "${ID:-}"'
  while (Date.now() < deadline) {
    await $`ssh-keygen -R ${ip}`.quiet().nothrow()
    const res = await sshBash(ip, probe, port, true, jump)
    if (res.exitCode === 0 && res.stdout.trim() === os_id) return true
    await sleep(5000)
  }
  return false
}
