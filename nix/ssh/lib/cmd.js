import { createHash } from 'node:crypto'
import { ET_NAME, ET_SSH } from 'lib/net/easytier.js'
import { meshEntryLi, nodeAliasLi } from 'lib/net/sshMesh.js'
import $ from 'lib/zx.js'

const SSH_BASE_OPT_LI = [
    '-o',
    'BatchMode=yes',
    '-o',
    'StrictHostKeyChecking=accept-new',
    '-o',
    'ConnectTimeout=5',
    '-o',
    'ControlMaster=no',
    '-o',
    'ControlPath=none'
  ],
  sshConfLookup = async (alias) => {
    const res = await $`ssh -G ${alias}`.quiet().nothrow()
    if (res.exitCode !== 0) return null
    let host_name = '',
      user = ''
    for (const line of res.stdout.split('\n')) {
      if (line.startsWith('hostname ')) host_name = line.slice(9).trim()
      else if (line.startsWith('user ')) user = line.slice(5).trim()
    }
    return host_name && host_name !== alias ? [alias, user || 'root'] : null
  },
  sshRun = async (target, script) => {
    const proc = $`ssh ${SSH_BASE_OPT_LI} ${target} bash -s`.quiet().nothrow()
    proc.stdin.write(script)
    proc.stdin.end()
    return await proc
  },
  localRun = async (script) => {
    const proc = $`bash -s`.quiet().nothrow()
    proc.stdin.write(script)
    proc.stdin.end()
    return await proc
  }

export const sha256Hex = (buf) =>
    createHash('sha256').update(buf).digest('hex'),
  b64 = (buf) => Buffer.from(buf).toString('base64'),
  cmdRun = (target, script) =>
    target === 'local' ? localRun(script) : sshRun(target, script),
  meshResolve = async (et_node_li) => {
    const user_map = new Map(),
      target_map = new Map()
    for (const node of et_node_li) {
      const name = node[ET_NAME],
        alias_li = nodeAliasLi(name)
      let found = null
      for (const alias of alias_li) {
        found = await sshConfLookup(alias)
        if (found) break
      }
      if (found) {
        user_map.set(name, found[1])
        target_map.set(name, found[0])
      } else {
        target_map.set(name, node[ET_SSH] || name)
      }
    }
    return [meshEntryLi(et_node_li, user_map), target_map]
  }
