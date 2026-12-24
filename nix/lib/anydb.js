import { HOST_IPV4, HOST_IPV6, HOST_NAME } from 'lib/host/flat.js'

// Production defaults sized for 1,000+ node clusters rather than 3-node dev.
export const ANYDB_PROD_EC_K = 12,
  ANYDB_PROD_EC_M = 4,
  ANYDB_PROD_SET_WIDTH = 16,
  ANYDB_DEFAULT_WITNESS_CNT = 5,
  ANYDB_DEFAULT_SEED_MAX = 8

const sortedHosts = (host_li) =>
    [...host_li].sort((a, b) => a[HOST_NAME].localeCompare(b[HOST_NAME])),
  anydbSeedHostLi = (srv_host_li, seed_max = ANYDB_DEFAULT_SEED_MAX) =>
    sortedHosts(srv_host_li).slice(0, Math.max(1, seed_max))

export const formatHostPort = (ip, port) => {
    const raw = String(ip || '').trim()
    if (!raw) throw new Error('Missing host IP for endpoint')
    const bracketed =
      raw.includes(':') && !raw.startsWith('[') ? '[' + raw + ']' : raw
    return bracketed + ':' + port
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
  anydbPeersEnvBuild = (host_li, net_cfg) => {
    const v4_li = host_li.map((h) => h[HOST_IPV4]).filter(Boolean),
      v6_li = host_li.map((h) => h[HOST_IPV6]).filter(Boolean),
      rpc_base = net_cfg.rpc_port,
      port_li = [
        rpc_base,
        rpc_base + 1,
        rpc_base + 2,
        net_cfg.compact_port
      ].filter((p) => Number.isInteger(p) && p > 0)
    return (
      [
        'PEERS_V4="' + v4_li.join(' ') + '"',
        'PEERS_V6="' + v6_li.join(' ') + '"',
        'PORTS="' + port_li.join(' ') + '"'
      ].join('\n') + '\n'
    )
  },
  anydbNodeNtBuild = (host, srv_host_li, net_cfg) => {
    if (!srv_host_li.length) {
      throw new Error('Missing AnyDB server host for node.nt')
    }
    const obj_port = net_cfg.rpc_port + 1,
      seed_li = anydbSeedHostLi(srv_host_li, ANYDB_DEFAULT_SEED_MAX),
      seed_lines = seed_li.map(
        (srv) => '    - ' + formatHostPort(srv[HOST_IPV4], obj_port)
      )
    return (
      [
        'node_id: ' + host[HOST_NAME],
        'peer_listen: ' + formatHostPort(host[HOST_IPV4], net_cfg.compact_port),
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
    const node_id = idx + 1,
      rpc_base = net_cfg.rpc_port,
      obj_port = rpc_base + 1,
      witness_port = rpc_base + 2,
      ip = host[HOST_IPV4],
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
    if (Number.isInteger(opts.shard_count) && opts.shard_count > 0) {
      node_extra.push('  shard_count: ' + opts.shard_count)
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
        '  plain_listen: 0.0.0.0:5432',
        'role_li:',
        ...role_li.map((r) => '  - ' + r),
        'node:',
        '  peer_listen: ' + formatHostPort(ip, rpc_base),
        '  s3_listen: 0.0.0.0:9010',
        '  s3_enabled: true',
        '  dns_enabled: false',
        '  mail_enabled: false',
        ...node_extra,
        '  nvme_li:',
        ...nvme_lines,
        '  kv_peer_li:',
        ...seed_li.map(
          (h) => '    - ' + formatHostPort(h[HOST_IPV4], rpc_base)
        ),
        '  obj_peer_li:',
        ...set_host_li.map(
          (h) => '    - ' + formatHostPort(h[HOST_IPV4], obj_port)
        ),
        '  consensus_peer_li:',
        ...witness_li.map((h) => {
          const h_id =
            srv_host_li.findIndex((s) => s[HOST_NAME] === h[HOST_NAME]) + 1
          return (
            '    - ' + h_id + '@' + formatHostPort(h[HOST_IPV4], witness_port)
          )
        })
      ].join('\n') + '\n'
    )
  }
