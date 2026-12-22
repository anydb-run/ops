import CONF_HOST_LI from 'conf/HOST.js'
import { HOST_IPV4, HOST_IPV6, HOST_NAME } from 'lib/host/flat.js'

const CFG_NET_NAME = 0,
  CFG_NET_SECRET = 1,
  CFG_NODE_TREE = 4,
  QUIC_PORT_OFFSET = 2

export const ET_RELAY = 1,
  ET_SERVER = 2,
  ET_MESH = 3,
  ET_LEAF = 4,
  ET_OS_NIXOS = 1,
  ET_OS_LINUX_X64 = 2,
  ET_OS_LINUX_ARM64 = 3,
  ET_OS_MAC_ARM64 = 4,
  ET_OS_WIN_X64 = 5,
  ET_OS_WIN_ARM64 = 6,
  ET_NAME = 0,
  ET_IP = 1,
  ET_ROLE = 2,
  ET_OS = 3,
  ET_V4 = 4,
  ET_V6 = 5,
  ET_SSH = 6,
  CFG_CIDR_PREFIX = 2,
  CFG_PORT = 3,
  etMeshCidr = (ip, prefix) => {
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0,
      ip_int =
        ip
          .split('.')
          .reduce((acc, octet) => ((acc << 8) | Number(octet)) >>> 0, 0) >>> 0,
      net = (ip_int & mask) >>> 0
    return (
      [
        (net >>> 24) & 255,
        (net >>> 16) & 255,
        (net >>> 8) & 255,
        net & 255
      ].join('.') +
      '/' +
      prefix
    )
  },
  etNodeLi = (et_conf, host_li = CONF_HOST_LI) => {
    const host_map = new Map(host_li.map((h) => [h[HOST_NAME], h])),
      out_li = []
    et_conf[CFG_NODE_TREE].forEach(([role, item_li]) => {
      item_li.forEach(([name, ip, os, pub_v4, pub_v6, ssh_target]) => {
        const host = host_map.get(name),
          v4 = pub_v4 ?? host?.[HOST_IPV4] ?? '',
          v6 = pub_v6 ?? host?.[HOST_IPV6] ?? '',
          ssh = ssh_target ?? (v4 || name)
        out_li.push([name, ip, role, os, v4, v6, ssh])
      })
    })
    return out_li
  },
  etNodeByName = (name, node_li) => node_li.find((n) => n[ET_NAME] === name),
  etPeerUriLi = (node, all_node_li, port) => {
    const self_name = node[ET_NAME],
      quic_port = port + QUIC_PORT_OFFSET,
      uri_set = new Set()
    all_node_li.forEach((peer) => {
      if (peer[ET_NAME] === self_name) return
      const role = peer[ET_ROLE]
      if (role !== ET_RELAY && role !== ET_SERVER) return
      const v4 = peer[ET_V4],
        v6 = peer[ET_V6]
      if (v4) {
        uri_set.add('tcp://' + v4 + ':' + port)
        uri_set.add('udp://' + v4 + ':' + port)
        uri_set.add('quic://' + v4 + ':' + quic_port)
      }
      if (v6) {
        uri_set.add('tcp://[' + v6 + ']:' + port)
        uri_set.add('udp://[' + v6 + ']:' + port)
        uri_set.add('quic://[' + v6 + ']:' + quic_port)
      }
    })
    return Array.from(uri_set)
  },
  etTomlBuild = (node, all_node_li, et_conf) => {
    const name = node[ET_NAME],
      ip = node[ET_IP],
      role = node[ET_ROLE],
      os = node[ET_OS],
      net_name = et_conf[CFG_NET_NAME],
      net_secret = et_conf[CFG_NET_SECRET],
      prefix = et_conf[CFG_CIDR_PREFIX],
      port = et_conf[CFG_PORT],
      quic_port = port + QUIC_PORT_OFFSET,
      is_leaf = role === ET_LEAF,
      peer_li = etPeerUriLi(node, all_node_li, port),
      listen_li = is_leaf
        ? []
        : [
            'tcp://0.0.0.0:' + port,
            'udp://0.0.0.0:' + port,
            // Wildcard TCP/UDP get IPv6 shadow listeners. QUIC needs both addresses.
            'quic://0.0.0.0:' + quic_port,
            'quic://[::]:' + quic_port
          ],
      line_li = [
        'instance_name = "' + name + '"',
        'hostname = "' + name + '"',
        'ipv4 = "' + ip + '/' + prefix + '"',
        'dhcp = false',
        'listeners = [' + listen_li.map((u) => '"' + u + '"').join(', ') + ']',
        '',
        '[network_identity]',
        'network_name = "' + net_name + '"',
        'network_secret = "' + net_secret + '"'
      ]
    peer_li.forEach((uri) => {
      line_li.push('', '[[peer]]', 'uri = "' + uri + '"')
    })
    line_li.push(
      '',
      '[flags]',
      'latency_first = true',
      'multi_thread = ' + (is_leaf ? 'false' : 'true'),
      'enable_quic_proxy = true',
      'enable_encryption = true'
    )
    if (!is_leaf) line_li.push('enable_ipv6 = true')
    if (is_leaf) {
      line_li.push('relay_network_whitelist = ""')
    }
    if (
      os === ET_OS_NIXOS ||
      os === ET_OS_LINUX_X64 ||
      os === ET_OS_LINUX_ARM64
    ) {
      line_li.push('dev_name = "et0"')
    }
    return line_li.join('\n') + '\n'
  }
