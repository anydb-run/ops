import { afterAll, beforeAll, expect, test } from 'bun:test'
import { PGlite } from '@electric-sql/pglite'
import hostFlat from 'lib/host/flat.js'
import { IP_ID, hostSync } from '../cf/ops/src/monitor/HOST.js'
import {
  PING_PORT,
  PING_TS,
  RETENTION_MIN,
  pingBatchSave,
  pingLatestLi,
  pingOldPurge
} from '../cf/ops/src/monitor/ping.js'
import sqlWrap from './sqlWrap.js'

const db = new PGlite(),
  sql = sqlWrap(db),
  q = (text, args) => sql.unsafe(text, args).values(),
  // [name, IPv4, IPv6, port] rows in the default export shape of conf/HOST.js.
  conf_li = hostFlat([
    [
      [2, 1],
      21,
      64,
      'gw6',
      [
        ['gw4', [['c-us-01', '1.1.1.1', '2001:db8::1']]],
        ['gw4b', [['c-us-02', '2.2.2.2', '', 2222]]]
      ]
    ]
  ]),
  // [host_id, name, ver, ip, port]
  target_li = [
    [1, 'c-us-01', 4, '1.1.1.1', 22],
    [1, 'c-us-01', 6, '2001:db8::1', 22],
    [2, 'c-us-02', 4, '2.2.2.2', 2222]
  ]

beforeAll(async () => {
  const ddl = await Bun.file('cf/ops/src/monitor/pg.sql').text()
  await db.exec(ddl)
  await db.exec(ddl)
}, 20000)
afterAll(() => db.close())

test('initialisation repeats, the sync is idempotent and keeps address ids', async () => {
  const first = await hostSync(sql, conf_li)
  expect(first.map((row) => row.slice(1))).toEqual(target_li)
  expect(await hostSync(sql, conf_li)).toEqual(first)
  const kept = await hostSync(
    sql,
    conf_li.filter(([name]) => name === 'c-us-01')
  )
  expect(kept).toEqual(first.slice(0, 2))
  expect(await hostSync(sql, conf_li)).toEqual(first)
  expect(
    await q(
      "SELECT indexname FROM pg_indexes WHERE schemaname='monitor' AND tablename='host_ip' ORDER BY indexname"
    )
  ).toEqual([['host_ip_host_id_ver_ip_port_key'], ['host_ip_pkey']])
})

test('the newest ping per address is read and the purge covers deactivated addresses', async () => {
  const ip_li = await hostSync(sql, conf_li),
    row_li = ip_li.map((row) => [row[IP_ID], 1000, 12, 0])
  await pingBatchSave(sql, row_li)
  await pingBatchSave(sql, row_li)
  await pingBatchSave(
    sql,
    ip_li.map((row) => [row[IP_ID], 1001, 15, 1])
  )
  expect(
    (await pingLatestLi(sql, ip_li)).map((row) => [
      row[PING_PORT],
      ...row.slice(PING_TS)
    ])
  ).toEqual([
    [22, 1001, 15, 1],
    [22, 1001, 15, 1],
    [2222, 1001, 15, 1]
  ])
  await hostSync(
    sql,
    conf_li.filter(([name]) => name === 'c-us-01')
  )
  await pingOldPurge(sql, 1001 + RETENTION_MIN)
  expect(await q('SELECT count(*)::int FROM monitor.ping')).toEqual([[3]])
  expect(await q('SELECT ip_id,ts FROM monitor.ping ORDER BY ip_id')).toEqual([
    [1, 1001],
    [2, 1001],
    [3, 1001]
  ])
})
