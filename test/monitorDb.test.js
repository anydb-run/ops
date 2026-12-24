import { afterAll, beforeAll, expect, test } from 'bun:test'
import { PGlite } from '@electric-sql/pglite'
import hostFlat from 'lib/host/flat.js'
import { MIN_PER_DAY } from 'lib/time/nowMin.js'
import { pingCronRun } from '../cf/ops/src/monitor/ping.js'
import view, { monitorConfig } from '../cf/ops/src/monitor/view.js'
import sqlWrap from './sqlWrap.js'

const RETENTION_MIN = 185 * MIN_PER_DAY,
  db = new PGlite(),
  sql = sqlWrap(db),
  q = (text, args) => sql.unsafe(text, args).values(),
  hostSync = (conf) =>
    q('SELECT * FROM monitor.host_sync($1::jsonb)', [monitorConfig(conf)]),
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
  const first = await hostSync(conf_li)
  expect(first.map((row) => row.slice(1))).toEqual(target_li)
  expect(await hostSync(conf_li)).toEqual(first)
  const kept = await hostSync(conf_li.filter(([name]) => name === 'c-us-01'))
  expect(kept).toEqual(first.slice(0, 2))
  expect(await hostSync(conf_li)).toEqual(first)
  expect(
    await q(
      "SELECT indexname FROM pg_indexes WHERE schemaname='monitor' AND tablename='host_ip' ORDER BY indexname"
    )
  ).toEqual([['host_ip_host_id_ver_ip_port_key'], ['host_ip_pkey']])
})

test('the newest ping per address is read and the purge covers deactivated addresses', async () => {
  const midnight = MIN_PER_DAY * 200,
    cutoff = midnight - RETENTION_MIN,
    probe = (min, ms, retry, conf = conf_li) =>
      pingCronRun(min * 60000, sql, () => [ms, retry], conf)
  await probe(cutoff - 1, 12, 0)
  await probe(cutoff, 15, 1)
  await probe(cutoff, 17, 2)
  const { host_li } = await view(sql, conf_li)
  expect(
    host_li.map(({ port, ts, ms, retry }) => [port, ts, ms, retry])
  ).toEqual([
    [22, cutoff, 15, 1],
    [22, cutoff, 15, 1],
    [2222, cutoff, 15, 1]
  ])
  expect(await q('SELECT count(*)::int FROM monitor.ping')).toEqual([[6]])
  await probe(
    midnight,
    18,
    0,
    conf_li.filter(([name]) => name === 'c-us-01')
  )
  expect(
    await q('SELECT ip_id,ts FROM monitor.ping ORDER BY ip_id,ts')
  ).toEqual([
    [1, cutoff],
    [1, midnight],
    [2, cutoff],
    [2, midnight],
    [3, cutoff]
  ])
})

test('one request for cold views and one for cron including midnight purge', async () => {
  const isolated = new PGlite(),
    query = sqlWrap(isolated),
    calls = [],
    db_sql = {
      unsafe(text, args) {
        calls.push(text)
        return query.unsafe(text, args)
      }
    },
    min = 1440 * 200,
    ping = async (ip, port, ver) => (ver === 4 ? [port, 0] : [-1, 2]),
    run = () => pingCronRun(min * 60000, db_sql, ping, conf_li)
  try {
    await isolated.exec(await Bun.file('cf/ops/src/monitor/pg.sql').text())
    const empty = await view(db_sql, [])
    expect(empty).toEqual({ ok: true, host_li: [] })
    const cold = await view(db_sql, conf_li)
    expect(calls).toHaveLength(2)
    expect(cold.host_li.map((item) => item.ts)).toEqual([null, null, null])
    await isolated.query(
      'INSERT INTO monitor.ping(ip_id,ts,ms) VALUES(1,$1,10),(1,$2,11)',
      [min - RETENTION_MIN - 1, min - RETENTION_MIN]
    )
    await run()
    expect(calls).toHaveLength(3)
    await run()
    expect(calls).toHaveLength(4)
    expect(
      (
        await isolated.query('SELECT ts FROM monitor.ping ORDER BY ts')
      ).rows.map((r) => r.ts)
    ).toEqual([min - RETENTION_MIN, min, min, min])
    const state = await view(db_sql, conf_li)
    expect(calls).toHaveLength(5)
    expect(state.host_li[1]).toEqual({
      id: 2,
      name: 'c-us-01',
      ver: 6,
      ip: '2001:db8::1',
      port: 22,
      ts: min,
      ms: -1,
      retry: 2
    })
    expect(
      await query
        .unsafe('SELECT monitor.view_state($1::jsonb),1', [
          monitorConfig(conf_li)
        ])
        .values()
    ).toEqual([[state, 1]])
    expect(await view(db_sql, [])).toEqual(empty)
    expect(await view(db_sql, conf_li)).toEqual(state)

    // A new host must be available to the very first write without a preceding read.
    const extra = hostFlat([
        [[2, 1], 21, 64, 'gw6', [['gw4', [['new-host', '3.3.3.3', '', 8080]]]]]
      ]),
      changed = [...extra, ...conf_li.slice().reverse()],
      before = calls.length
    await pingCronRun((min + 1) * 60000, db_sql, ping, changed)
    expect(calls).toHaveLength(before + 1)
    expect(
      await query
        .unsafe(
          'SELECT ip_id,ms FROM monitor.ping WHERE ts=$1 ORDER BY ip_id',
          [min + 1]
        )
        .values()
    ).toEqual([
      [1, 22],
      [2, -1],
      [3, 2222],
      [4, 8080]
    ])
  } finally {
    await isolated.close()
  }
})
