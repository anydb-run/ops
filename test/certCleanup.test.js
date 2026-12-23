import { expect, test } from 'bun:test'
import { EDGE_ONE } from 'conf/site/_.js'
import { CDN_CLEAN } from 'lib/cdn/provider.js'
import { open } from 'lib/cloud/aliyun/esa.js'
import clean from 'lib/cloud/tencent/ssl/clean.js'
import tencent from 'lib/cloud/tencent/api.js'
import cleanup from '../cf/ops/src/cert/cdn/cleanup.js'
import { cleanupConfig } from '../tool/lib/site/cf/secret.js'
import setup from './certDb.js'

const [sql, q, sync] = setup(),
  zone = 'example.org',
  domain = 'cdn.' + zone,
  day = Date.UTC(2027, 0, 1),
  esa = () => {
    const deleted = [],
      base = {
        Name: 'ops-' + zone,
        Type: 'upload',
        CommonName: zone,
        SAN: '*.' + zone,
        Status: 'Expired',
        NotAfter: '2026-12-31 00:00:00',
        NotBefore: '2026-01-01 00:00:00',
        FingerprintSha256: 'a'.repeat(64)
      },
      rows = [
        { ...base, Id: 'manual', Name: 'manual' },
        { ...base, Id: 'before' },
        {
          ...base,
          Id: 'after',
          Status: 'OK',
          NotAfter: '2028-02-01 00:00:00',
          FingerprintSha256: 'b'.repeat(64)
        }
      ],
      call = async (action, params, method) => {
        const { Id } = Object.fromEntries(params)
        if (action === 'ListSites')
          return {
            TotalCount: 1,
            Sites: [
              {
                SiteName: zone,
                SiteId: 9,
                Status: 'active',
                AccessType: 'CNAME'
              }
            ]
          }
        if (
          action === 'ListCertificates' &&
          method === 'POST' &&
          Object.fromEntries(params).ValidOnly === false
        )
          return { TotalCount: rows.length, Result: rows }
        if (action === 'GetCertificate' && method === 'POST')
          return { SiteId: 9, Result: rows.find((x) => x.Id === Id) }
        if (action !== 'DeleteCertificate' || method !== 'GET')
          throw Error('Unexpected call')
        deleted.push(Id)
        rows.splice(
          rows.findIndex((x) => x.Id === Id),
          1
        )
        return { SiteId: 9, Id }
      }
    return { call, deleted, rows }
  },
  edge = () => {
    const state = {
        current: 'old',
        result: 0,
        deletes: [],
        row: {
          CertificateId: 'old',
          Domain: domain,
          CertSANs: [domain],
          Status: 3,
          CertEndTime: '2027-01-01 12:00:00'
        }
      },
      client = {
        DescribeZones: async () => ({
          TotalCount: 1,
          Zones: [{ ZoneName: zone, ZoneId: 'z' }]
        }),
        DescribeAccelerationDomains: async () => ({
          TotalCount: 1,
          AccelerationDomains: [
            {
              DomainName: domain,
              DomainStatus: 'online',
              IdentificationStatus: 'finished',
              Certificate: {
                Mode: 'eofreecert_manual',
                List: [
                  {
                    CertId: state.current,
                    Status: 'deployed',
                    ExpireTime: '2027-03-01T00:00:00Z'
                  }
                ]
              }
            }
          ]
        }),
        DescribeCertificates: async ({ CertIds }) => {
          expect(CertIds).toEqual(['old'])
          return { TotalCount: 1, Certificates: [state.row] }
        },
        DeleteCertificate: async (params) => {
          state.deletes.push(params)
          return { TaskId: 'task' }
        },
        DescribeDeleteCertificatesTaskResult: async ({ TaskIds }) => {
          expect(TaskIds).toEqual(['task'])
          return {
            DeleteTaskResult: [
              { TaskId: 'task', CertId: 'old', Status: state.result }
            ]
          }
        }
      }
    return { state, client }
  }

test('ESA daily queue only deletes a replaced managed upload and keeps queued uploads', async () => {
  const { call, deleted } = esa(),
    min = day / 60000 + 17,
    tick = () => cleanup(sql, min * 60000, [[], []]),
    run = () => open('', '', call)[CDN_CLEAN](day, { domain: zone })
  await sync([zone])
  await q("UPDATE cert.service SET name='esa' WHERE name='cdn'")
  await q(
    "INSERT INTO cert.cert(domain_id,crt,key,expire_ts,update_ts) SELECT id,'crt','key',$1,1 FROM cert.domain",
    [min + 100000]
  )
  await tick()
  expect(await q('SELECT state FROM cert.cdn_job')).toEqual([[1]])
  await q('DELETE FROM cert.cdn_job')
  await tick()
  await tick()
  expect(await q('SELECT state FROM cert.cdn_job')).toEqual([[2]])
  await run()
  await run()
  expect(deleted).toEqual(['before'])
})

test('ESA skips incomplete replacements and changed fingerprints on recheck', async () => {
  const { call, deleted, rows } = esa(),
    run = async (fn) => open('', '', fn)[CDN_CLEAN](day, { domain: zone })
  rows[2].SAN = ''
  await run(call)
  rows[2].SAN = '*.' + zone
  await run(async (...args) => {
    const data = await call(...args)
    if (args[0] === 'GetCertificate' && data.Result.Id === 'before')
      data.Result.FingerprintSha256 = 'c'.repeat(64)
    return data
  })
  expect(deleted).toEqual([])
})

test('EdgeOne config, rotation, restart, receipt and lease replay', async () => {
  const { client, state } = edge(),
    routes = [
      [domain, 1, EDGE_ONE, true, 'demo'],
      ['manual', 1, EDGE_ONE, 'manual.example.org', 'demo'],
      ['disabled', 1, EDGE_ONE, null, 'demo']
    ],
    conf = await cleanupConfig(
      [[domain, null, null, null, routes, null, null, null, zone]],
      async () => ({ ACCOUNT: 'demo', default: ['id', 'key'] })
    ),
    run = (min) => cleanup(sql, day + min * 60000, conf, () => client),
    db = async () => q('SELECT tracked,pending FROM cert.edge_cleanup')
  expect(conf[1].length).toBe(1)
  await run(0)
  expect(await db()).toEqual([[['old'], null]])
  state.current = 'new'
  await run(1440)
  await run(1440)
  expect(await db()).toEqual([
    [
      ['new', 'old'],
      ['old', 'task']
    ]
  ])
  await run(1445)
  state.result = 1
  await run(1450)
  expect(await db()).toEqual([[['new'], null]])
  expect(state.deletes).toEqual([
    { CertificateId: 'old', IsCheckResource: true }
  ])
})

test('Tencent keeps shared, bound, unexpired and unknown certificates', async () => {
  const { client, state } = edge(),
    run = (tracked) => clean(client, day + 86400000, { zone, domain, tracked })
  state.current = 'new'
  await run([])
  for (const patch of [
    { CertSANs: ['*.' + zone] },
    { BoundResource: ['cdn'] },
    { Status: 1 },
    { CertEndTime: 'invalid' },
    { CertSANs: null }
  ]) {
    const before = state.row
    state.row = { ...before, ...patch }
    await run(['old'])
    state.row = before
  }
  state.result = 4
  expect(
    await clean(client, day, { tracked: ['old'], pending: ['old', 'task'] })
  ).toEqual([0, 1, ['old'], null, 4])
  expect(state.deletes).toEqual([])
})

test('Tencent uses Worker-compatible redirects and never follows a signed redirect', async () => {
  const client = tencent('demo', 'sample', async (_, options) => {
    expect(options.redirect).toBe('manual')
    return new Response(null, {
      status: 302,
      headers: { location: 'https://example.org' }
    })
  })
  await expect(client.DescribeZones({})).rejects.toThrow('DescribeZones failed')
})
