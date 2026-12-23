import { existsSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import read from '@1-/read'
import write from '@3-/write'
import {
  DNS_V4_LI,
  DNS_V6_LI,
  LOCALE,
  NTP_NTS_LI,
  TIMEZONE
} from 'conf/os/SYS.js'
import { SOFT_BASE_LI, softNameLi } from 'lib/nix/SOFT.js'
import { hostGenObjLi } from './host.js'
import { DIR_CONF_VPS, DIR_GEN, SSH_PUB } from './path.js'

const sshPubAll = async () => {
    const dir = dirname(SSH_PUB),
      name_li = (await readdir(dir)).filter((name) => name.endsWith('.pub'))
    name_li.sort((left, right) => {
      if (left === 'id_ed25519.pub') return -1
      if (right === 'id_ed25519.pub') return 1
      return left.localeCompare(right)
    })
    const key_set = new Set()
    for (const name of name_li) {
      const content = await read(join(dir, name))
      for (const raw of content.split('\n')) {
        const line = raw.trim()
        if (line) key_set.add(line)
      }
    }
    return [...key_set].join('\n') + '\n'
  },
  rawLvSizeParse = (val) => {
    if (val === undefined || val === null || val === '') return ''
    if (typeof val !== 'string' || !/^[1-9]\d*[GM]$/.test(val)) {
      throw new Error('Invalid RAW_LV_SIZE: ' + String(val))
    }
    return val
  },
  vpsModHostLi = (file, mod) => {
    if (!('VPS_LI' in mod)) return [file.slice(0, -3)]
    if (
      !Array.isArray(mod.VPS_LI) ||
      mod.VPS_LI.some((n) => typeof n !== 'string' || !n)
    ) {
      throw new Error('Invalid VPS_LI in ' + file)
    }
    return mod.VPS_LI
  },
  nixGen = async () => {
    const hosts_path = join(DIR_GEN, 'hosts.json'),
      pub_path = join(DIR_GEN, 'ssh.pub'),
      host_obj_li = hostGenObjLi(),
      ssh_pub = await sshPubAll(),
      conf_map = await vpsConfMapLoad()
    for (const host_obj of host_obj_li) {
      const conf = conf_map.get(host_obj.name) || vpsConfResolve()
      host_obj.soft = conf[VPS_SOFT]
      host_obj.locale = conf[VPS_LOCALE]
      host_obj.timezone = conf[VPS_TIMEZONE]
      host_obj.dns_v4 = conf[VPS_DNS_V4]
      host_obj.dns_v6 = conf[VPS_DNS_V6]
      host_obj.ntp_nts = conf[VPS_NTP_NTS]
      host_obj.guest_kernel = conf[VPS_GUEST_KERNEL]
      host_obj.conntrack_buckets = conf[VPS_CONNTRACK_BUCKETS]
      host_obj.nts_prefer_ipv4 = conf[VPS_NTS_PREFER_IPV4]
      if (conf[VPS_NTS_EXTENDED_SLEW]) host_obj.nts_extended_slew = true
      if (conf[VPS_IPV6_RECOVERY]) host_obj.ipv6_recovery = true
      if (conf[VPS_IPV6_NEIGHBOR_HINT]) {
        host_obj.ipv6_neighbor_hint = conf[VPS_IPV6_NEIGHBOR_HINT]
      }
      if (conf[VPS_UPLINK]) host_obj.uplink = conf[VPS_UPLINK]
      if (conf[VPS_RAW_LV_SIZE]) host_obj.raw_lv_size = conf[VPS_RAW_LV_SIZE]
    }
    write(hosts_path, JSON.stringify(host_obj_li, null, 2) + '\n')
    write(pub_path, ssh_pub)
    return [hosts_path, pub_path]
  }

export const GEN_HOSTS = 0,
  GEN_SSH_PUB = 1,
  VPS_SOFT = 0,
  VPS_LOCALE = 1,
  VPS_TIMEZONE = 2,
  VPS_DNS_V4 = 3,
  VPS_DNS_V6 = 4,
  VPS_NTP_NTS = 5,
  VPS_GUEST_KERNEL = 6,
  VPS_CONNTRACK_BUCKETS = 7,
  VPS_NTS_PREFER_IPV4 = 8,
  VPS_UPLINK = 9,
  VPS_IPV6_NEIGHBOR_HINT = 10,
  VPS_NTS_EXTENDED_SLEW = 11,
  VPS_IPV6_RECOVERY = 12,
  VPS_RAW_LV_SIZE = 13,
  vpsConfResolve = (mod = null) => [
    softNameLi(mod?.default || SOFT_BASE_LI),
    mod?.LOCALE || LOCALE,
    mod?.TIMEZONE || TIMEZONE,
    mod?.DNS_V4_LI || DNS_V4_LI,
    mod?.DNS_V6_LI || DNS_V6_LI,
    mod?.NTP_NTS_LI || NTP_NTS_LI,
    mod?.GUEST_KERNEL === true,
    mod?.CONNTRACK_BUCKETS ?? 0,
    mod?.NTS_PREFER_IPV4 === true,
    mod?.UPLINK,
    mod?.IPV6_NEIGHBOR_HINT,
    mod?.NTS_EXTENDED_SLEW === true,
    mod?.IPV6_RECOVERY === true,
    rawLvSizeParse(mod?.RAW_LV_SIZE)
  ],
  vpsConfMapLoad = async (dir = DIR_CONF_VPS) => {
    const map = new Map()
    if (!existsSync(dir)) return map
    const file_li = (await readdir(dir))
      .filter((name) => name.endsWith('.js'))
      .sort((a, b) => a.localeCompare(b))
    for (const file of file_li) {
      const mod = await import(join(dir, file)),
        name_li = vpsModHostLi(file, mod),
        has_gen = typeof mod.gen === 'function'
      for (const name of name_li) {
        if (map.has(name)) {
          throw new Error('Duplicate VPS config for host: ' + name)
        }
        const extra = has_gen ? mod.gen(name) : null,
          merged =
            extra && typeof extra === 'object' ? { ...mod, ...extra } : mod
        map.set(name, vpsConfResolve(merged))
      }
    }
    return map
  }

export default nixGen
