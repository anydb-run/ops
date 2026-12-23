import { expect, test } from 'bun:test'
import { PGlite } from '@electric-sql/pglite'
import { LINE_DEFAULT, LINE_CN } from 'conf/cloud/huawei/dns.js'
import { flatSync } from 'lib/cloud/huawei/flat.js'
import { answerRead } from 'lib/dns/resolve.js'
import { flatTick } from '../cf/ops/src/flat/cron.js'
import { cnameFilter } from '../tool/lib/site/deploy.js'
import sqlWrap from './sqlWrap.js'

const domain = 'example.org',
  target = 'edge.example.net',
  subnet = '219.141.136.0/24',
  name = domain + '.',
  ip = ['104.21.16.1', '104.21.32.1'],
  ip6 = ['2606:4700:3030::1'],
  address = [ip, ip6],
  config = [
    [
      domain,
      [],
      [
        [LINE_DEFAULT, target, ''],
        [LINE_CN, target, subnet]
      ]
    ]
  ],
  row = (id, type, records, line = LINE_CN) => ({
    name,
    id,
    line,
    type,
    records,
    ttl: 120,
    status: 'ACTIVE',
    description: type === 'CNAME' ? 'ops-site' : 'ops-flat'
  }),
  mock = (rows, writes) => async (method, path, body) => {
    if (method === 'GET') return { recordsets: structuredClone(rows) }
    const index = rows.findIndex((r) => r.id === path.slice(1))
    writes.push([method, path, body?.type])
    if (method === 'POST')
      rows.push({ ...body, status: 'ACTIVE', id: 'new' + rows.length })
    else if (index === -1) throw Error('Missing row')
    else if (method === 'DELETE') rows.splice(index, 1)
    else Object.assign(rows[index], body)
  },
  sync = (req, addr = address, empty = false, apply = true) =>
    flatSync(req, domain, LINE_CN, target, addr, empty, apply, undefined, 0)

test('site deployment never reinstalls a flattened apex CNAME or intercepts subdomains', () => {
  const wild = ['*.' + domain, 'CNAME', target, LINE_DEFAULT],
    child = ['0.' + domain, 'CNAME', target, LINE_CN],
    apex = [domain, 'CNAME', target, LINE_CN],
    flat = config[0][2]
  expect(cnameFilter(domain, flat, [apex, wild, child])).toEqual([wild, child])
  expect(cnameFilter(domain, [], [apex])).toEqual([apex])
  expect(() =>
    cnameFilter(domain, flat, [[domain, 'CNAME', 'wrong.test', LINE_CN]])
  ).toThrow()
})

test('lookup follows owner chain, confirms ECS and rejects incomplete or unsafe answers', () => {
  const entry = { name: target, type: 1, data: ip[0] },
    data = {
      Question: [{ name: target + '.', type: 1 }],
      Status: 0,
      TC: false,
      edns_client_subnet: subnet,
      Answer: [
        { name: target, type: 5, data: 'alias.test.' },
        { ...entry, name: 'alias.test' },
        { ...entry, name: 'bogus.test', data: '127.0.0.1' }
      ]
    }
  expect(answerRead(data, target, 1, subnet)).toEqual([ip[0]])
  expect(
    answerRead({ ...data, Question: data.Question[0] }, target, 1, subnet)
  ).toEqual([ip[0]])
  for (const arg of [
    { TC: true },
    { Status: 3 },
    { Answer: [] },
    { edns_client_subnet: undefined },
    { Answer: [{ ...entry, type: 5, data: target }] },
    ...[
      '127.0.0.1',
      '198.18.1.1',
      '10.1.1.1',
      '169.254.169.254',
      '::1',
      '0.0.0.0'
    ].map((value) => ({ Answer: [{ ...entry, data: value }] }))
  ])
    expect(() => answerRead({ ...data, ...arg }, target, 1, subnet)).toThrow()
  const no6 = {
    ...data,
    Question: [{ name: target, type: 28 }],
    Answer: [],
    Authority: [{ type: 6, name: 'example.net.' }]
  }
  expect(answerRead(no6, target, 28, subnet)).toEqual([])
  expect(() =>
    answerRead({ ...no6, Authority: [] }, target, 28, subnet)
  ).toThrow()
})

test('CNAME takeover is in place, idempotent, and limited to one apex line', async () => {
  const other = [
      row('b', 'CNAME', [target], LINE_DEFAULT),
      { ...row('c', 'A', ip), name: '0.' + name },
      row('d', 'TXT', ['other'])
    ],
    rows = [{ ...row('a', 'CNAME', [target + '.']), weight: 1 }, ...other],
    writes = [],
    req = mock(rows, writes)
  expect(await sync(req, address, false, false)).toEqual([
    ['PUT', 'A'],
    ['POST', 'AAAA']
  ])
  expect(writes).toEqual([])
  await sync(req)
  expect(writes).toEqual([
    ['PUT', '/a', 'A'],
    ['POST', '', 'AAAA']
  ])
  rows[0].records = [...ip].reverse()
  expect(await sync(req)).toEqual([])
  expect(rows.slice(1, 4)).toEqual(other)
})

test('duplicate cleanup requires readback and two confirmed IPv6 absences', async () => {
  const rows = [
      row('a', 'A', [ip[0]]),
      row('b', 'A', [ip[1]]),
      row('c', 'AAAA', ip6)
    ],
    writes = [],
    req = mock(rows, writes)
  await sync(req, [ip, []])
  expect(rows.map((r) => r.id)).toEqual(['a', 'c'])
  await sync(req, [ip, []], true)
  expect(rows.map((r) => r.id)).toEqual(['a'])
  rows.push(row('d', 'A', ip))
  let reads = 0
  await expect(
    sync(async (method, ...args) => {
      if (method === 'GET' && ++reads === 2) rows[1].records = [ip[0]]
      return req(method, ...args)
    })
  ).rejects.toThrow('changed')
  expect(rows.some((r) => r.id === 'd')).toBe(true)
})

test('no writes on protected, conflicting, pending or truncated records', async () => {
  const writes = []
  for (const override of [
    { description: 'manual' },
    { status: 'PENDING_CREATE' },
    { weight: 2 },
    { tags: ['owned'] },
    { records: ['another.net'] }
  ])
    await expect(
      sync(mock([{ ...row('a', 'CNAME', [target]), ...override }], writes))
    ).rejects.toThrow()
  await expect(
    sync(async () => ({ recordsets: [], metadata: { total_count: 1 } }))
  ).rejects.toThrow()
  await expect(sync(mock([], writes), [[], ip6])).rejects.toThrow()
  expect(writes).toEqual([])
})

test('batch lease, retry, replacement and removal use the real SQL functions', async () => {
  const db = new PGlite(),
    sql = sqlWrap(db),
    ddl = await Bun.file('cf/ops/src/flat/pg.sql').text(),
    claim = async (min, host = target) =>
      (
        await db.query('SELECT * FROM flat.claim($1::jsonb,$2,2)', [
          JSON.stringify([[domain, LINE_CN, host, subnet]]),
          min
        ])
      ).rows,
    finish = async (job, min, err = 0) =>
      (
        await db.query('SELECT flat.finish($1::jsonb,$2) n', [
          JSON.stringify([[job.job, job.lease, err, false]]),
          min
        ])
      ).rows[0].n
  try {
    await db.exec(ddl)
    await db.exec(ddl)
    const writes = [],
      rows = [],
      req = mock(rows, writes)
    await flatTick(
      sql,
      config,
      async () => address,
      async () => req,
      () => 100
    )
    expect(writes.length).toBe(4)
    await flatTick(
      sql,
      config,
      async () => {
        throw Error('Should not run')
      },
      async () => req,
      () => 101
    )
    const [first] = await claim(102)
    expect(first.dns_line).toBe(LINE_CN)
    expect(await claim(102)).toEqual([])
    expect(await claim(103)).toEqual([])
    const [next] = await claim(104)
    expect(await finish(first, 104)).toBe(0)
    expect(await finish(next, 104, 1)).toBe(1)
    expect(await claim(104)).toEqual([])
    const [retry] = await claim(105)
    expect(await finish(retry, 105)).toBe(1)
    const [replacement] = await claim(105, 'other.example.net')
    expect(replacement.job).not.toBe(retry.job)
    expect(await finish(retry, 105)).toBe(0)
    await flatTick(sql, [], undefined, undefined, () => 108)
    expect((await db.query('SELECT * FROM flat.zone')).rows).toEqual([])

    // A queued database request may cross a minute boundary before it returns.
    let clock = 200,
      requests = 0
    await expect(
      flatTick(
        sql,
        config,
        async () => {
          ++requests
          return address
        },
        async () => req,
        () => clock++
      )
    ).rejects.toThrow('Delayed flatten claim')
    expect(requests).toBe(0)
    await flatTick(
      sql,
      config,
      async () => address,
      async () => req,
      () => 202
    )
    expect(writes).toHaveLength(4)
    const { rows: schedule } = await db.query(
      'SELECT line,ok_ts,next_ts,lease_ts FROM flat.route ORDER BY next_ts'
    )
    expect(schedule).toEqual([
      { line: LINE_CN, ok_ts: 202, next_ts: 204, lease_ts: 0 },
      { line: LINE_DEFAULT, ok_ts: 202, next_ts: 207, lease_ts: 0 }
    ])
  } finally {
    await db.close()
  }
})

test('regional lines share one read per batch and advance independently', async () => {
  const db = new PGlite(),
    sql = sqlWrap(db),
    lines = [
      'Dianxin_Huabei',
      'Liantong_Huabei',
      'Yidong_Huabei',
      'Dianxin_Huadong',
      'Liantong_Huanan'
    ],
    routes = [
      [
        domain,
        [],
        lines.map((line, i) => [line, target, '123.10.' + i + '.0/24'])
      ]
    ],
    rows = lines.flatMap((line) => [
      row(line + '4', 'A', ip, line),
      row(line + '6', 'AAAA', ip6, line)
    ]),
    seen = new Set()
  let running = 0,
    peak = 0,
    reads = 0
  const open = async () => async (method) => {
      expect(method).toBe('GET')
      ++reads
      return { recordsets: rows }
    },
    lookup = async (_, net) => {
      seen.add(net)
      peak = Math.max(peak, ++running)
      await Bun.sleep(1)
      --running
      return address
    }
  try {
    await db.exec(await Bun.file('cf/ops/src/flat/pg.sql').text())
    await flatTick(sql, routes, lookup, open, () => 300)
    expect([peak, reads, seen.size]).toEqual([2, 1, 4])
    await flatTick(sql, routes, lookup, open, () => 301)
    expect([reads, seen.size]).toEqual([2, 5])
    expect(
      (
        await db.query(
          'SELECT next_ts,count(*)::int AS n FROM flat.route GROUP BY next_ts ORDER BY next_ts'
        )
      ).rows
    ).toEqual([
      { next_ts: 303, n: 4 },
      { next_ts: 304, n: 1 }
    ])
    // A lookup failure must not discard successful sibling leases.
    let failed
    const partial = async (host, net) => {
      if (!failed) {
        failed = net
        throw Error('Lookup timeout')
      }
      return lookup(host, net)
    }
    await expect(
      flatTick(sql, routes, partial, open, () => 303)
    ).rejects.toThrow('Incomplete flatten batch')
    const { rows: state } = await db.query(
      'SELECT subnet,ok_ts,next_ts,attempt,err,lease_ts FROM flat.route'
    )
    expect(
      state.filter((r) => r.ok_ts === 303 && r.next_ts === 306 && !r.err)
    ).toHaveLength(3)
    expect(state.find((r) => r.subnet === failed)).toEqual({
      subnet: failed,
      ok_ts: 300,
      next_ts: 304,
      attempt: 1,
      err: 1,
      lease_ts: 0
    })
    await flatTick(sql, routes, lookup, open, () => 304)
    expect(
      (
        await db.query(
          'SELECT FROM flat.route WHERE err<>0 OR lease_ts<>0 OR attempt<>0'
        )
      ).rows
    ).toEqual([])
  } finally {
    await db.close()
  }
})
