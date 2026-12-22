import CONF_HOST_LI from 'conf/HOST.js'
import { HOST_IPV4, HOST_IPV6, HOST_NAME, HOST_PORT } from 'lib/host/flat.js'
import inPh from 'lib/db/inPh.js'
import { pgE, pgQ, pgTx } from 'lib/db/pg.js'
import OPS from '_/db/pg/OPS.js'

const targetKey = (name, ver, ip, port) =>
    name + '\0' + ver + '\0' + ip + '\0' + port,
  activeRead = (sql) =>
    pgQ(
      sql,
      'SELECT hi.id, hi.host_id, h.name, hi.ver, hi.ip, hi.port FROM monitor.host_ip hi JOIN monitor.host h ON h.id = hi.host_id WHERE hi.active ORDER BY hi.id'
    ),
  allRead = (sql) =>
    pgQ(
      sql,
      'SELECT hi.id, hi.host_id, h.name, hi.ver, hi.ip, hi.port, hi.active FROM monitor.host_ip hi JOIN monitor.host h ON h.id = hi.host_id ORDER BY hi.id'
    ),
  // RETURNING also yields the ids of hosts that already exist.
  hostIdMapEnsure = async (sql, name_li) =>
    new Map(
      (
        await pgQ(
          sql,
          'INSERT INTO monitor.host (name) VALUES ' +
            name_li.map((_, idx) => '($' + (idx + 1) + ')').join(', ') +
            ' ON CONFLICT (name) DO UPDATE SET name=EXCLUDED.name RETURNING id, name',
          name_li
        )
      ).map(([id, name]) => [name, id])
    ),
  ipUpsert = (sql, missing_li, host_id_map) => {
    const ph_li = [],
      param_li = []
    missing_li.forEach(([name, ver, ip, port], idx) => {
      const base = idx * 4
      ph_li.push(
        '($' +
          (base + 1) +
          ', $' +
          (base + 2) +
          ', $' +
          (base + 3) +
          ', $' +
          (base + 4) +
          ', TRUE)'
      )
      param_li.push(host_id_map.get(name), ver, ip, port)
    })
    return pgE(
      sql,
      'INSERT INTO monitor.host_ip (host_id, ver, ip, port, active) VALUES ' +
        ph_li.join(', ') +
        ' ON CONFLICT (host_id, ver, ip, port) DO UPDATE SET active = TRUE',
      param_li
    )
  },
  staleDeactivate = (sql, stale_id_li) =>
    pgE(
      sql,
      'UPDATE monitor.host_ip SET active = FALSE WHERE id IN (' +
        inPh(stale_id_li.length) +
        ')',
      stale_id_li
    )

let cache_li = null,
  init_promise = null

const loadOnce = async () => {
  try {
    cache_li = await OPS((sql) => pgTx(sql, (tx) => hostSync(tx, CONF_HOST_LI)))
    return cache_li
  } finally {
    init_promise = null
  }
}

export const IP_ID = 0,
  IP_NAME = 2,
  IP_VER = 3,
  IP_ADDR = 4,
  IP_PORT = 5,
  confTargetLi = (conf_host_li) => {
    const out_li = []
    conf_host_li.forEach((item) => {
      const name = item[HOST_NAME],
        ipv4 = item[HOST_IPV4],
        ipv6 = item[HOST_IPV6],
        port = item[HOST_PORT]
      if (ipv4) out_li.push([name, 4, ipv4, port])
      if (ipv6) out_li.push([name, 6, ipv6, port])
    })
    return out_li
  },
  hostSync = async (sql, conf_host_li) => {
    const desired_li = confTargetLi(conf_host_li),
      desired_key_set = new Set(
        desired_li.map(([name, ver, ip, port]) =>
          targetKey(name, ver, ip, port)
        )
      ),
      existing_li = await allRead(sql),
      active_key_set = new Set(),
      stale_id_li = []
    existing_li.forEach(([id, , name, ver, ip, port, active]) => {
      if (!active) return
      const key = targetKey(name, ver, ip, port)
      if (desired_key_set.has(key)) active_key_set.add(key)
      else stale_id_li.push(id)
    })
    const missing_li = desired_li.filter(
      ([name, ver, ip, port]) =>
        !active_key_set.has(targetKey(name, ver, ip, port))
    )
    if (missing_li.length > 0)
      await ipUpsert(
        sql,
        missing_li,
        await hostIdMapEnsure(sql, [
          ...new Set(missing_li.map(([name]) => name))
        ])
      )
    if (stale_id_li.length > 0) await staleDeactivate(sql, stale_id_li)
    return activeRead(sql)
  },
  hostIpLi = async () => {
    if (cache_li) return cache_li
    if (!init_promise) init_promise = loadOnce()
    return await init_promise
  }
