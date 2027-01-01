import CONF_ET from 'conf/net/easytier.js'
import { HOST_IPV4, HOST_IPV6, HOST_NAME } from 'lib/host/flat.js'
import { isIPv4, isIPv6 } from 'node:net'
import { posix } from 'node:path'
import {
  CFG_CIDR_PREFIX,
  ET_IP,
  etMeshCidr,
  etNodeLi
} from 'lib/net/easytier.js'
import { hasControlChars } from './anydbMail.js'

// Production defaults sized for 1,000+ node clusters rather than 3-node dev.
export const ANYDB_PROD_EC_K = 12,
  ANYDB_PROD_EC_M = 4,
  ANYDB_PROD_SET_WIDTH = 16,
  ANYDB_DEFAULT_WITNESS_CNT = 5,
  ANYDB_DEFAULT_SEED_MAX = 8,
  ANYDB_MAX_NODE_ENDPOINTS = 8,
  ANYDB_DEFAULT_MAIL_ADMIN_PORT = 9101,
  ANYDB_DEFAULT_MAIL_ADMIN_UDS = '/run/anydb/mail-admin.sock',
  ANYDB_IP_MODE_V4 = 'ipv4',
  ANYDB_IP_MODE_V6 = 'ipv6',
  ANYDB_IP_MODE_DUAL = 'dual',
  ANYDB_TLS_CA_PATH = '/etc/anydb/tls/peer-ca.pem',
  ANYDB_TLS_CERT_PATH = '/etc/anydb/tls/peer.pem',
  ANYDB_TLS_KEY_PATH = '/etc/anydb/tls/peer.key'

// Nix exposes one unnumbered volume or raw0 through raw15 (nix/mod/io.nix).
const MAX_RAW_LV_CNT = 16,
  U32_MAX = 0xffffffff,
  ANYDB_DEFAULT_SRV_ADMIN_PORT = 9100,
  ANYDB_DEFAULT_SRV_ADMIN_UDS = '/run/anydb/admin.sock',
  ANYDB_DEFAULT_S3_PORT = 9010,
  ANYDB_MAIL_NODE_ID_OFFSET = 100000,
  ANYDB_MAIL_HOST_NODE_ID_OFFSET = 200000,
  ANYDB_MAIL_HASH_ID_MIN = 0x10000000,
  ANYDB_MAIL_PEER_PORT_OFFSET = 20,
  UINT_ONLY_RE = /^\d+$/,
  PLANE_ORDER = ['control', 'data', 'bulk'],
  PLANE_SET = new Set(PLANE_ORDER),
  NET_CLASS_SET = new Set(['private', 'public']),
  HOST_NAME_RE =
    /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/,
  ET_NODE_LI = etNodeLi(CONF_ET, []),
  ET_CIDR_LI = (() => {
    const prefix = CONF_ET?.[CFG_CIDR_PREFIX] ?? 16,
      cidr_set = new Set()
    for (const node of ET_NODE_LI) {
      if (node[ET_IP] && !node[ET_IP].includes(':')) {
        cidr_set.add(etMeshCidr(node[ET_IP], prefix))
      }
    }
    return Array.from(cidr_set)
  })(),
  ipv4ToUint32 = (ip) => {
    const parts = ip.split('.')
    if (parts.length !== 4) return null
    let acc = 0
    for (const part of parts) {
      if (!/^\d+$/.test(part)) return null
      const num = Number(part)
      if (num < 0 || num > 255) return null
      acc = ((acc << 8) | num) >>> 0
    }
    return acc
  },
  isEasyTierIp = (ip) => {
    const raw = String(ip || '').trim()
    if (!raw) return false
    const clean =
      raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw
    if (ET_NODE_LI.some((n) => n[ET_IP] === clean)) return true
    const ip_int = ipv4ToUint32(clean)
    if (ip_int === null) return false
    for (const cidr of ET_CIDR_LI) {
      const [base, prefix_str] = cidr.split('/'),
        base_int = ipv4ToUint32(base),
        prefix = Number(prefix_str)
      if (base_int === null || !Number.isInteger(prefix)) continue
      const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0
      if ((ip_int & mask) >>> 0 === (base_int & mask) >>> 0) return true
    }
    return false
  },
  assertClusterIp = (ip, context = 'cluster endpoint') => {
    const raw = String(ip || '').trim()
    if (!raw) throw new Error('Missing host IP for ' + context)
    const clean =
      raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1).trim() : raw
    if (!clean) throw new Error('Missing host IP for ' + context)
    if (isEasyTierIp(clean)) {
      throw new Error(
        'EasyTier mesh IP is forbidden in ' + context + ': ' + clean
      )
    }
    return clean
  },
  assertListenAddr = (value, label) => {
    if (typeof value !== 'string') {
      throw new Error(label + ' must be a string listen address')
    }
    if (!value) throw new Error(label + ' must not be empty')
    // Reject whitespace and NUL instead of silently trimming or splitting.
    if (/[\s\0]/.test(value)) {
      throw new Error(label + ' must not contain whitespace or control chars')
    }
    const ipv6_match = /^\[([^\]]+)\]:([1-9]\d{0,4})$/.exec(value)
    let host, port_str
    if (ipv6_match) {
      host = ipv6_match[1]
      port_str = ipv6_match[2]
      if (!isIPv6(host)) {
        throw new Error(label + ' has an invalid IPv6 host')
      }
    } else {
      const match = /^([^:[\]]+):([1-9]\d{0,4})$/.exec(value)
      if (!match) throw new Error(label + ' must use host:port format')
      host = match[1]
      port_str = match[2]
      // Dotted numeric hosts must be strict IPv4 without leading zeros;
      // other hosts must be a plain hostname such as localhost.
      if (/^[\d.]+$/.test(host)) {
        if (!isIPv4(host)) {
          throw new Error(label + ' has an invalid IPv4 host')
        }
      } else if (!HOST_NAME_RE.test(host)) {
        throw new Error(label + ' has an invalid host name')
      }
    }
    const port = Number(port_str)
    if (port < 1 || port > 65535) {
      throw new Error(label + ' port must be between 1 and 65535')
    }
    return value
  },
  listenAddrResolve = (opts, net_cfg, key, fallback, label = key) => {
    const raw = opts?.[key] !== undefined ? opts[key] : net_cfg?.[key]
    return assertListenAddr(raw !== undefined ? raw : fallback, label)
  },
  valkeyEnabledResolve = (opts = {}, net_cfg = {}) => {
    const enabled =
      opts.valkey_enabled !== undefined
        ? opts.valkey_enabled
        : net_cfg?.valkey_enabled !== undefined
          ? net_cfg.valkey_enabled
          : true
    if (typeof enabled !== 'boolean') {
      throw new Error('valkey_enabled must be a boolean')
    }
    return enabled
  },
  workerEnabledResolve = (opts = {}, net_cfg = {}) => {
    const enabled =
      opts.worker_enabled !== undefined
        ? opts.worker_enabled
        : net_cfg?.worker_enabled !== undefined
          ? net_cfg.worker_enabled
          : false
    if (typeof enabled !== 'boolean') {
      throw new Error('worker_enabled must be a boolean')
    }
    return enabled
  },
  isLoopbackListenAddr = (addr) => {
    const clean = String(addr || '').trim()
    if (clean.startsWith('[')) {
      const end = clean.indexOf(']')
      return end > 0 && clean.slice(1, end) === '::1'
    }
    const colon = clean.lastIndexOf(':')
    const host = colon > 0 ? clean.slice(0, colon) : clean
    return host === '127.0.0.1' || host === 'localhost'
  },
  isPrivateIp = (ip) => {
    const clean = ip.startsWith('[') && ip.endsWith(']') ? ip.slice(1, -1) : ip
    if (clean.includes(':')) {
      const lower = clean.toLowerCase()
      return lower.startsWith('fc') || lower.startsWith('fd') || lower === '::1'
    }
    const v4 = ipv4ToUint32(clean)
    if (v4 === null) return false
    const b0 = (v4 >>> 24) & 255,
      b1 = (v4 >>> 16) & 255
    return (
      b0 === 10 ||
      b0 === 127 ||
      (b0 === 172 && b1 >= 16 && b1 <= 31) ||
      (b0 === 192 && b1 === 168) ||
      (b0 === 100 && b1 >= 64 && b1 <= 127)
    )
  },
  normalizePlanes = (raw_planes) => {
    if (raw_planes === undefined || raw_planes === null) {
      return [...PLANE_ORDER]
    }
    const list = Array.isArray(raw_planes)
      ? raw_planes
      : String(raw_planes)
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
    const out_set = new Set()
    for (const item of list) {
      const key = String(item).trim().toLowerCase()
      if (key === 'all') {
        for (const p of PLANE_ORDER) out_set.add(p)
        continue
      }
      if (!PLANE_SET.has(key)) {
        throw new Error('Invalid endpoint plane: ' + item)
      }
      out_set.add(key)
    }
    if (out_set.size === 0) {
      throw new Error('Endpoint planes must not be empty')
    }
    return PLANE_ORDER.filter((p) => out_set.has(p))
  },
  normalizeNetClass = (raw_class, ip, net_cfg) => {
    if (raw_class !== undefined && raw_class !== null && raw_class !== '') {
      const key = String(raw_class).trim().toLowerCase()
      if (!NET_CLASS_SET.has(key)) {
        throw new Error('Invalid endpoint net_class: ' + raw_class)
      }
      return key
    }
    if (net_cfg?.use_public_ip === false || isPrivateIp(ip)) return 'private'
    return 'public'
  },
  hostExtraIpLi = (host, net_cfg, opts = {}) => {
    const name = host[HOST_NAME],
      from_net = net_cfg?.extra_ip_li?.[name],
      from_opts = Array.isArray(opts?.extra_ip_li)
        ? opts.extra_ip_li
        : opts?.extra_ip_li?.[name],
      raw_li = [
        ...(Array.isArray(from_net) ? from_net : []),
        ...(Array.isArray(from_opts) ? from_opts : [])
      ]
    return raw_li.map((entry, idx) => {
      const is_str = typeof entry === 'string',
        ip = assertClusterIp(
          is_str ? entry : entry?.ip,
          'extra_ip_li (' + name + ')'
        ),
        nic_group =
          !is_str && entry?.nic_group !== undefined ? entry.nic_group : idx + 1,
        weight = !is_str && entry?.weight !== undefined ? entry.weight : 100
      if (!Number.isInteger(nic_group) || nic_group < 0 || nic_group > 255) {
        throw new Error('Invalid nic_group for ' + name + ': ' + nic_group)
      }
      if (!Number.isInteger(weight) || weight < 1 || weight > 65535) {
        throw new Error('Invalid weight for ' + name + ': ' + weight)
      }
      return {
        ip,
        net_class: normalizeNetClass(
          is_str ? undefined : entry?.net_class,
          ip,
          net_cfg
        ),
        planes: normalizePlanes(is_str ? undefined : entry?.planes),
        nic_group,
        weight
      }
    })
  },
  peerOptsFor = (target, self_host, opts = {}) => {
    if (target[HOST_NAME] === self_host[HOST_NAME]) return opts
    if (opts?.extra_ip_li && !Array.isArray(opts.extra_ip_li)) {
      return { extra_ip_li: opts.extra_ip_li }
    }
    return {}
  },
  hostChannelLi = (host, net_cfg = {}, opts = {}) => {
    const ip_mode = anydbIpModeResolve(net_cfg),
      want_v4 = ip_mode === ANYDB_IP_MODE_V4 || ip_mode === ANYDB_IP_MODE_DUAL,
      want_v6 = ip_mode === ANYDB_IP_MODE_V6 || ip_mode === ANYDB_IP_MODE_DUAL,
      cand_li = []
    if (want_v4 && host[HOST_IPV4]) {
      const ip = assertClusterIp(host[HOST_IPV4], host[HOST_NAME] + ' ipv4')
      cand_li.push({
        ip,
        net_class: normalizeNetClass(undefined, ip, net_cfg),
        planes: [...PLANE_ORDER],
        nic_group: 0,
        weight: 100
      })
    }
    if (want_v6 && host[HOST_IPV6]) {
      const ip = assertClusterIp(host[HOST_IPV6], host[HOST_NAME] + ' ipv6')
      cand_li.push({
        ip,
        net_class: normalizeNetClass(undefined, ip, net_cfg),
        planes: [...PLANE_ORDER],
        nic_group: 0,
        weight: 100
      })
    }
    for (const extra of hostExtraIpLi(host, net_cfg, opts)) {
      const is_v6 = extra.ip.includes(':')
      if ((is_v6 && want_v6) || (!is_v6 && want_v4)) {
        cand_li.push(extra)
      }
    }
    if (cand_li.length === 0) {
      throw new Error(
        'Missing ' + ip_mode + ' cluster IP for host: ' + host[HOST_NAME]
      )
    }
    return cand_li
  },
  sortedHosts = (host_li) =>
    [...host_li].sort((a, b) => a[HOST_NAME].localeCompare(b[HOST_NAME])),
  anydbSeedHostLi = (srv_host_li, seed_max = ANYDB_DEFAULT_SEED_MAX) =>
    sortedHosts(srv_host_li).slice(0, Math.max(1, seed_max)),
  hostPlaneAddrLi = (host, net_cfg, port, plane, opts = {}) => {
    const ch_li = hostChannelLi(host, net_cfg, opts),
      matched = ch_li.filter((ch) => ch.planes.includes(plane)),
      source = matched.length > 0 ? matched : ch_li,
      addr_set = new Set()
    for (const ch of source) {
      addr_set.add(formatHostPort(ch.ip, port))
    }
    return Array.from(addr_set)
  },
  endpointNtLines = (ep_li, indent = '  ') => {
    const lines = []
    for (const ep of ep_li) {
      lines.push(
        indent + '-',
        indent + '  addr: ' + ep.addr,
        indent + '  net_class: ' + ep.net_class,
        indent + '  planes:',
        ...ep.planes.map((p) => indent + '    - ' + p),
        indent + '  nic_group: ' + ep.nic_group,
        indent + '  weight: ' + ep.weight
      )
    }
    return lines
  },
  cleanTlsPath = (raw, label, fallback) => {
    const val = raw === undefined ? fallback : raw
    if (
      typeof val !== 'string' ||
      !val.startsWith('/') ||
      /[\r\n\0]/.test(val)
    ) {
      throw new Error('tls.' + label + ' must be an absolute path')
    }
    const clean = val.trim()
    if (!clean) throw new Error('tls.' + label + ' must not be empty')
    return clean
  },
  peerMtlsSectionLines = (host_li, net_cfg = {}, opts = {}) => {
    if (!anydbClusterNeedsMtls(host_li, net_cfg, opts)) return []
    const src =
        opts?.peer_mtls && typeof opts.peer_mtls === 'object'
          ? opts.peer_mtls
          : net_cfg?.peer_mtls && typeof net_cfg.peer_mtls === 'object'
            ? net_cfg.peer_mtls
            : {},
      ca = cleanTlsPath(src.peer_ca_cert, 'peer_ca_cert', ANYDB_TLS_CA_PATH),
      cert = cleanTlsPath(src.peer_cert, 'peer_cert', ANYDB_TLS_CERT_PATH),
      key = cleanTlsPath(src.peer_key, 'peer_key', ANYDB_TLS_KEY_PATH)
    return [
      'tls:',
      '  peer_ca_cert: ' + ca,
      '  peer_cert: ' + cert,
      '  peer_key: ' + key
    ]
  },
  assertPositiveU32NodeId = (raw, label = 'mail node_id') => {
    let val
    if (typeof raw === 'number') {
      if (!Number.isSafeInteger(raw) || raw < 1 || raw > U32_MAX) {
        throw new Error('Invalid ' + label + ': expected positive u32 integer')
      }
      val = raw
    } else if (typeof raw === 'string') {
      if (!UINT_ONLY_RE.test(raw)) {
        throw new Error(
          'Invalid ' + label + ': expected positive u32 decimal integer'
        )
      }
      val = Number(raw)
      if (!Number.isSafeInteger(val) || val < 1 || val > U32_MAX) {
        throw new Error('Invalid ' + label + ': expected positive u32 integer')
      }
    } else {
      throw new Error('Invalid ' + label + ': expected positive u32 integer')
    }
    if ((val & 0xff) === 0) {
      throw new Error(
        'Invalid ' +
          label +
          ': node-id ' +
          val +
          ' must leave a non-zero 255 pid projection (low 8 bits non-zero)'
      )
    }
    return val
  },
  indexedMailNodeId = (offset, idx) => {
    const base = offset + 1,
      first_mult = Math.ceil(base / 256) * 256,
      head_cnt = first_mult - base
    if (idx < head_cnt) return base + idx
    const rem = idx - head_cnt
    return first_mult + Math.floor(rem / 255) * 256 + 1 + (rem % 255)
  },
  fnv1a32 = (text) => {
    let hash = 0x811c9dc5
    for (let i = 0; i < text.length; ++i) {
      hash ^= text.charCodeAt(i)
      hash = Math.imul(hash, 0x01000193)
    }
    return hash >>> 0
  },
  mailNodeIdResolve = (host, srv_host_li = [], opts = {}) => {
    if (opts.node_id !== undefined && opts.node_id !== null) {
      return assertPositiveU32NodeId(opts.node_id, 'mail node_id')
    }
    if (opts.host_index !== undefined && opts.host_index !== null) {
      if (!Number.isSafeInteger(opts.host_index) || opts.host_index < 0) {
        throw new Error('Invalid mail host_index')
      }
      const id = indexedMailNodeId(ANYDB_MAIL_NODE_ID_OFFSET, opts.host_index)
      if (id > U32_MAX) {
        throw new Error('Invalid mail host_index')
      }
      return assertPositiveU32NodeId(id, 'mail node_id')
    }
    const name = host[HOST_NAME],
      srv_idx = srv_host_li.findIndex((h) => h[HOST_NAME] === name)
    if (srv_idx >= 0) {
      const id = indexedMailNodeId(ANYDB_MAIL_NODE_ID_OFFSET, srv_idx)
      if (id >= ANYDB_MAIL_HOST_NODE_ID_OFFSET) {
        throw new Error('Too many server hosts for mail node_id range')
      }
      return assertPositiveU32NodeId(id, 'mail node_id')
    }
    if (Array.isArray(opts.host_li)) {
      const host_idx = opts.host_li.findIndex((h) => h[HOST_NAME] === name)
      if (host_idx >= 0) {
        const id = indexedMailNodeId(ANYDB_MAIL_HOST_NODE_ID_OFFSET, host_idx)
        if (id >= ANYDB_MAIL_HASH_ID_MIN) {
          throw new Error('Too many hosts for mail node_id range')
        }
        return assertPositiveU32NodeId(id, 'mail node_id')
      }
    }
    const span = U32_MAX - ANYDB_MAIL_HASH_ID_MIN + 1
    let id = ANYDB_MAIL_HASH_ID_MIN + (fnv1a32(name) % span)
    if ((id & 0xff) === 0) {
      id = (id | 1) >>> 0
    }
    return assertPositiveU32NodeId(id, 'mail node_id')
  },
  listenAddrPort = (addr, label) => {
    const clean = assertListenAddr(addr, label),
      colon = clean.lastIndexOf(':')
    return Number(clean.slice(colon + 1))
  },
  assertAbsPath = (raw, label) => {
    if (
      typeof raw !== 'string' ||
      !raw.startsWith('/') ||
      /\s/.test(raw) ||
      hasControlChars(raw)
    ) {
      throw new Error('Invalid ' + label + ': must be an absolute path')
    }
    return raw
  },
  mailPeerReservedPorts = (net_cfg, admin_port, colocated) => {
    const reserved = new Set([admin_port])
    if (!colocated) return reserved
    reserved.add(ANYDB_DEFAULT_SRV_ADMIN_PORT)
    reserved.add(ANYDB_DEFAULT_S3_PORT)
    if (Number.isInteger(net_cfg?.rpc_port)) {
      reserved.add(net_cfg.rpc_port)
      reserved.add(net_cfg.rpc_port + 1)
      reserved.add(net_cfg.rpc_port + 2)
    }
    if (Number.isInteger(net_cfg?.compact_port)) {
      reserved.add(net_cfg.compact_port)
    }
    return reserved
  },
  hasPeerBlockConflict = (port, reserved) =>
    reserved.has(port) || reserved.has(port + 1) || reserved.has(port + 2),
  pickMailPeerPort = (net_cfg, reserved, explicit_port) => {
    if (explicit_port !== undefined && explicit_port !== null) {
      if (
        !Number.isInteger(explicit_port) ||
        explicit_port < 1 ||
        explicit_port > 65533
      ) {
        throw new Error('Invalid mail_peer_port: expected 1..65533')
      }
      if (hasPeerBlockConflict(explicit_port, reserved)) {
        throw new Error(
          'mail_peer_port ' +
            explicit_port +
            ' conflicts with co-located listener ports'
        )
      }
      return explicit_port
    }
    const preferred = Number.isInteger(net_cfg?.rpc_port)
      ? net_cfg.rpc_port + ANYDB_MAIL_PEER_PORT_OFFSET
      : 9020
    if (
      preferred >= 1 &&
      preferred <= 65533 &&
      !hasPeerBlockConflict(preferred, reserved)
    ) {
      return preferred
    }
    for (let cand = Math.max(1024, preferred + 3); cand <= 65533; ++cand) {
      if (!hasPeerBlockConflict(cand, reserved)) return cand
    }
    for (let cand = 1024; cand < preferred && cand <= 65533; ++cand) {
      if (!hasPeerBlockConflict(cand, reserved)) return cand
    }
    throw new Error('No free peer_listen port available for mail node.nt')
  }

export const anydbClusterNeedsMtls = (host_li, net_cfg = {}, opts = {}) => {
    if (opts?.peer_mtls === false || net_cfg?.peer_mtls === false) return false
    if (opts?.peer_mtls || net_cfg?.peer_mtls) return true
    if (net_cfg?.use_public_ip === true) return true
    for (const h of host_li) {
      if (
        hostChannelLi(h, net_cfg, opts).some((ch) => ch.net_class === 'public')
      ) {
        return true
      }
    }
    return false
  },
  anydbIpModeResolve = (net_cfg = {}) => {
    const mode = net_cfg?.ip_mode || ANYDB_IP_MODE_V4
    if (
      mode !== ANYDB_IP_MODE_V4 &&
      mode !== ANYDB_IP_MODE_V6 &&
      mode !== ANYDB_IP_MODE_DUAL
    ) {
      throw new Error('Invalid ANYDB_NET.ip_mode: ' + String(mode))
    }
    return mode
  },
  formatHostPort = (ip, port) => {
    const raw = String(ip || '').trim()
    if (!raw) throw new Error('Missing host IP for endpoint')
    const bracketed =
      raw.includes(':') && !raw.startsWith('[') ? '[' + raw + ']' : raw
    return bracketed + ':' + port
  },
  anydbEndpointLiBuild = (host, net_cfg = {}, port, opts = {}) => {
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error('Invalid endpoint port: ' + String(port))
    }
    const raw_li = hostChannelLi(host, net_cfg, opts).map((ch) => ({
        addr: formatHostPort(ch.ip, port),
        net_class: ch.net_class,
        planes: ch.planes,
        nic_group: ch.nic_group,
        weight: ch.weight
      })),
      dedup_map = new Map()
    for (const ep of raw_li) {
      if (!dedup_map.has(ep.addr)) dedup_map.set(ep.addr, ep)
    }
    const sorted = Array.from(dedup_map.values()).sort((a, b) => {
      if (a.addr !== b.addr) return a.addr < b.addr ? -1 : 1
      if (a.net_class !== b.net_class) {
        return a.net_class < b.net_class ? -1 : 1
      }
      return a.nic_group - b.nic_group
    })
    if (sorted.length > ANYDB_MAX_NODE_ENDPOINTS) {
      throw new Error(
        'Too many cluster endpoints for ' +
          host[HOST_NAME] +
          ': ' +
          sorted.length +
          ' > ' +
          ANYDB_MAX_NODE_ENDPOINTS
      )
    }
    return sorted
  },
  anydbEcProfileResolve = (srv_host_li, raw_lv_cnt = 1, net_cfg = {}) => {
    if (
      !Number.isInteger(raw_lv_cnt) ||
      raw_lv_cnt < 1 ||
      raw_lv_cnt > MAX_RAW_LV_CNT
    ) {
      throw new Error(
        'Invalid AnyDB server RAW_LV_CNT: expected 1 through ' + MAX_RAW_LV_CNT
      )
    }
    if (
      Number.isInteger(net_cfg?.ec_k) &&
      Number.isInteger(net_cfg?.ec_m) &&
      net_cfg.ec_k >= 1 &&
      net_cfg.ec_m >= 0
    ) {
      return { ec_k: net_cfg.ec_k, ec_m: net_cfg.ec_m }
    }
    const host_cnt = srv_host_li.length
    if (host_cnt >= ANYDB_PROD_SET_WIDTH) {
      return { ec_k: ANYDB_PROD_EC_K, ec_m: ANYDB_PROD_EC_M }
    }
    if (host_cnt >= 8) {
      return { ec_k: 6, ec_m: 2 }
    }
    if (host_cnt >= 3 && (raw_lv_cnt >= 2 || host_cnt >= 6)) {
      // 4+2 keeps 1.50x space overhead instead of 3+3's 2.00x.
      return { ec_k: 4, ec_m: 2 }
    }
    if (host_cnt === 3) {
      return { ec_k: 2, ec_m: 1 }
    }
    if (host_cnt === 2) {
      return { ec_k: 1, ec_m: 1 }
    }
    return { ec_k: 1, ec_m: 0 }
  },
  anydbWitnessHostLi = (
    srv_host_li,
    witness_cnt = ANYDB_DEFAULT_WITNESS_CNT
  ) => {
    const sorted = sortedHosts(srv_host_li)
    if (sorted.length < 3) return sorted
    let cap = sorted.length < 5 ? 3 : Math.min(witness_cnt, sorted.length)
    if (cap % 2 === 0) cap -= 1
    return sorted.slice(0, Math.max(3, cap))
  },
  anydbErasureSetHosts = (
    host,
    srv_host_li,
    set_width = ANYDB_PROD_SET_WIDTH
  ) => {
    const sorted = sortedHosts(srv_host_li),
      width = Math.max(1, set_width)
    if (sorted.length <= width) return sorted
    const idx = sorted.findIndex((h) => h[HOST_NAME] === host[HOST_NAME])
    if (idx < 0) return sorted.slice(0, width)
    const start = Math.floor(idx / width) * width
    return sorted.slice(start, start + width)
  },
  anydbPeersEnvBuild = (host_li, net_cfg = {}, opts = {}) => {
    const v4_set = new Set(),
      v6_set = new Set()
    for (const h of host_li) {
      if (h[HOST_IPV4]) {
        v4_set.add(assertClusterIp(h[HOST_IPV4], h[HOST_NAME] + ' ipv4'))
      }
      if (h[HOST_IPV6]) {
        v6_set.add(assertClusterIp(h[HOST_IPV6], h[HOST_NAME] + ' ipv6'))
      }
      for (const extra of hostExtraIpLi(h, net_cfg, opts)) {
        if (extra.ip.includes(':')) v6_set.add(extra.ip)
        else v4_set.add(extra.ip)
      }
    }
    const rpc_base = net_cfg.rpc_port,
      port_set = new Set(
        [rpc_base, rpc_base + 1, rpc_base + 2, net_cfg.compact_port].filter(
          (p) => Number.isInteger(p) && p > 0
        )
      ),
      pushNonLoopbackPort = (raw, label) => {
        if (raw === undefined) return
        const clean = assertListenAddr(raw, label)
        if (!isLoopbackListenAddr(clean)) {
          port_set.add(listenAddrPort(clean, label))
        }
      }
    if (valkeyEnabledResolve(opts, net_cfg)) {
      const vk_plain =
          opts.valkey_listen !== undefined
            ? opts.valkey_listen
            : net_cfg?.valkey_listen,
        vk_tls =
          opts.valkey_tls_listen !== undefined
            ? opts.valkey_tls_listen
            : net_cfg?.valkey_tls_listen
      pushNonLoopbackPort(vk_plain, 'valkey_listen')
      pushNonLoopbackPort(vk_tls, 'valkey_tls_listen')
    }
    if (workerEnabledResolve(opts, net_cfg)) {
      const worker_listen =
        opts.worker_http_listen !== undefined
          ? opts.worker_http_listen
          : net_cfg?.worker_http_listen
      pushNonLoopbackPort(worker_listen, 'worker_http_listen')
    }
    const extra_ports =
      opts.peer_port_li !== undefined
        ? opts.peer_port_li
        : net_cfg?.peer_port_li
    if (extra_ports !== undefined) {
      if (!Array.isArray(extra_ports)) {
        throw new Error('peer_port_li must be an array of TCP/UDP ports')
      }
      for (const p of extra_ports) {
        if (!Number.isInteger(p) || p < 1 || p > 65535) {
          throw new Error('Invalid peer_port_li port: ' + String(p))
        }
        port_set.add(p)
      }
    }
    return (
      [
        'PEERS_V4="' + Array.from(v4_set).join(' ') + '"',
        'PEERS_V6="' + Array.from(v6_set).join(' ') + '"',
        'PORTS="' + Array.from(port_set).join(' ') + '"'
      ].join('\n') + '\n'
    )
  },
  anydbNodeNtBuild = (host, srv_host_li, net_cfg, opts = {}) => {
    if (!srv_host_li.length) {
      throw new Error('Missing AnyDB server host for node.nt')
    }
    anydbIpModeResolve(net_cfg)
    const obj_port = net_cfg.rpc_port + 1,
      self_ch_li = hostChannelLi(host, net_cfg, opts),
      primary_ip = self_ch_li[0].ip,
      seed_li = anydbSeedHostLi(srv_host_li, ANYDB_DEFAULT_SEED_MAX),
      obj_peer_lines = [],
      multi_channel =
        opts.multi_channel === true || net_cfg?.multi_channel === true
    for (const srv of seed_li) {
      for (const addr of hostPlaneAddrLi(
        srv,
        net_cfg,
        obj_port,
        'bulk',
        peerOptsFor(srv, host, opts)
      )) {
        obj_peer_lines.push('  - ' + addr)
      }
    }
    const extra_lines = [],
      tls_lines = peerMtlsSectionLines([host, ...srv_host_li], net_cfg, opts)
    if (multi_channel) {
      const listen_li = Array.from(
          new Set(
            self_ch_li.map((ch) => formatHostPort(ch.ip, net_cfg.compact_port))
          )
        ),
        ep_li = anydbEndpointLiBuild(host, net_cfg, net_cfg.compact_port, opts)
      extra_lines.push(
        'peer_listen_li:',
        ...listen_li.map((addr) => '  - ' + addr),
        'advertise_endpoint_li:',
        ...endpointNtLines(ep_li, '  ')
      )
    }
    return (
      [
        'node_id: ' + host[HOST_NAME],
        'peer_listen: ' + formatHostPort(primary_ip, net_cfg.compact_port),
        ...extra_lines,
        ...tls_lines,
        'worker_core_cnt: 4',
        'obj_peer_li:',
        ...obj_peer_lines
      ].join('\n') + '\n'
    )
  },
  anydbMailNodeNtBuild = (host, srv_host_li = [], net_cfg = {}, opts = {}) => {
    if (!host?.[HOST_NAME]) {
      throw new Error('Missing AnyDB mail host for node.nt')
    }
    const ip_mode = anydbIpModeResolve(net_cfg),
      colocated =
        opts.colocated !== undefined
          ? Boolean(opts.colocated)
          : srv_host_li.some((h) => h[HOST_NAME] === host[HOST_NAME]),
      node_id = mailNodeIdResolve(host, srv_host_li, opts),
      admin_uds = posix.normalize(
        assertAbsPath(
          opts.admin_uds ??
            net_cfg?.mail_admin_uds ??
            ANYDB_DEFAULT_MAIL_ADMIN_UDS,
          'mail admin_uds'
        )
      )
    if (
      colocated &&
      admin_uds === posix.normalize(ANYDB_DEFAULT_SRV_ADMIN_UDS)
    ) {
      throw new Error(
        'mail admin_uds conflicts with co-located anydbd admin_uds'
      )
    }
    const default_admin_port =
        opts.mail_admin_port ??
        net_cfg?.mail_admin_port ??
        ANYDB_DEFAULT_MAIL_ADMIN_PORT,
      admin_listen = assertListenAddr(
        opts.admin_listen ??
          formatHostPort(
            ip_mode === ANYDB_IP_MODE_V6 || ip_mode === ANYDB_IP_MODE_DUAL
              ? '::1'
              : '127.0.0.1',
            default_admin_port
          ),
        'mail admin_listen'
      ),
      admin_port = listenAddrPort(admin_listen, 'mail admin_listen'),
      reserved = mailPeerReservedPorts(net_cfg, admin_port, colocated)
    if (colocated) {
      const srv_reserved = mailPeerReservedPorts(net_cfg, -1, true)
      if (srv_reserved.has(admin_port)) {
        throw new Error(
          'mail admin_listen port ' +
            admin_port +
            ' conflicts with co-located listener ports'
        )
      }
    }
    let peer_listen, mail_peer_port
    if (opts.peer_listen !== undefined && opts.peer_listen !== null) {
      peer_listen = assertListenAddr(opts.peer_listen, 'mail peer_listen')
      mail_peer_port = listenAddrPort(peer_listen, 'mail peer_listen')
      if (mail_peer_port > 65533) {
        throw new Error('mail peer_listen port must be between 1 and 65533')
      }
      if (hasPeerBlockConflict(mail_peer_port, reserved)) {
        throw new Error(
          'mail peer_listen port ' +
            mail_peer_port +
            ' conflicts with co-located listener ports'
        )
      }
    } else {
      const self_ch_li = hostChannelLi(host, net_cfg, opts),
        primary_ip = self_ch_li[0].ip
      mail_peer_port = pickMailPeerPort(
        net_cfg,
        reserved,
        opts.mail_peer_port ?? net_cfg?.mail_peer_port
      )
      peer_listen = formatHostPort(primary_ip, mail_peer_port)
    }
    const worker_core_cnt =
      opts.worker_core_cnt === undefined ? 4 : opts.worker_core_cnt
    if (!Number.isInteger(worker_core_cnt) || worker_core_cnt < 1) {
      throw new Error('Invalid mail worker_core_cnt: expected positive integer')
    }
    const extra_lines = [],
      multi_channel =
        opts.multi_channel === true || net_cfg?.multi_channel === true
    if (multi_channel) {
      const self_ch_li = hostChannelLi(host, net_cfg, opts),
        listen_li = Array.from(
          new Set(self_ch_li.map((ch) => formatHostPort(ch.ip, mail_peer_port)))
        ),
        ep_li = anydbEndpointLiBuild(host, net_cfg, mail_peer_port, opts)
      extra_lines.push(
        'peer_listen_li:',
        ...listen_li.map((addr) => '  - ' + addr),
        'advertise_endpoint_li:',
        ...endpointNtLines(ep_li, '  ')
      )
    }
    const tls_lines = peerMtlsSectionLines(
        [host, ...srv_host_li],
        net_cfg,
        opts
      ),
      lines = [
        'node_id: ' + node_id,
        'data_dir: /var/lib/anydb/mail',
        'admin_uds: ' + admin_uds,
        'admin_listen: ' + admin_listen,
        'peer_listen: ' + peer_listen,
        ...extra_lines,
        ...tls_lines,
        'worker_core_cnt: ' + worker_core_cnt
      ]
    if (srv_host_li.length > 0) {
      if (
        !Number.isInteger(net_cfg?.rpc_port) ||
        net_cfg.rpc_port < 1 ||
        net_cfg.rpc_port > 65533
      ) {
        throw new Error('Invalid rpc_port for mail node.nt')
      }
      const seed_li = anydbSeedHostLi(srv_host_li, ANYDB_DEFAULT_SEED_MAX),
        rpc_base = net_cfg.rpc_port,
        obj_port = rpc_base + 1,
        kv_peer_lines = [],
        obj_peer_lines = []
      for (const srv of seed_li) {
        const srv_opts = peerOptsFor(srv, host, opts)
        for (const addr of hostPlaneAddrLi(
          srv,
          net_cfg,
          rpc_base,
          'data',
          srv_opts
        )) {
          kv_peer_lines.push('  - ' + addr)
        }
        for (const addr of hostPlaneAddrLi(
          srv,
          net_cfg,
          obj_port,
          'bulk',
          srv_opts
        )) {
          obj_peer_lines.push('  - ' + addr)
        }
      }
      lines.push(
        'kv_peer_li:',
        ...kv_peer_lines,
        'obj_peer_li:',
        ...obj_peer_lines
      )
    }
    return lines.join('\n') + '\n'
  },
  anydbCompactNtBuild = (host, srv_host_li, _net_cfg) => {
    if (!host?.[HOST_NAME] || !srv_host_li.length) {
      throw new Error('Missing AnyDB server host for compact.nt')
    }
    return (
      [
        'enabled: true',
        'work_dir: /var/lib/anydb/compact',
        'poll_ms: 500',
        'heartbeat_ms: 2000',
        'lease_timeout_ms: 10000',
        'gc_grace_ms: 60000',
        'max_job_cnt: 4',
        'bottommost_level: 6'
      ].join('\n') + '\n'
    )
  },
  anydbSrvNtBuild = (host, srv_host_li, net_cfg, raw_lv_cnt = 2, opts = {}) => {
    const idx = srv_host_li.findIndex((h) => h[HOST_NAME] === host[HOST_NAME])
    if (idx < 0) {
      throw new Error(
        'Server host missing from srv_host_li: ' + host[HOST_NAME]
      )
    }
    if (
      new Set(srv_host_li.map((h) => h[HOST_NAME])).size !== srv_host_li.length
    ) {
      throw new Error('Duplicate server name in srv_host_li')
    }
    if (
      !Number.isInteger(net_cfg.rpc_port) ||
      net_cfg.rpc_port < 1 ||
      net_cfg.rpc_port > 65533
    ) {
      throw new Error('Invalid rpc_port for the three server planes')
    }
    const ip_mode = anydbIpModeResolve(net_cfg),
      prefer_v6 =
        ip_mode === ANYDB_IP_MODE_V6 || ip_mode === ANYDB_IP_MODE_DUAL,
      multi_channel =
        opts.multi_channel === true || net_cfg?.multi_channel === true,
      node_id = idx + 1,
      rpc_base = net_cfg.rpc_port,
      obj_port = rpc_base + 1,
      witness_port = rpc_base + 2,
      self_ch_li = hostChannelLi(host, net_cfg, opts),
      ip = self_ch_li[0].ip,
      admin_listen = listenAddrResolve(
        opts,
        net_cfg,
        'admin_listen',
        prefer_v6 ? '[::1]:9100' : '127.0.0.1:9100'
      ),
      pg_listen = listenAddrResolve(
        opts,
        net_cfg,
        'pg_listen',
        prefer_v6 ? '[::]:5432' : '0.0.0.0:5432'
      ),
      s3_listen = listenAddrResolve(
        opts,
        net_cfg,
        's3_listen',
        prefer_v6 ? '[::]:9010' : '0.0.0.0:9010'
      ),
      valkey_enabled = valkeyEnabledResolve(opts, net_cfg),
      valkey_listen = listenAddrResolve(
        opts,
        net_cfg,
        'valkey_listen',
        prefer_v6 ? '[::1]:6379' : '127.0.0.1:6379'
      ),
      // tls_listen only applies with matching node TLS certs and an allow or
      // require TLS mode; cert paths are not synthesized here.
      valkey_tls_listen_raw =
        opts.valkey_tls_listen !== undefined
          ? opts.valkey_tls_listen
          : net_cfg?.valkey_tls_listen,
      valkey_tls_listen =
        valkey_tls_listen_raw === undefined
          ? undefined
          : assertListenAddr(valkey_tls_listen_raw, 'valkey_tls_listen'),
      valkey_lines = [
        'enabled: ' + valkey_enabled,
        'plain_listen: ' + valkey_listen,
        ...(valkey_tls_listen === undefined
          ? []
          : ['tls_listen: ' + valkey_tls_listen])
      ],
      { ec_k, ec_m } = anydbEcProfileResolve(srv_host_li, raw_lv_cnt, net_cfg),
      witness_li = anydbWitnessHostLi(
        srv_host_li,
        opts.witness_cnt ?? ANYDB_DEFAULT_WITNESS_CNT
      ),
      is_witness = witness_li.some((h) => h[HOST_NAME] === host[HOST_NAME]),
      seed_li = anydbSeedHostLi(
        srv_host_li,
        opts.seed_max ?? ANYDB_DEFAULT_SEED_MAX
      ),
      set_host_li = anydbErasureSetHosts(
        host,
        srv_host_li,
        opts.set_width ?? ANYDB_PROD_SET_WIDTH
      ),
      has_dedicated_compact = opts.has_dedicated_compact === true,
      worker_enabled = workerEnabledResolve(opts, net_cfg),
      worker_http_listen_raw =
        opts.worker_http_listen !== undefined
          ? opts.worker_http_listen
          : net_cfg?.worker_http_listen,
      worker_http_listen =
        worker_http_listen_raw === undefined
          ? undefined
          : assertListenAddr(worker_http_listen_raw, 'worker_http_listen'),
      worker_lines = [
        'enabled: ' + worker_enabled,
        ...(worker_http_listen === undefined
          ? []
          : ['listen: ' + worker_http_listen])
      ],
      vcpu_cnt =
        Number.isInteger(opts.vcpu_cnt) && opts.vcpu_cnt > 0
          ? opts.vcpu_cnt
          : 8,
      worker_core_cnt = opts.worker_core_cnt ?? Math.max(1, vcpu_cnt - 2),
      pin_cpu_li =
        opts.pin_cpu_li ??
        Array.from({ length: Math.max(1, vcpu_cnt - 1) }, (_, i) => i + 1).join(
          ','
        ),
      node_key = opts.node_key ?? net_cfg.node_key,
      keyspace_prefix = opts.keyspace_prefix ?? net_cfg.keyspace_prefix,
      node_extra = [],
      consensus_lines = [],
      nvme_lines = []
    if (node_key !== undefined) {
      if (
        typeof node_key !== 'string' ||
        !node_key.startsWith('/') ||
        /[\r\n\0]/.test(node_key)
      ) {
        throw new Error('node_key must be an absolute path')
      }
      node_extra.push('node_key: ' + node_key)
    }
    if (keyspace_prefix !== undefined) {
      if (
        typeof keyspace_prefix !== 'string' ||
        !keyspace_prefix.trim() ||
        /[\r\n\0]/.test(keyspace_prefix)
      ) {
        throw new Error(
          'keyspace_prefix must be a non-empty single-line string'
        )
      }
      node_extra.push('keyspace_prefix: ' + keyspace_prefix)
    }
    for (const key of [
      'cluster_id',
      'shard_count',
      'lease_ttl_ms',
      'heartbeat_ms'
    ]) {
      // Witnesses (consensus voters) must carry a non-zero cluster_id, so a
      // witness that omits it falls back to 1 while non-voters stay omitted.
      const raw = opts[key] === undefined ? net_cfg[key] : opts[key],
        value =
          key === 'cluster_id' && raw === undefined && is_witness ? 1 : raw
      if (value === undefined) continue
      if (
        !Number.isSafeInteger(value) ||
        value < 1 ||
        (key === 'shard_count' && value > 0xffffffff)
      ) {
        throw new Error('Invalid consensus.' + key)
      }
      consensus_lines.push('  ' + key + ': ' + value)
    }
    for (let d = 0; d < raw_lv_cnt; ++d) {
      const suffix = raw_lv_cnt > 1 ? String(d) : ''
      nvme_lines.push(
        '  -',
        '    path: /dev/anydb/raw' + suffix,
        '    ec_k: ' + ec_k,
        '    ec_m: ' + ec_m
      )
    }
    const kv_peer_lines = [],
      obj_peer_lines = [],
      consensus_peer_lines = []
    for (const h of seed_li) {
      const h_opts = peerOptsFor(h, host, opts)
      for (const addr of hostPlaneAddrLi(
        h,
        net_cfg,
        rpc_base,
        'data',
        h_opts
      )) {
        kv_peer_lines.push('  - ' + addr)
      }
    }
    for (const h of set_host_li) {
      const h_opts = peerOptsFor(h, host, opts)
      for (const addr of hostPlaneAddrLi(
        h,
        net_cfg,
        obj_port,
        'bulk',
        h_opts
      )) {
        obj_peer_lines.push('  - ' + addr)
      }
    }
    for (const h of witness_li) {
      const h_id =
          srv_host_li.findIndex((s) => s[HOST_NAME] === h[HOST_NAME]) + 1,
        h_opts = peerOptsFor(h, host, opts)
      for (const addr of hostPlaneAddrLi(
        h,
        net_cfg,
        witness_port,
        'control',
        h_opts
      )) {
        consensus_peer_lines.push('    - ' + h_id + '@' + addr)
      }
    }
    const peer_extra = [],
      tls_lines = peerMtlsSectionLines(srv_host_li, net_cfg, opts)
    if (multi_channel) {
      const listen_li = Array.from(
          new Set(self_ch_li.map((ch) => formatHostPort(ch.ip, rpc_base)))
        ),
        ep_li = anydbEndpointLiBuild(host, net_cfg, rpc_base, opts)
      peer_extra.push(
        'peer_listen_li:',
        ...listen_li.map((addr) => '  - ' + addr),
        'advertise_endpoint_li:',
        ...endpointNtLines(ep_li, '  ')
      )
    }
    const node_nt = [
      'node_id: ' + node_id,
      'data_dir: /var/lib/anydb/srv',
      'uds_dir: /run/anydb',
      'admin_uds: /run/anydb/admin.sock',
      'admin_listen: ' + admin_listen,
      ...node_extra,
      // Reserve CPU 0 for kernel/NIC softirq, pin worker cores separately.
      'worker_core_cnt: ' + worker_core_cnt,
      'pin_cpu_li: ' + pin_cpu_li,
      'peer_listen: ' + formatHostPort(ip, rpc_base),
      ...peer_extra,
      ...tls_lines,
      'kv_enabled: true',
      // Non-voters still need the witness endpoints.
      'consensus_enabled: ' + is_witness,
      'kv_peer_li:',
      ...kv_peer_lines,
      'obj_peer_li:',
      ...obj_peer_lines,
      'consensus:',
      ...consensus_lines,
      '  consensus_peer_li:',
      ...consensus_peer_lines
    ].join('\n')
    return [
      ['node.nt', node_nt + '\n'],
      ['obj.nt', 'enabled: true\nnvme_li:\n' + nvme_lines.join('\n') + '\n'],
      ['pg.nt', 'enabled: true\nplain_listen: ' + pg_listen + '\n'],
      ['s3.nt', 'enabled: true\nlisten: ' + s3_listen + '\n'],
      ['worker.nt', worker_lines.join('\n') + '\n'],
      ['cron.nt', 'enabled: true\n'],
      ['compact.nt', 'enabled: ' + !has_dedicated_compact + '\n'],
      ['valkey.nt', valkey_lines.join('\n') + '\n']
    ]
  }
