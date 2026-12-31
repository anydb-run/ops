import { BlockList, isIP } from 'node:net'
import { hostname, networkInterfaces } from 'node:os'
import { HOST_IPV4, HOST_IPV6, HOST_NAME, HOST_PORT } from 'lib/host/flat.js'

const shortName = (name) => name.split('.')[0].toLowerCase(),
  family = (ip) => (isIP(ip) === 6 ? 'ipv6' : 'ipv4'),
  addressLi = (host) => [host[HOST_IPV4], host[HOST_IPV6]].filter(Boolean),
  overrideCheck = (target, ip, inventory_li) => {
    if (!Array.isArray(inventory_li)) throw new Error('Missing host inventory')
    const override = new BlockList()
    override.addAddress(ip, family(ip))
    let found = false
    for (const host of inventory_li) {
      if (
        host[HOST_NAME] === target[HOST_NAME] &&
        host[HOST_IPV4] === target[HOST_IPV4]
      ) {
        found = true
      } else if (
        addressLi(host).some((addr) => override.check(addr, family(addr)))
      ) {
        throw new Error('--target-ip belongs to another host')
      }
    }
    if (!found) throw new Error('Target missing from host inventory')
  },
  builder = () =>
    localGuard(
      hostname(),
      Object.values(networkInterfaces())
        .flat()
        .map((item) => item.address)
    )

// Compare addresses in binary form, including IPv4-mapped IPv6 addresses.
export const localGuard = (local, address_li) => {
    const blocked = new BlockList(),
      short = shortName(local)
    blocked.addSubnet('127.0.0.0', 8)
    blocked.addAddress('0.0.0.0')
    blocked.addAddress('::1', 'ipv6')
    blocked.addAddress('::', 'ipv6')
    for (const addr of address_li) blocked.addAddress(addr, family(addr))
    return (name, ip, port) => {
      if (
        typeof name !== 'string' ||
        !/^[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(name) ||
        typeof ip !== 'string' ||
        !isIP(ip) ||
        ip.includes('%') ||
        !Number.isInteger(port) ||
        port < 1 ||
        port > 65535
      )
        throw new Error('Invalid installation target')
      if (shortName(name) === short || blocked.check(ip, family(ip))) {
        throw new Error('Refusing to operate on the local host')
      }
    }
  },
  identityCheck = (name, ip, port) => builder()(name, ip, port),
  targetCheck = (host_li, target_ip, reset = false, inventory_li) => {
    if (target_ip !== undefined && host_li.length !== 1) {
      throw new Error('--target-ip requires exactly one host')
    }
    const check = builder(),
      seen = new BlockList(),
      name_set = new Set()
    for (const item of host_li) {
      const name = item[HOST_NAME],
        ip = item[HOST_IPV4],
        port = item[HOST_PORT]
      check(name, ip, port)
      if (item[HOST_IPV6]) check(name, item[HOST_IPV6], port)
      const addr_li = addressLi(item),
        key = name.toLowerCase()
      if (
        name_set.has(key) ||
        addr_li.some((addr) => seen.check(addr, family(addr)))
      ) {
        throw new Error('Duplicate installation target: ' + name)
      }
      name_set.add(key)
      for (const addr of addr_li) seen.addAddress(addr, family(addr))
      if (target_ip !== undefined) {
        check(name, target_ip, port)
        if (reset && target_ip !== ip)
          throw new Error('Reset requires configured target IP')
        if (target_ip !== ip || inventory_li !== undefined)
          overrideCheck(item, target_ip, inventory_li)
      }
    }
  }
