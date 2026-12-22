import { describe, expect, test } from 'bun:test'
import inPh from 'lib/db/inPh.js'
import hostFlat from 'lib/host/flat.js'
import nowMin, { MIN_PER_DAY } from 'lib/time/nowMin.js'
import {
  IP_ADDR,
  IP_ID,
  IP_NAME,
  IP_PORT,
  IP_VER,
  confTargetLi,
  hostSync
} from '../cf/ops/src/monitor/HOST.js'
import {
  RETENTION_DAYS,
  RETENTION_MIN,
  cleanupDue,
  pingBatchRun,
  pingBatchSave,
  pingInsertSql,
  pingLatestLi,
  retentionCutoff
} from '../cf/ops/src/monitor/ping.js'

const sqlWithValues = (fn) => ({
    unsafe: (text, param_li) => {
      const pending = Promise.resolve(fn(text, param_li))
      pending.values = async () => await pending
      return pending
    }
  }),
  // Same tuple as the default export of conf/HOST.js.
  host = (name, ipv4, ipv6 = '', port) =>
    hostFlat([
      [[2, 1], 21, 64, 'gw6', [['gw4', [[name, ipv4, ipv6, port]]]]]
    ])[0]

describe('ping time and SQL helpers', () => {
  test('computes minute timestamps and 185-day retention cutoff', () => {
    expect(RETENTION_DAYS).toBe(185)
    expect(RETENTION_MIN).toBe(185 * 1440)
    expect(nowMin(120999)).toBe(2)
    expect(retentionCutoff(300000)).toBe(300000 - RETENTION_MIN)
    expect(cleanupDue(MIN_PER_DAY * 10)).toBe(true)
    expect(cleanupDue(MIN_PER_DAY * 10 + 1)).toBe(false)
  })

  test('builds batch insert SQL with retry column and IN placeholders', () => {
    expect(inPh(3, 2)).toBe('$2, $3, $4')
    const [sql_text, param_li] = pingInsertSql([
      [1, 100, 12, 0],
      [2, 100, -1, 3]
    ])
    expect(sql_text).toBe(
      'INSERT INTO monitor.ping (ip_id, ts, ms, retry) VALUES ($1, $2, $3, $4), ($5, $6, $7, $8) ON CONFLICT (ip_id, ts) DO NOTHING'
    )
    expect(param_li).toEqual([1, 100, 12, 0, 2, 100, -1, 3])
  })

  test('pings all host IPs concurrently preserving [ms, retry]', async () => {
    const ip_li = [
        [1, 1, 'h1', 4, '1.1.1.1', 22],
        [2, 1, 'h1', 6, '::1', 22]
      ],
      row_li = await pingBatchRun(ip_li, 500, async (addr, port) =>
        addr === '1.1.1.1' && port === 22 ? [15, 0] : [-1, 3]
      )
    expect(row_li).toEqual([
      [1, 500, 15, 0],
      [2, 500, -1, 3]
    ])
  })

  test('saves ping batch and returns pingLatestLi tuples without embedded DDL', async () => {
    const exec_li = [],
      sql = sqlWithValues((text) => {
        exec_li.push(text)
        if (text.includes('SELECT p.ip_id')) return [[1, 500, 25, 1]]
        return []
      })
    await pingBatchSave(sql, [[1, 500, 25, 1]])
    expect(exec_li[0].startsWith('INSERT INTO monitor.ping ')).toBe(true)

    const latest_li = await pingLatestLi(sql, [
      [1, 1, 'c-us-01', 4, '1.1.1.1', 22],
      [2, 1, 'c-us-01', 6, '::1', 22]
    ])
    expect(latest_li).toEqual([
      [1, 'c-us-01', 4, '1.1.1.1', 22, 500, 25, 1],
      [2, 'c-us-01', 6, '::1', 22, null, null, null]
    ])
  })
})

describe('confTargetLi and hostSync', () => {
  test('flattens ipv4 and ipv6 entries with default port 22', () => {
    expect(
      confTargetLi([
        host('c-us-01', '1.1.1.1', '2001:db8::1'),
        host('c-us-02', '2.2.2.2', '', 2222)
      ])
    ).toEqual([
      ['c-us-01', 4, '1.1.1.1', 22],
      ['c-us-01', 6, '2001:db8::1', 22],
      ['c-us-02', 4, '2.2.2.2', 2222]
    ])
  })

  test('inserts missing hosts and skips writes when already synced', async () => {
    const conf_li = [host('c-us-01', '1.1.1.1')],
      row = [10, 1, 'c-us-01', 4, '1.1.1.1', 22],
      exec_li = [],
      sql_new = sqlWithValues((text) => {
        if (text.startsWith('INSERT INTO monitor.host '))
          return [[1, 'c-us-01']]
        if (text.startsWith('SELECT '))
          return text.includes('hi.active FROM') ? [] : [row]
        exec_li.push(text)
        return []
      }),
      synced = await hostSync(sql_new, conf_li)
    expect(exec_li).toEqual([
      'INSERT INTO monitor.host_ip (host_id, ver, ip, port, active) VALUES ($1, $2, $3, $4, TRUE) ON CONFLICT (host_id, ver, ip, port) DO UPDATE SET active = TRUE'
    ])
    expect(synced).toEqual([row])
    expect(synced[0][IP_ID]).toBe(10)
    expect(synced[0][IP_NAME]).toBe('c-us-01')
    expect(synced[0][IP_VER]).toBe(4)
    expect(synced[0][IP_ADDR]).toBe('1.1.1.1')
    expect(synced[0][IP_PORT]).toBe(22)

    const write_li = [],
      sql_synced = sqlWithValues((text) => {
        if (text.startsWith('SELECT '))
          return text.includes('hi.active FROM') ? [[...row, true]] : [row]
        write_li.push(text)
        return []
      }),
      cached = await hostSync(sql_synced, conf_li)
    expect(write_li.length).toBe(0)
    expect(cached).toEqual([row])
  })

  test('deactivates removed host IPs', async () => {
    const exec_li = [],
      sql = sqlWithValues((text, param_li) => {
        if (text.includes('hi.active FROM'))
          return [
            [10, 1, 'c-us-01', 4, '1.1.1.1', 22, true],
            [11, 2, 'c-old', 4, '9.9.9.9', 22, true]
          ]
        if (text.startsWith('SELECT '))
          return [[10, 1, 'c-us-01', 4, '1.1.1.1', 22]]
        exec_li.push([text, param_li])
        return []
      }),
      res = await hostSync(sql, [host('c-us-01', '1.1.1.1')])
    expect(exec_li).toEqual([
      ['UPDATE monitor.host_ip SET active = FALSE WHERE id IN ($1)', [11]]
    ])
    expect(res.length).toBe(1)
  })
})
