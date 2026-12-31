import CONF_HOST_LI from 'conf/HOST.js'
import CONF_ET from 'conf/net/easytier.js'
import {
  ARCH_ARM64,
  ARCH_X64,
  HOST_ARCH,
  HOST_IPV4,
  HOST_IPV4_GW,
  HOST_IPV4_PREFIX,
  HOST_IPV6,
  HOST_IPV6_GW,
  HOST_IPV6_PREFIX,
  HOST_NAME,
  HOST_PORT,
  HOST_VIRT,
  VIRT_KVM
} from 'lib/host/flat.js'
import { ET_IP, etNodeByName, etNodeLi } from 'lib/net/easytier.js'
import { nodeAliasLi } from 'lib/net/sshMesh.js'

const NIX_SYSTEM = new Map([
    [ARCH_X64, 'x86_64-linux'],
    [ARCH_ARM64, 'aarch64-linux']
  ]),
  NIX_VIRT = new Map([[VIRT_KVM, 'kvm']])

export const hostByKey = (key, host_li = CONF_HOST_LI) => {
    // The absent IPv6 field defaults to an empty string in hostFlat.
    if (typeof key !== 'string' || !key.trim()) return
    return host_li.find(
      (item) =>
        item[HOST_NAME] === key ||
        item[HOST_IPV4] === key ||
        item[HOST_IPV6] === key ||
        nodeAliasLi(item[HOST_NAME]).includes(key)
    )
  },
  hostMeshIp = (name, et_conf = CONF_ET) => {
    const node = etNodeByName(name, etNodeLi(et_conf))
    return node ? node[ET_IP] : ''
  },
  hostLiResolve = (target_li, host_li = CONF_HOST_LI) => {
    if (target_li.length === 0) return host_li
    return target_li.map((key) => {
      const found = hostByKey(String(key), host_li)
      if (!found) throw new Error('Unknown host: ' + key)
      return found
    })
  },
  hostGenObjLi = (host_li = CONF_HOST_LI) =>
    host_li.map((item) => ({
      name: item[HOST_NAME],
      ipv4: item[HOST_IPV4],
      ipv4_prefix: item[HOST_IPV4_PREFIX],
      ipv4_gw: item[HOST_IPV4_GW],
      ipv6: item[HOST_IPV6],
      ipv6_prefix: item[HOST_IPV6_PREFIX],
      ipv6_gw: item[HOST_IPV6_GW],
      system: NIX_SYSTEM.get(item[HOST_ARCH]) || 'x86_64-linux',
      virt: NIX_VIRT.get(item[HOST_VIRT]) || 'none',
      port: item[HOST_PORT]
    }))
