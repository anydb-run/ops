import CONF_ET from 'conf/net/easytier.js'
import { HOST_IPV4, HOST_IPV6, HOST_NAME } from 'lib/host/flat.js'
import {
  CFG_CIDR_PREFIX,
  ET_IP,
  etMeshCidr,
  etNodeLi
} from 'lib/net/easytier.js'

// Production defaults sized for 1,000+ node clusters rather than 3-node dev.
export const ANYDB_PROD_EC_K = 12,
  ANYDB_PROD_EC_M = 4,
  ANYDB_PROD_SET_WIDTH = 16,
  ANYDB_DEFAULT_WITNESS_CNT = 5,
  ANYDB_DEFAULT_SEED_MAX = 8,
  ANYDB_MAX_NODE_ENDPOINTS = 8,
  ANYDB_IP_MODE_V4 = 'ipv4',
  ANYDB_IP_MODE_V6 = 'ipv6',
  ANYDB_IP_MODE_DUAL = 'dual'

const PLANE_ORDER = ['control', 'data', 'bulk'],
  PLANE_SET = new Set(PLANE_ORDER),
  NET_CLASS_SET = new Set(['private', 'public']),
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
    const clean = String(ip || '').trim()
    if (!clean) throw new Error('Missing host IP for ' + context)
    if (isEasyTierIp(clean)) {
      throw new Error(
        'EasyTier mesh IP is forbidden in ' + context + ': ' + clean
      )
    }
    return clean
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
    sortedHosts(srv_host_li).slice(0, Math.max(1, seed_max))

export const anydbIpModeResolve = (net_cfg = {}) => {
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
      const key = ep.addr + '|' + ep.net_class + '|' + ep.nic_group
      if (!dedup_map.has(key)) dedup_map.set(key, ep)
    }
    const sorted = Array.from(dedup_map.values()).sort((a, b) => {
      if (a.addr !== b.addr) return a.addr.localeCompare(b.addr)
      if (a.net_class !== b.net_class) {
        return a.net_class.localeCompare(b.net_class)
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
      Number.isInteger(net_cfg?.ec_k) &&
      Number.isInteger(net_cfg?.ec_m) &&
      net_cfg.ec_k >= 1 &&
      net_cfg.ec_m >= 0
    ) {
      return { ec_k: net_cfg.ec_k, ec_m: net_cfg.ec_m }
    }
    const host_cnt = srv_host_li.length,
      drives_per_host = Math.max(1, raw_lv_cnt)
    if (host_cnt >= ANYDB_PROD_SET_WIDTH) {
      return { ec_k: ANYDB_PROD_EC_K, ec_m: ANYDB_PROD_EC_M }
    }
    if (host_cnt >= 8) {
      return { ec_k: 6, ec_m: 2 }
    }
    if (host_cnt >= 3 && (drives_per_host >= 2 || host_cnt >= 6)) {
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
  anydbPeersEnvBuild = (host_li, net_cfg = {}) => {
    const v4_set = new Set(),
      v6_set = new Set()
    for (const h of host_li) {
      if (h[HOST_IPV4]) {
        v4_set.add(assertClusterIp(h[HOST_IPV4], h[HOST_NAME] + ' ipv4'))
      }
      if (h[HOST_IPV6]) {
        v6_set.add(assertClusterIp(h[HOST_IPV6], h[HOST_NAME] + ' ipv6'))
      }
      for (const extra of hostExtraIpLi(h, net_cfg)) {
        if (extra.ip.includes(':')) v6_set.add(extra.ip)
        else v4_set.add(extra.ip)
      }
    }
    const rpc_base = net_cfg.rpc_port,
      port_li = [
        rpc_base,
        rpc_base + 1,
        rpc_base + 2,
        net_cfg.compact_port
      ].filter((p) => Number.isInteger(p) && p > 0)
    return (
      [
        'PEERS_V4="' + Array.from(v4_set).join(' ') + '"',
        'PEERS_V6="' + Array.from(v6_set).join(' ') + '"',
        'PORTS="' + port_li.join(' ') + '"'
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
      seed_lines = [],
      multi_channel =
        opts.multi_channel === true || net_cfg?.multi_channel === true
    for (const srv of seed_li) {
      for (const addr of hostPlaneAddrLi(srv, net_cfg, obj_port, 'bulk')) {
        seed_lines.push('    - ' + addr)
      }
    }
    const extra_lines = []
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
        'endpoint_li:',
        ...endpointNtLines(ep_li, '  ')
      )
    }
    return (
      [
        'node_id: ' + host[HOST_NAME],
        'peer_listen: ' + formatHostPort(primary_ip, net_cfg.compact_port),
        ...extra_lines,
        'worker_core_cnt: 4',
        'consensus:',
        '  seed_li:',
        ...seed_lines
      ].join('\n') + '\n'
    )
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
    const ip_mode = anydbIpModeResolve(net_cfg),
      node_id = idx + 1,
      rpc_base = net_cfg.rpc_port,
      obj_port = rpc_base + 1,
      witness_port = rpc_base + 2,
      self_ch_li = hostChannelLi(host, net_cfg, opts),
      ip = self_ch_li[0].ip,
      multi_channel =
        opts.multi_channel === true || net_cfg?.multi_channel === true,
      pg_listen =
        opts.pg_listen ??
        (ip_mode === ANYDB_IP_MODE_V6 ? '[::]:5432' : '0.0.0.0:5432'),
      s3_listen =
        opts.s3_listen ??
        (ip_mode === ANYDB_IP_MODE_V6 ? '[::]:9010' : '0.0.0.0:9010'),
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
      role_li = ['sql', 'kv', 'obj', 's3']
    if (is_witness) role_li.push('consensus')
    role_li.push('worker', 'cron')
    if (!has_dedicated_compact) role_li.push('compact')

    const nvme_lines = []
    for (let d = 0; d < Math.max(1, raw_lv_cnt); d += 1) {
      const suffix = raw_lv_cnt > 1 ? String(d) : ''
      nvme_lines.push(
        '    -',
        '      path: /dev/anydb/raw' + suffix,
        '      ec_k: ' + ec_k,
        '      ec_m: ' + ec_m
      )
    }
    const node_extra = []
    if (multi_channel) {
      const listen_li = Array.from(
          new Set(self_ch_li.map((ch) => formatHostPort(ch.ip, rpc_base)))
        ),
        ep_li = anydbEndpointLiBuild(host, net_cfg, rpc_base, opts)
      node_extra.push(
        '  peer_listen_li:',
        ...listen_li.map((addr) => '    - ' + addr),
        '  advertise_endpoint_li:',
        ...endpointNtLines(ep_li, '    ')
      )
    }
    if (Number.isInteger(opts.shard_count) && opts.shard_count > 0) {
      node_extra.push('  shard_count: ' + opts.shard_count)
    }
    const kv_peer_lines = [],
      obj_peer_lines = [],
      consensus_peer_lines = []
    for (const h of seed_li) {
      const h_opts = h[HOST_NAME] === host[HOST_NAME] ? opts : {}
      for (const addr of hostPlaneAddrLi(
        h,
        net_cfg,
        rpc_base,
        'data',
        h_opts
      )) {
        kv_peer_lines.push('    - ' + addr)
      }
    }
    for (const h of set_host_li) {
      const h_opts = h[HOST_NAME] === host[HOST_NAME] ? opts : {}
      for (const addr of hostPlaneAddrLi(
        h,
        net_cfg,
        obj_port,
        'bulk',
        h_opts
      )) {
        obj_peer_lines.push('    - ' + addr)
      }
    }
    for (const h of witness_li) {
      const h_id =
          srv_host_li.findIndex((s) => s[HOST_NAME] === h[HOST_NAME]) + 1,
        h_opts = h[HOST_NAME] === host[HOST_NAME] ? opts : {},
        addr_li = hostPlaneAddrLi(h, net_cfg, witness_port, 'control', h_opts)
      if (multi_channel) {
        for (const addr of addr_li) {
          consensus_peer_lines.push('    - ' + h_id + '@' + addr)
        }
      } else {
        consensus_peer_lines.push('    - ' + h_id + '@' + addr_li[0])
      }
    }
    return (
      [
        'node_id: ' + node_id,
        'data_dir: /var/lib/anydb/srv',
        'uds_dir: /run/anydb',
        'admin_uds: /run/anydb/admin.sock',
        'conf_dir: /etc/anydb',
        'admin_listen: 127.0.0.1:9100',
        // Reserve CPU 0 for kernel/NIC softirq, pin worker cores separately.
        'worker_core_cnt: ' + worker_core_cnt,
        'pin_cpu_li: ' + pin_cpu_li,
        'pg:',
        '  enabled: true',
        '  plain_listen: ' + pg_listen,
        'role_li:',
        ...role_li.map((r) => '  - ' + r),
        'node:',
        '  peer_listen: ' + formatHostPort(ip, rpc_base),
        '  s3_listen: ' + s3_listen,
        '  s3_enabled: true',
        '  dns_enabled: false',
        '  mail_enabled: false',
        ...node_extra,
        '  nvme_li:',
        ...nvme_lines,
        '  kv_peer_li:',
        ...kv_peer_lines,
        '  obj_peer_li:',
        ...obj_peer_lines,
        '  consensus_peer_li:',
        ...consensus_peer_lines
      ].join('\n') + '\n'
    )
  }
