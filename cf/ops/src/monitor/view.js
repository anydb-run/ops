import OPS from '_/db/pg/OPS.js'
import { hostIpLi } from './HOST.js'
import {
  PING_ID,
  PING_IP,
  PING_MS,
  PING_NAME,
  PING_PORT,
  PING_RETRY,
  PING_TS,
  PING_VER,
  pingLatestLi
} from './ping.js'

const pingView = (row) => ({
  id: row[PING_ID],
  name: row[PING_NAME],
  ver: row[PING_VER],
  ip: row[PING_IP],
  port: row[PING_PORT],
  ts: row[PING_TS],
  ms: row[PING_MS],
  retry: row[PING_RETRY]
})

export default async () => {
  const ip_li = await hostIpLi(),
    latest_li = await OPS((sql) => pingLatestLi(sql, ip_li))
  return {
    ok: true,
    host_li: latest_li.map(pingView)
  }
}
