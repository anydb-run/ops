import { isIPv4 } from 'node:net'

const HOST_COUNT = 3,
  PEER_PORT = 31320,
  OBJ_PORT = PEER_PORT + 1,
  OBJ_NT =
    'enabled: true\nnvme_li:\n' +
    [0, 1]
      .map(
        (slot) =>
          '  -\n    path: /dev/anydb/raw' +
          slot +
          '\n    ec_k: 4\n    ec_m: 2\n'
      )
      .join(''),
  privateV4 = (ip) => {
    if (typeof ip !== 'string' || !isIPv4(ip)) return false
    const [first, second] = ip.split('.').map(Number)
    return (
      first === 10 ||
      (first === 172 && second >= 16 && second <= 31) ||
      (first === 192 && second === 168)
    )
  },
  // etNodeLi rows start with name and tunnel address. Never use a public fallback.
  poolIpLi = (name_li, et_node_li) => {
    if (
      !Array.isArray(name_li) ||
      name_li.length !== HOST_COUNT ||
      new Set(name_li).size !== HOST_COUNT ||
      ![...name_li].every(
        (name) => typeof name === 'string' && /^[A-Za-z0-9][\w.-]*$/.test(name)
      )
    ) {
      throw new Error('Expected three distinct object host names')
    }
    const ip_map = new Map()
    for (const [name, ip] of et_node_li) {
      if (!name_li.includes(name)) continue
      if (ip_map.has(name)) throw new Error('Duplicate EasyTier host')
      if (!privateV4(ip)) throw new Error('Expected a private EasyTier IPv4')
      ip_map.set(name, ip)
    }
    if (ip_map.size !== HOST_COUNT) throw new Error('Missing EasyTier host')
    const ip_li = name_li.map((name) => ip_map.get(name)),
      ip_set = new Set(ip_li)
    if (
      ip_set.size !== HOST_COUNT ||
      et_node_li.some(([name, ip]) => !ip_map.has(name) && ip_set.has(ip))
    ) {
      throw new Error('Duplicate EasyTier IPv4')
    }
    return ip_li
  }

// The caller supplies stable node order. Return [host, file entries] for each node.
export default (name_li, et_node_li) => {
  const ip_li = poolIpLi(name_li, et_node_li),
    peer_li = ip_li.map((ip) => '  - ' + ip + ':' + OBJ_PORT)
  return name_li.map((name, i) => {
    const node_nt = [
      'node_id: ' + (i + 1),
      'worker_core_cnt: 1',
      'peer_listen: ' + ip_li[i] + ':' + PEER_PORT,
      'admin_listen: 127.0.0.1:31325',
      'data_dir: /var/lib/anydb/srv',
      'uds_dir: /run/adbpool',
      'kv_enabled: false',
      'consensus_enabled: false',
      'obj_peer_li:',
      ...peer_li,
      ''
    ].join('\n')
    return [
      name,
      [
        ['node.nt', node_nt],
        ['obj.nt', OBJ_NT]
      ]
    ]
  })
}
