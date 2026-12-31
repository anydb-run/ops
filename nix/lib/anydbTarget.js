import { basename } from 'node:path'
import { HOST_NAME, HOST_PORT } from 'lib/host/flat.js'
import { sshHostIp, unitBinName } from './anydbOps.js'
import { VPS_SOFT, vpsConfMapLoad } from './gen.js'
import { hostLiResolve } from './host.js'

const SRV = 'anydbd',
  ROLE = new Map([
    [SRV, 'anydb/srv'],
    ['anydb-compactd', 'anydb/compact'],
    ['anydb-mail', 'anydb/mail']
  ]),
  KNOWN_BIN = new Set([...ROLE.keys()].map((u) => unitBinName(u)))

// Resolve the complete mutation plan before the first connection. Read-only
// commands keep the shared resolver's empty-list convention.
export default async (target_li, unit, mesh, file = '', raw_lv = false) => {
  if (!target_li?.length || target_li.some((key) => !String(key).trim())) {
    throw Error('AnyDB changes require explicit hosts')
  }
  const name = typeof unit === 'string' ? unit.replace(/\.service$/, '') : '',
    role = ROLE.get(name),
    bin = basename(file)
  if (!role || (raw_lv && name !== SRV)) {
    throw Error('Unsupported AnyDB unit for this operation')
  }
  const expected_bin = unitBinName(name)
  if ((KNOWN_BIN.has(bin) || ROLE.has(bin)) && bin !== expected_bin) {
    throw Error('AnyDB binary and unit do not match')
  }

  const host_li = hostLiResolve(target_li),
    conf_map = await vpsConfMapLoad(),
    seen = new Set(),
    endpoint_set = new Set()
  for (const host of host_li) {
    const node = host[HOST_NAME],
      ip = sshHostIp(host, mesh),
      endpoint = ip + '/' + host[HOST_PORT]
    if (!ip) throw Error('Missing AnyDB management address for ' + node)
    if (seen.has(node) || endpoint_set.has(endpoint)) {
      throw Error('Duplicate AnyDB host: ' + node)
    }
    seen.add(node)
    endpoint_set.add(endpoint)
    if (!conf_map.get(node)?.[VPS_SOFT].includes(role)) {
      throw Error('AnyDB role mismatch for ' + node + ' and ' + name)
    }
  }
  return host_li
}
