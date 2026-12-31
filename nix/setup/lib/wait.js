import { sleep } from 'bun'
import { sshBash, sshReinstallForget } from '../../lib/ssh.js'
import { resetBoot } from './bootId.js'

// The machine running before a reset can itself be Debian.
const PROBE = `set -eu
. /etc/os-release
printf '%s\\n' "\${ID:-}"
cat /proc/sys/kernel/random/boot_id
hostname`

export const waitBoot = async (
  ip,
  name,
  previous,
  expected,
  timeout_sec,
  port,
  jump
) => {
  const deadline = performance.now() + timeout_sec * 1000
  while (performance.now() < deadline) {
    await sshReinstallForget(ip, port)
    const res = await sshBash(ip, PROBE, port, true, jump),
      [os, boot, host, ...extra] = res.stdout.trim().split('\n'),
      id =
        res.exitCode === 0 && host === name && !extra.length
          ? resetBoot(previous, os + '\n' + boot, expected)
          : '',
      left = deadline - performance.now()
    if (left <= 0) break
    if (id) return id
    await sleep(Math.min(5000, left))
  }
  throw new Error('Timed out waiting for a new ' + expected + ' boot')
}
