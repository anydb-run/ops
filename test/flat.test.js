import { expect, test } from 'bun:test'
import { PGlite } from '@electric-sql/pglite'
import { EDGE_ESA, EDGE_CF_SAAS, EDGE_ONE } from 'conf/site/_.js'
import {
  LINE_DEFAULT,
  LINE_CN,
  CN_SUBNET_LI,
  LINE_LI
} from 'conf/cloud/huawei/dns.js'
import { flatSync } from 'lib/cloud/huawei/flat.js'
import { answerRead } from 'lib/dns/resolve.js'
import siteCheck from '../soft/flat/check.js'
import tickRun from '../soft/flat/cron.js'
import { cnameFilter } from '../tool/lib/site/deploy.js'
import sqlWrap from './sqlWrap.js'

const flatTick = (...arg_li) => tickRun(performance.now(), ...arg_li),
  domain = 'example.org',
  target = 'edge.example.net',
  subnet = '192.0.2.0/24',
  name = domain + '.',
  ip = ['104.21.16.1', '104.21.32.1'],
  ip6 = ['2606:4700:3030::1'],
  address = [ip, ip6],
  config = [
    [
      domain,
      [],
      [
        [LINE_DEFAULT, target, '', EDGE_CF_SAAS],
        [LINE_CN, target, subnet, EDGE_ESA]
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
    writes.push([method, path, body])
    const byId = (id) => {
      const item = rows.find((r) => r.id === id)
      if (!item) throw Error('Missing row')
      return item
    }
    if (method === 'POST') {
      const { name, type, description, lines } = body
      for (const line of lines)
        rows.push({
          name,
          type,
          description,
          ...line,
          status: 'ACTIVE',
          id: 'new' + rows.length
        })
    } else if (method === 'DELETE') {
      for (const id of body.recordset_ids)
        rows.splice(rows.indexOf(byId(id)), 1)
    } else if (path) Object.assign(byId(path.slice(1)), body)
    else for (const item of body.recordsets) Object.assign(byId(item.id), item)
  },
  sync = async (req, addr = address, empty = false) => {
    const [err] = await flatSync(
      req,
      domain,
      [[LINE_CN, target, addr, empty]],
      () => true,
      0
    )
    if (err) throw err
  }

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
  await sync(req)
  expect(
    writes.map(([method, path, body]) => [method, path, body.type])
  ).toEqual([
    ['PUT', '/a', 'A'],
    ['POST', '/batch/lines', 'AAAA']
  ])
  rows[0].records = [...ip].reverse()
  await sync(req)
  expect(writes).toHaveLength(2)
  expect(rows.slice(1, 4)).toEqual(other)
})

test('duplicate cleanup requires readback and two confirmed IPv6 absences', async () => {
  const rows = [
      row('a', 'A', [ip[0]]),
      row('b', 'A', [ip[1]]),
      row('c', 'AAAA', ip6),
      row('c2', 'AAAA', ['2606:4700:3030::2'])
    ],
    writes = [],
    req = mock(rows, writes)
  await sync(req, [ip, []])
  expect(rows.map((r) => r.id)).toEqual(['a', 'c', 'c2'])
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
    ddl = await Bun.file('soft/flat/pg.sql').text(),
    claim = async (min, host = target) =>
      (
        await db.query('SELECT * FROM flat.claim($1::jsonb,$2,2,16)', [
          JSON.stringify([[domain, LINE_CN, host, subnet, EDGE_ESA]]),
          min
        ])
      ).rows,
    finish = async (job, min, err = 0, empty = false) =>
      (
        await db.query('SELECT flat.finish($1::jsonb,$2) n', [
          JSON.stringify([[job.job, job.lease, err, empty]]),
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
      () => 100,
      async () => true
    )
    expect(writes.length).toBe(2)
    const before = await db.query('SELECT * FROM flat.route ORDER BY id')
    await siteCheck(sql, [])
    expect(
      (await db.query('SELECT * FROM flat.route ORDER BY id')).rows
    ).toEqual(before.rows)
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
    expect(writes).toHaveLength(2)
    const { rows: schedule } = await db.query(
      'SELECT line,ok_ts,next_ts,lease_ts FROM flat.route ORDER BY next_ts'
    )
    expect(schedule).toEqual([
      { line: LINE_CN, ok_ts: 202, next_ts: 204, lease_ts: 0 },
      { line: LINE_DEFAULT, ok_ts: 202, next_ts: 207, lease_ts: 0 }
    ])

    // An abandoned lookup interrupts a run of confirmed IPv6 absences.
    const [empty] = await claim(204)
    expect(await finish(empty, 204, 0, true)).toBe(1)
    const [abandoned] = await claim(206)
    expect(abandoned.missing6).toBe(true)
    const [reclaimed] = await claim(208)
    expect(reclaimed.missing6).toBe(false)
    expect(await finish(abandoned, 208, 0, true)).toBe(0)
    expect(await finish(reclaimed, 208, 0, true)).toBe(1)
    const [confirmed] = await claim(210)
    expect(confirmed.missing6).toBe(true)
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
        lines.map((line, i) => [
          line,
          target,
          '198.51.100.' + i * 32 + '/27',
          EDGE_ESA
        ])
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
    await db.exec(await Bun.file('soft/flat/pg.sql').text())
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
      'SELECT subnet,ok_ts,next_ts,attempt,err,lease_ts FROM flat.route r JOIN flat.source s ON r.source_id=s.id'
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

test('multiple DNS accounts share one lookup only for identical CDN sources', async () => {
  const db = new PGlite(),
    sql = sqlWrap(db),
    calls = [],
    trace = {
      unsafe: (text, args) => {
        calls.push(text)
        expect(JSON.stringify(args)).not.toContain('private-key')
        return sql.unsafe(text, args)
      }
    },
    sites = [EDGE_ESA, EDGE_ESA, EDGE_ONE, EDGE_ESA, EDGE_ESA].map(
      (provider, i) => [
        'site' + i + '.test',
        ['private-key', i],
        [
          [
            LINE_CN,
            i === 3 ? 'other.test' : target,
            i === 4 ? '203.0.113.0/24' : subnet,
            provider
          ]
        ]
      ]
    ),
    lookups = [],
    lookup = async (host, net) => {
      lookups.push([host, net])
      return address
    },
    opened = [],
    open = async ([, i], apex) => {
      opened.push(apex)
      expect(apex).toBe(sites[i][0])
      if (i === 1) throw Error('zone unavailable')
      return mock(
        [row('v4', 'A', ip), row('v6', 'AAAA', ip6)].map((item) => ({
          ...item,
          name: apex + '.'
        })),
        []
      )
    }
  try {
    await db.exec(await Bun.file('soft/flat/pg.sql').text())
    await expect(
      flatTick(trace, sites, lookup, open, () => 400)
    ).rejects.toThrow('Incomplete')
    expect(calls).toHaveLength(2)
    expect(lookups).toHaveLength(4)
    expect(opened).toHaveLength(5)
    expect((await db.query('SELECT id FROM flat.source')).rows).toHaveLength(4)
    expect(
      (
        await db.query(
          'SELECT apex FROM flat.route r JOIN flat.zone z ON z.id=r.zone_id WHERE r.err=2'
        )
      ).rows
    ).toEqual([{ apex: sites[1][0] }])
    await flatTick(trace, [], lookup, open, () => 401)
    expect(calls).toHaveLength(3)
    expect((await db.query('SELECT id FROM flat.source')).rows).toEqual([])
  } finally {
    await db.close()
  }
})

test('only mainland and global defaults are configured; updates and duplicate cleanup use one batch each', async () => {
  expect(CN_SUBNET_LI.map(([line]) => line)).toEqual(['CN'])
  expect(LINE_LI).toEqual(['default_view', 'CN'])
  const entries = LINE_LI.map((line) => [line, target, address, false]),
    rows = LINE_LI.flatMap((line, i) => [
      row('v4' + i, 'A', [ip[0]], line),
      row('v6' + i, 'AAAA', ['2606:4700:3030::2'], line),
      row('z' + i, 'A', ip, line)
    ]),
    child = { ...row('child', 'A', ip, LINE_CN), name: 'sub.' + name },
    writes = [],
    req = mock(rows, writes)
  rows.push(child)
  let reads = 0
  expect(
    await flatSync(
      async (method, ...args) => {
        if (method === 'GET') ++reads
        return req(method, ...args)
      },
      domain,
      entries,
      () => true,
      0
    )
  ).toEqual([null, null])
  expect(reads).toBe(3)
  expect(writes.map(([method, path]) => [method, path])).toEqual([
    ['PUT', ''],
    ['DELETE', '']
  ])
  expect(writes[0][2].recordsets).toHaveLength(4)
  expect(writes[1][2].recordset_ids).toEqual(['z0', 'z1'])
  expect(rows.at(-1)).toEqual(child)
  await flatSync(req, domain, entries, () => true, 0)
  expect(writes).toHaveLength(2)
})

test('a failed write does not block duplicate cleanup on the other default line', async () => {
  const rows = [
      row('extra', 'A', ip, LINE_DEFAULT),
      row('ok', 'A', ip, LINE_DEFAULT)
    ],
    writes = [],
    req = mock(rows, writes),
    errors = await flatSync(
      async (method, ...args) => {
        if (method === 'POST') throw Error('batch rejected')
        return req(method, ...args)
      },
      domain,
      [
        [LINE_CN, target, [ip, []], false],
        [LINE_DEFAULT, target, [ip, []], false]
      ],
      () => true,
      0
    )
  expect(errors[0].message).toBe('batch rejected')
  expect(errors[1]).toBeNull()
  expect(rows.map((r) => r.id)).toEqual(['extra'])
})

test('an unhealthy candidate blocks replacement and cleanup without blocking another line', async () => {
  const db = new PGlite(),
    sql = sqlWrap(db),
    rows = [
      row('live', 'CNAME', [target]),
      row('extra', 'A', [ip[0]], LINE_DEFAULT),
      row('old', 'AAAA', ip6, LINE_DEFAULT)
    ],
    writes = [],
    req = mock(rows, writes),
    tick = (minute, check) =>
      flatTick(
        sql,
        config,
        async (_, net) => (net ? address : [[ip[1]], ip6]),
        async () => req,
        () => minute,
        check
      )
  try {
    await db.exec(await Bun.file('soft/flat/pg.sql').text())
    await expect(
      tick(100, (_, [v4]) => {
        if (v4.length > 1) throw Error('bad TLS')
        return true
      })
    ).rejects.toThrow('Incomplete')
    expect(rows.find((r) => r.id === 'live').type).toBe('CNAME')
    expect(writes.map(([verb, path]) => [verb, path])).toEqual([['PUT', '']])
    expect(
      (await db.query("select err,next_ts from flat.route where line='CN'"))
        .rows
    ).toEqual([{ err: 3, next_ts: 101 }])
    await tick(101, async () => true)
    expect(rows.find((r) => r.id === 'live').type).toBe('A')
    expect(
      rows.find((r) => r.type === 'AAAA' && r.line === LINE_CN).records
    ).toEqual(ip6)
    let checks = 0
    await tick(103, async () => {
      ++checks
      return false
    })
    expect(checks).toBe(0)
  } finally {
    await db.close()
  }
}, 15000)

test('failure before writing leaves duplicates and both record families intact', async () => {
  const rows = [row('a', 'A', ip), row('z', 'A', ip), row('v6', 'AAAA', ip6)],
    writes = []
  const [error] = await flatSync(
    mock(rows, writes),
    domain,
    [[LINE_CN, target, [ip, []], true]],
    async () => {
      throw Error('bad TLS')
    },
    0
  )
  expect(error.cause.message).toBe('bad TLS')
  expect(writes).toEqual([])
  expect(rows.length).toBe(3)
})

test('a manual DNS edit during HTTPS verification blocks only that line', async () => {
  const alias = row('live', 'CNAME', [target]),
    row_li = [alias, row('default', 'A', [ip[0]], LINE_DEFAULT)],
    write_li = [],
    [cn, global] = await flatSync(
      mock(row_li, write_li),
      domain,
      [LINE_CN, LINE_DEFAULT].map((line) => [line, target, [ip, []], false]),
      () => {
        alias.description = 'manual'
        return true
      },
      0
    )
  expect(cn).toBeInstanceOf(Error)
  expect(global).toBeNull()
  expect(alias.type).toBe('CNAME')
  expect(row_li[1].records).toEqual(ip)
  expect(write_li).toHaveLength(1)
})
