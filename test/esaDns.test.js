import { expect, test } from 'bun:test'
import { LINE_CN, LINE_DEFAULT } from 'conf/cloud/huawei/dns.js'
import { dnsLineEmpty, dnsSync } from 'lib/cloud/huawei/dns/record.js'

const DOMAIN = 'example.org',
  AUTH = '_esaauth.' + DOMAIN,
  EDGE = 'edge.example.net',
  CNAME = [[DOMAIN, 'CNAME', EDGE]],
  rowMake = (id, name, type, ...value_li) => ({
    id,
    name: name + '.',
    type,
    records: value_li,
    status: 'ACTIVE',
    line: 'default_view',
    ttl: 300
  }),
  cname = (id, value = EDGE) => rowMake(id, DOMAIN, 'CNAME', value),
  mock = (row_li, write_li) => async (method, path, body) => {
    if (method === 'GET') return { recordsets: structuredClone(row_li) }
    write_li.push([method, path])
    const index = row_li.findIndex((row) => row.id === path.slice(1))
    if (index < 0) throw new Error('Unexpected DNS write')
    if (method === 'DELETE') row_li.splice(index, 1)
    else if (method === 'PUT') Object.assign(row_li[index], body)
    else throw new Error('Unexpected DNS method')
  }

test('CNAME keeps one matching target and leaves other lines and system records alone', async () => {
  const row_li = [
      cname('c'),
      { ...cname('a', 'old.example.net.'), description: 'ops-esa' },
      cname('b', EDGE.toUpperCase() + '.'),
      { ...cname('d'), line: 'region', weight: 2 },
      { ...rowMake('n', DOMAIN, 'NS', 'ns.example.net.'), default: true }
    ],
    write_li = [],
    req = mock(row_li, write_li)
  expect(await dnsSync(req, CNAME, false)).toBe(1)
  expect(write_li).toEqual([])
  row_li.reverse()
  await dnsSync(req, CNAME, true)
  expect(write_li).toEqual([
    ['DELETE', '/a'],
    ['DELETE', '/c']
  ])
  expect(row_li.map((row) => row.id)).toEqual(['n', 'd', 'b'])
  expect(await dnsSync(req, CNAME, true)).toBe(0)
})

test('TXT preserves independent values, merges duplicates, and recovers after an interrupted delete', async () => {
  const row_li = [
      rowMake('b', AUTH, 'TXT', '"other"', '"verify"'),
      rowMake('a', AUTH, 'TXT', '"keep"', 'verify', '"verify"')
    ],
    desired_li = [[AUTH, 'TXT', 'verify']],
    write_li = [],
    req = mock(row_li, write_li)
  await expect(
    dnsSync(
      (method, ...arg_li) => {
        if (method === 'DELETE') throw new Error('interrupted')
        return req(method, ...arg_li)
      },
      desired_li,
      true
    )
  ).rejects.toThrow('interrupted')
  expect(row_li[1].records).toEqual(['"keep"', '"verify"', '"other"'])
  await dnsSync(req, desired_li, true)
  expect(await dnsSync(req, desired_li, true)).toBe(0)
  expect(write_li).toEqual([
    ['PUT', '/a'],
    ['DELETE', '/b']
  ])
  expect(row_li).toHaveLength(1)
})

test('conflicting, weighted, protected and ambiguous records block all writes', async () => {
  for (const item of [
    cname('a'),
    cname('b', 'other.example.net'),
    { ...cname('b'), weight: 0 },
    { ...cname('b'), tags: ['keep'] },
    { ...cname('b'), status: 'PENDING_UPDATE' }
  ]) {
    const write_li = [],
      req = mock([cname('a'), item], write_li)
    await expect(dnsSync(req, CNAME, true)).rejects.toThrow()
    expect(write_li).toEqual([])
  }
})

test('a concurrent change to the last duplicate cancels every deletion', async () => {
  const row_li = [cname('a'), cname('b'), cname('c')],
    write_li = [],
    req = mock(row_li, write_li)
  let read = 0
  await expect(
    dnsSync(
      (method, ...arg_li) => {
        if (method === 'GET' && ++read === 2) row_li[2].description = 'changed'
        return req(method, ...arg_li)
      },
      CNAME,
      true
    )
  ).rejects.toThrow('changed')
  expect(write_li).toEqual([])
})

test('MX and TXT records at the same host survive CNAME cleanup', async () => {
  const mx = rowMake('mx', DOMAIN, 'MX', '10 mail.example.net.'),
    txt = rowMake('txt', DOMAIN, 'TXT', '"keep"'),
    row_li = [mx, cname('a'), txt, cname('b')],
    write_li = [],
    req = mock(row_li, write_li)
  await dnsSync(req, CNAME, true)
  expect(write_li).toEqual([['DELETE', '/b']])
  expect(row_li).toEqual([mx, cname('a'), txt])
  expect(await dnsSync(req, CNAME, true)).toBe(0)
})

test('deduplication retains the managed ID for a later target rotation', async () => {
  const row_li = [cname('a'), { ...cname('b'), description: 'ops-esa' }],
    write_li = [],
    req = mock(row_li, write_li),
    next_li = [[DOMAIN, 'CNAME', 'new.example.net']]
  await dnsSync(req, CNAME, true)
  await dnsSync(req, next_li, true)
  expect(await dnsSync(req, next_li, true)).toBe(0)
  expect(write_li).toEqual([
    ['DELETE', '/a'],
    ['PUT', '/b']
  ])
})

test('Huaweicloud keeps CN and default records independent across updates', async () => {
  const row_li = [
      { ...cname('cn'), line: 'CN', weight: 1, description: 'ops-site' },
      { ...cname('default'), description: 'ops-esa' }
    ],
    writes = [],
    req = mock(row_li, writes),
    desired = [
      [DOMAIN, 'CNAME', EDGE, LINE_CN],
      [DOMAIN, 'CNAME', 'new.example.net', LINE_DEFAULT]
    ]
  await dnsSync(req, desired, true)
  expect(writes).toEqual([['PUT', '/default']])
  expect(await dnsSync(req, desired, true)).toBe(0)
  expect(row_li[0].records).toEqual([EDGE])
  row_li.push({ ...row_li[0], id: 'cn2' })
  await expect(dnsSync(req, desired, true)).rejects.toThrow('Conflicting')
  await expect(dnsSync(req, [desired[0], desired[0]], true)).rejects.toThrow(
    'Duplicate'
  )
})

test('a disabled route only falls back if its own address records are absent', async () => {
  const writes = [],
    rows = [
      cname('a'),
      { ...cname('b'), line: LINE_CN, name: 'sub.' + DOMAIN + '.' }
    ]
  const req = mock(rows, writes)
  await dnsLineEmpty(req, DOMAIN, LINE_CN)
  for (const type of ['CNAME', 'A', 'AAAA']) {
    const stale = { ...cname('c'), type, line: LINE_CN }
    await expect(
      dnsLineEmpty(mock([...rows, stale], writes), DOMAIN, LINE_CN)
    ).rejects.toThrow('existing DNS')
  }
  expect(writes).toEqual([])
})
