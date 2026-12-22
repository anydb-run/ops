import inPh from 'lib/db/inPh.js'
import { pgE, pgQ } from 'lib/db/pg.js'
import nowMin, { MIN_PER_DAY } from 'lib/time/nowMin.js'
import tcpPing4 from '_/lib/net/tcp/ping4.js'
import tcpPing6 from '_/lib/net/tcp/ping6.js'
import OPS from '_/db/pg/OPS.js'
import { IP_ADDR, IP_ID, IP_NAME, IP_PORT, IP_VER, hostIpLi } from './HOST.js'

const pingByVer = (addr, port, ver) =>
  ver === 6 ? tcpPing6(addr, port) : tcpPing4(addr, port)

export const RETENTION_DAYS = 185,
  RETENTION_MIN = RETENTION_DAYS * MIN_PER_DAY,
  PING_ID = 0,
  PING_NAME = 1,
  PING_VER = 2,
  PING_IP = 3,
  PING_PORT = 4,
  PING_TS = 5,
  PING_MS = 6,
  PING_RETRY = 7,
  retentionCutoff = (ts_min) => ts_min - RETENTION_MIN,
  cleanupDue = (ts_min) => ts_min % MIN_PER_DAY === 0,
  pingInsertSql = (row_li) => {
    const ph_li = [],
      param_li = []
    row_li.forEach(([ip_id, ts, ms, retry], idx) => {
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
          ')'
      )
      param_li.push(ip_id, ts, ms, retry)
    })
    return [
      'INSERT INTO monitor.ping (ip_id, ts, ms, retry) VALUES ' +
        ph_li.join(', ') +
        ' ON CONFLICT (ip_id, ts) DO NOTHING',
      param_li
    ]
  },
  pingBatchRun = (ip_li, ts_min, pingFn = pingByVer) =>
    Promise.all(
      ip_li.map(async (item) => {
        const [ms, retry] = await pingFn(
          item[IP_ADDR],
          item[IP_PORT],
          item[IP_VER]
        )
        return [item[IP_ID], ts_min, ms, retry]
      })
    ),
  pingBatchSave = (sql, row_li) => {
    if (row_li.length === 0) return
    const [sql_text, param_li] = pingInsertSql(row_li)
    return pgE(sql, sql_text, param_li)
  },
  pingLatestLi = async (sql, ip_li) => {
    if (ip_li.length === 0) return []
    const ip_id_li = ip_li.map((item) => item[IP_ID]),
      ph = inPh(ip_id_li.length),
      row_li = await pgQ(
        sql,
        'SELECT p.ip_id, p.ts, p.ms, p.retry FROM monitor.ping p JOIN (SELECT ip_id, MAX(ts) AS ts FROM monitor.ping WHERE ip_id IN (' +
          ph +
          ') GROUP BY ip_id) m ON p.ip_id = m.ip_id AND p.ts = m.ts',
        ip_id_li
      ),
      latest_map = new Map(
        row_li.map(([ip_id, ts, ms, retry]) => [ip_id, [ts, ms, retry]])
      )
    return ip_li.map((item) => {
      const hit = latest_map.get(item[IP_ID])
      return [
        item[IP_ID],
        item[IP_NAME],
        item[IP_VER],
        item[IP_ADDR],
        item[IP_PORT],
        hit ? hit[0] : null,
        hit ? hit[1] : null,
        hit ? hit[2] : null
      ]
    })
  },
  // History of deactivated addresses expires too. The semi-join keeps the
  // delete on uidx_ping_ip_ts instead of scanning the whole table.
  pingOldPurge = (sql, ts_min) =>
    pgE(
      sql,
      'DELETE FROM monitor.ping WHERE ip_id IN (SELECT id FROM monitor.host_ip) AND ts < $1',
      [retentionCutoff(ts_min)]
    ),
  pingCronRun = async (now_ms, sql) => {
    const ts_min = nowMin(now_ms),
      ip_li = await hostIpLi(),
      row_li = await pingBatchRun(ip_li, ts_min),
      save = (sql) => {
        const work = async (sql) => {
          await pingBatchSave(sql, row_li)
          if (cleanupDue(ts_min)) await pingOldPurge(sql, ts_min)
        }
        return sql ? work(sql) : OPS(work)
      }
    await save(sql)
    return [ts_min, row_li]
  }
