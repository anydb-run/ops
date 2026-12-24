import mapLimit from 'lib/async/mapLimit.js'
import { pgE } from 'lib/db/pg.js'
import nowMin, { MIN_PER_DAY } from 'lib/time/nowMin.js'
import tcpPing4 from '_/lib/net/tcp/ping4.js'
import tcpPing6 from '_/lib/net/tcp/ping6.js'
import { confTargetLi } from './HOST.js'

const MAX_PROBE = 6,
  RETENTION_MIN = 185 * MIN_PER_DAY,
  pingByVer = (addr, port, ver) =>
    ver === 6 ? tcpPing6(addr, port) : tcpPing4(addr, port)

export const pingCronRun = async (now_ms, sql, pingFn = pingByVer, conf) => {
  const min = nowMin(now_ms),
    cutoff = min % MIN_PER_DAY === 0 ? min - RETENTION_MIN : null,
    rows = await mapLimit(
      confTargetLi(conf),
      MAX_PROBE,
      async ([name, ver, ip, port]) => [
        name,
        ver,
        ip,
        port,
        ...(await pingFn(ip, port, ver))
      ]
    )
  await pgE(sql, 'SELECT monitor.ping_save($1::jsonb,$2,$3)', [
    JSON.stringify(rows),
    cutoff,
    min
  ])
}
