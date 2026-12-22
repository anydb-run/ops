import { HOST_IPV4, HOST_IPV6, HOST_NAME } from 'lib/host/flat.js'

export const anydbPeersEnvBuild = (host_li, net_cfg) => {
    const v4_li = host_li.map((h) => h[HOST_IPV4]).filter(Boolean),
      v6_li = host_li.map((h) => h[HOST_IPV6]).filter(Boolean),
      port_li = [net_cfg.rpc_port, net_cfg.compact_port].filter(
        (p) => Number.isInteger(p) && p > 0
      )
    return (
      [
        'PEERS_V4="' + v4_li.join(' ') + '"',
        'PEERS_V6="' + v6_li.join(' ') + '"',
        'PORTS="' + port_li.join(' ') + '"'
      ].join('\n') + '\n'
    )
  },
  anydbCompactNtBuild = (host, srv_host_li, net_cfg) => {
    const primary_srv = srv_host_li[0]
    if (!primary_srv) {
      throw new Error('Missing AnyDB server host for compact.nt')
    }
    return (
      [
        'node_id: ' + host[HOST_NAME],
        'listen_addr: ' + host[HOST_IPV4] + ':' + net_cfg.compact_port,
        'obj_endpoint: http://' +
          primary_srv[HOST_IPV4] +
          ':' +
          net_cfg.rpc_port,
        'work_dir: /var/lib/anydb/compact',
        'poll_ms: 500',
        'heartbeat_ms: 2000',
        'lease_timeout_ms: 10000',
        'gc_grace_ms: 60000',
        'max_job_cnt: 4'
      ].join('\n') + '\n'
    )
  }
