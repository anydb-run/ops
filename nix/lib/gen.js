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
  lvSizeParse = (val, label) => {
    if (val === undefined || val === null || val === '') return ''
    if (typeof val !== 'string' || !/^[1-9]\d*[GM]$/.test(val)) {
      throw new Error('Invalid ' + label + ': ' + String(val))
    }
    return val
  },
  rawLvCntParse = (val, raw_lv_size) => {
    if (val === undefined || val === null || val === '') {
      return raw_lv_size ? 1 : 0
    }
    if (!Number.isInteger(val) || val < 0) {
      throw new Error('Invalid RAW_LV_CNT: ' + String(val))
    }
    return val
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
      if (conf[VPS_ROOT_LV_SIZE]) host_obj.root_lv_size = conf[VPS_ROOT_LV_SIZE]
      if (conf[VPS_RAW_LV_CNT] > 0) host_obj.raw_lv_cnt = conf[VPS_RAW_LV_CNT]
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
  VPS_ROOT_LV_SIZE = 14,
  VPS_RAW_LV_CNT = 15,
  vpsConfResolve = (cfg = null) => {
    const raw_lv_size = lvSizeParse(cfg?.raw_lv_size, 'RAW_LV_SIZE')
    return [
      softNameLi(cfg?.soft || SOFT_BASE_LI),
      cfg?.locale || LOCALE,
      cfg?.timezone || TIMEZONE,
      cfg?.dns_v4 || DNS_V4_LI,
      cfg?.dns_v6 || DNS_V6_LI,
      cfg?.ntp_nts || NTP_NTS_LI,
      cfg?.guest_kernel === true,
      cfg?.conntrack_buckets ?? 0,
      cfg?.nts_prefer_ipv4 === true,
      cfg?.uplink,
      cfg?.ipv6_neighbor_hint,
      cfg?.nts_extended_slew === true,
      cfg?.ipv6_recovery === true,
      raw_lv_size,
      lvSizeParse(cfg?.root_lv_size, 'ROOT_LV_SIZE'),
      rawLvCntParse(cfg?.raw_lv_cnt, raw_lv_size)
    ]
  },
  vpsConfMapLoad = async (dir = DIR_CONF_VPS) => {
    const map = new Map()
    if (!existsSync(dir)) return map
    const file_li = (await readdir(dir))
      .filter((name) => name.endsWith('.js'))
      .sort((a, b) => a.localeCompare(b))
    for (const file of file_li) {
      const mod = await import(join(dir, file)),
        item_li = mod.default
      if (!Array.isArray(item_li)) {
        throw new Error('Invalid VPS config array in ' + file)
      }
      for (const item of item_li) {
        if (typeof item?.name !== 'string' || !item.name) {
          throw new Error('Missing VPS host name in ' + file)
        }
        if (map.has(item.name)) {
          throw new Error('Duplicate VPS config for host: ' + item.name)
        }
        map.set(item.name, vpsConfResolve(item))
      }
    }
    return map
  }

export default nixGen
