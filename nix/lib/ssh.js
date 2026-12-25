import { chmod } from 'node:fs/promises'
import { env } from 'node:process'
import { sleep } from 'bun'
import $ from 'lib/zx.js'
import { SSH_KEY } from './path.js'

const SSH_BASE_OPT_LI = [
  '-i',
  SSH_KEY,
  '-o',
  'BatchMode=yes',
  '-o',
  'StrictHostKeyChecking=accept-new',
  '-o',
  'ConnectTimeout=10',
  '-o',
  'ServerAliveInterval=15',
  '-o',
  'ServerAliveCountMax=3'
]

let key_ready = false

export const keyEnsure = async () => {
    if (key_ready) return
    await chmod(SSH_KEY, 0o600)
    key_ready = true
  },
  sshHostBracket = (ip) => {
    const raw = String(ip || '').trim()
    return raw.includes(':') && !raw.startsWith('[') ? '[' + raw + ']' : raw
  },
  sshOptLi = (jump = '') => {
    const hop = jump || env.OPS_SSH_JUMP || ''
    return hop ? [...SSH_BASE_OPT_LI, '-J', hop] : [...SSH_BASE_OPT_LI]
  },
  sshBash = async (ip, script, port = 22, nothrow = false, jump = '') => {
    await keyEnsure()
    const opt_li = sshOptLi(jump),
      base = $`ssh -p ${port} ${opt_li} ${'root@' + ip} bash -s`,
      proc = nothrow ? base.nothrow() : base
    proc.stdin.write(script)
    proc.stdin.end()
    return await proc
  },
  scpPut = async (local_path, ip, remote_path, port = 22, jump = '') => {
    await keyEnsure()
    const opt_li = sshOptLi(jump),
      scp_ip = sshHostBracket(ip)
    await $`scp -P ${port} ${opt_li} ${local_path} ${'root@' + scp_ip + ':' + remote_path}`
  },
  sshBootId = async (ip, port = 22, jump = '') => {
    const res = await sshBash(
      ip,
      'cat /proc/sys/kernel/random/boot_id',
      port,
      true,
      jump
    )
    return res.exitCode === 0 ? res.stdout.trim() : ''
  },
  sshWait = async (
    ip,
    timeout_sec = 180,
    port = 22,
    old_boot_id = '',
    jump = ''
  ) => {
    const deadline = Date.now() + timeout_sec * 1000
    while (Date.now() < deadline) {
      await $`ssh-keygen -R ${ip}`.quiet().nothrow()
      const boot_id = await sshBootId(ip, port, jump)
      if (boot_id && boot_id !== old_boot_id) return true
      await sleep(3000)
    }
    return false
  }
