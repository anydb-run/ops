import { expect, test } from 'bun:test'
import record from 'lib/cloud/aliyun/esa/record.js'

const DOMAIN = 'example.org',
  WILD = '*.' + DOMAIN,
  ZONE = 'edge.example.net',
  ORIGIN = 'bucket.oss-cn-test.aliyuncs.com',
  row = (id, name, source = ORIGIN) => ({
    SiteId: 1,
    RecordId: id,
    RecordName: name,
    RecordType: 'CNAME',
    RecordSourceType: 'OSS',
    RecordCname: (name === DOMAIN ? 'apex.' : 'wild.') + ZONE,
    Proxied: true,
    HostPolicy: 'follow_origin_domain',
    BizName: 'web',
    Data: { Value: source },
    AuthConf: { AuthType: 'public' }
  }),
  mock = (row_li, write_li) => {
    const call = async (action, param_li, method) => {
      const p = Object.fromEntries(param_li)
      if (action === 'ListRecords') {
        expect(p.RecordMatchType).toBe('exact')
        const found_li = row_li.filter(
          (item) => item.RecordName === p.RecordName
        )
        return { Records: found_li, TotalCount: found_li.length }
      }
      expect(method).toBe('POST')
      write_li.push([action, p.RecordId ?? p.RecordName])
      const index = row_li.findIndex((item) => item.RecordId === p.RecordId)
      if (action === 'DeleteRecord') {
        expect(index).toBeGreaterThanOrEqual(0)
        row_li.splice(index, 1)
        return
      }
      expect(JSON.parse(p.Data).Value).toBe(ORIGIN)
      if (action === 'CreateRecord')
        row_li.push(row(100 + row_li.length, p.RecordName))
      else if (action === 'UpdateRecord')
        row_li[index] = row(p.RecordId, row_li[index].RecordName)
      else throw new Error(action)
    }
    return (apply = true) =>
      record(call, 1, ZONE, [DOMAIN, WILD], ORIGIN, apply)
  }

test('uses the current per-name ESA targets, creates only the missing wildcard and follows rotation', async () => {
  const row_li = [row(1, DOMAIN)],
    write_li = [],
    sync = mock(row_li, write_li)
  await sync(false)
  expect(write_li).toHaveLength(0)
  const desired_li = await sync()
  expect(desired_li).toEqual([
    [DOMAIN, 'CNAME', 'apex.' + ZONE],
    [WILD, 'CNAME', 'wild.' + ZONE]
  ])
  row_li[0].RecordCname = 'New.' + ZONE + '.'
  const next_li = await sync()
  expect(next_li[0][2]).toBe('new.' + ZONE)
  expect(write_li).toEqual([['CreateRecord', WILD]])
  row_li[0].Proxied = false
  await sync()
  expect(write_li.at(-1)).toEqual(['UpdateRecord', 1])
})

test('bootstraps both names from the configured origin without a direct DNS record', async () => {
  const write_li = [],
    sync = mock([], write_li)
  await sync()
  await sync()
  expect(write_li).toEqual([
    ['CreateRecord', DOMAIN],
    ['CreateRecord', WILD]
  ])
})

test('an interrupted origin change updates only stale records, even after duplicate cleanup', async () => {
  const old = 'old.oss-cn-test.aliyuncs.com',
    row_li = [row(1, DOMAIN), row(2, WILD, old), row(3, WILD, old)],
    write_li = [],
    sync = mock(row_li, write_li)
  await sync(false)
  expect(write_li).toHaveLength(0)
  await sync()
  await sync()
  expect(row_li.map((item) => item.Data.Value)).toEqual([ORIGIN, ORIGIN])
  expect(write_li).toEqual([
    ['DeleteRecord', 3],
    ['UpdateRecord', 2]
  ])
})

test('removes only identical ESA rows, using a stable survivor and no writes on replay', async () => {
  const row_li = [row(9, DOMAIN), row(2, DOMAIN), row(3, WILD)],
    write_li = [],
    sync = mock(row_li, write_li)
  await sync(false)
  row_li.reverse()
  expect(write_li).toHaveLength(0)
  await sync()
  await sync()
  expect(write_li).toEqual([['DeleteRecord', 9]])
  expect(row_li).toHaveLength(2)
})

test('source, site, target, ID or port conflicts prevent any cleanup', async () => {
  for (const change of [
    { Data: { Value: 'other.example.net' } },
    { SiteId: 2 },
    { RecordCname: 'unrelated.example.org' },
    { RecordId: 3 },
    { HttpsPorts: '8443' }
  ]) {
    const write_li = [],
      sync = mock(
        [
          row(1, DOMAIN),
          row(2, DOMAIN),
          row(3, WILD),
          { ...row(4, WILD), ...change }
        ],
        write_li
      )
    await expect(sync()).rejects.toThrow()
    expect(write_li).toHaveLength(0)
  }
})
