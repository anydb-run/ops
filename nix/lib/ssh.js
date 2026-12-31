import { chmod } from 'node:fs/promises'
import { env } from 'node:process'
import $ from 'lib/zx.js'
import { SSH_KEY } from './path.js'

const SSH_BASE_OPT_LI = [
  '-i',
  SSH_KEY,
  '-o',
  'BatchMode=yes',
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
  sshHostUnbracket = (ip) => {
    const raw = String(ip || '').trim()
    return raw.startsWith('[') && raw.endsWith(']')
      ? raw.slice(1, -1).trim()
      : raw
  },
  sshOptLi = (jump = '') => {
    const hop = jump || env.OPS_SSH_JUMP || '',
      opts = [...SSH_BASE_OPT_LI]
    if (env.OPS_VERIFY_STRICT_HOSTS === '1') {
      opts.push('-o', 'StrictHostKeyChecking=yes', '-o', 'UpdateHostKeys=no')
    } else {
      opts.push('-o', 'StrictHostKeyChecking=accept-new')
    }
    if (env.OPS_INSTALL_KNOWN_HOSTS) {
      opts.push('-o', 'UserKnownHostsFile=' + env.OPS_INSTALL_KNOWN_HOSTS)
    }
    if (hop) opts.push('-J', hop)
    return opts
  },
  sshReinstallForget = async (ip, port = 22) => {
    const file = env.OPS_INSTALL_KNOWN_HOSTS,
      unbracketed = sshHostUnbracket(ip),
      target = port === 22 ? unbracketed : '[' + unbracketed + ']:' + port
    if (file) await $`ssh-keygen -f ${file} -R ${target}`.quiet().nothrow()
    else await $`ssh-keygen -R ${target}`.quiet().nothrow()
  },
  sshBash = async (ip, script, port = 22, nothrow = false, jump = '') => {
    await keyEnsure()
    const opt_li = sshOptLi(jump),
      ssh_ip = sshHostUnbracket(ip),
      base = $`ssh -p ${port} ${opt_li} ${'root@' + ssh_ip} bash -s`,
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
  }
