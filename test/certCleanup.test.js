import { expect, test } from 'bun:test'
import { EDGE_ONE } from 'conf/site/_.js'
import { CDN_CLEAN } from 'lib/cdn/provider.js'
import { open } from 'lib/cloud/aliyun/esa.js'
import clean from 'lib/cloud/tencent/ssl/clean.js'
import tencent from 'lib/cloud/tencent/api.js'
import cleanup from '../cf/ops/src/cert/cdn/cleanup.js'
import { cleanupConfig, secretBinder } from '../tool/lib/site/cf/secret.js'

const zone = 'example.org',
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
        current: 'new',
        deletes: [],
        row: {
          CertificateId: 'old',
          Alias: 'ops-' + domain,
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
          if (CertIds) expect(CertIds).toEqual(['old'])
          return { TotalCount: 1, Certificates: [state.row] }
        },
        DeleteCertificate: async (params) => {
          state.deletes.push(params)
        }
      }
    return { state, client }
  }

test('ESA only deletes a replaced managed upload without a database', async () => {
  const { call, deleted } = esa(),
    sites = [
      [zone, null, [['aliyun', 'esa', 'demo', [], () => open('', '', call)]]]
    ]
  await cleanup(day, undefined, sites)
  await cleanup(day, undefined, sites)
  expect(deleted).toEqual(['before'])
})

test('ESA skips incomplete replacements and changed fingerprints on recheck', async () => {
  const { call, deleted, rows } = esa(),
    run = async (fn) => open('', '', fn)[CDN_CLEAN](day, new Set([zone]))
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

test('EdgeOne only submits a checked delete for an automatic route', async () => {
  const { client, state } = edge(),
    routes = [
      [domain, 1, EDGE_ONE, true, 'demo'],
      [domain, 2, EDGE_ONE, true, 'demo'],
      ['manual', 1, EDGE_ONE, 'manual.example.org', 'demo'],
      ['disabled', 1, EDGE_ONE, null, 'demo']
    ],
    conf = await cleanupConfig(
      [[domain, null, null, null, routes, null, null, null, zone]],
      async () => ({ ACCOUNT: 'demo', default: ['id', 'key'] })
    ),
    run = () => cleanup(day + 86400000, JSON.stringify(conf), [], () => client)
  expect(conf[1]).toEqual([[0, zone, domain]])
  await run()
  expect(state.deletes).toEqual([
    { CertificateId: 'old', IsCheckResource: true }
  ])
})

test('Tencent keeps shared, bound, unexpired and unknown certificates', async () => {
  const { client, state } = edge(),
    run = () => clean(day + 86400000, [[[]], [[0, zone, domain]]], () => client)
  for (const patch of [
    { CertSANs: ['*.' + zone] },
    { SubjectAltName: ['other.example.org'] },
    { BoundResource: ['cdn'] },
    { Status: 1 },
    { CertEndTime: 'invalid' },
    { CertEndTime: '2026-02-31 00:00:00' },
    { CertSANs: null },
    { Alias: 'manual' },
    { CertificateId: 'new' }
  ]) {
    const before = state.row
    state.row = { ...before, ...patch }
    await run()
    state.row = before
  }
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

test('one SSL scan per account even with multiple sites and a failing account', async () => {
  const { client, state } = edge(),
    scopes = [
      [0, zone, 'a.' + zone],
      [1, zone, domain],
      [1, zone, 'other.' + zone]
    ],
    scans = []
  await clean(day + 86400000, [[['bad'], ['good']], scopes], (acct) => ({
    ...client,
    DescribeCertificates: async (args) => {
      if (!args.CertIds) {
        scans.push(acct)
        expect(args.CertificateStatus).toEqual([3])
      }
      if (acct === 'bad') throw Error('unavailable')
      return client.DescribeCertificates(args)
    }
  }))
  expect(scans).toEqual(['bad', 'good'])
  expect(state.deletes).toEqual([
    { CertificateId: 'old', IsCheckResource: true }
  ])
})

test('the SSL detail must still identify the same managed certificate', async () => {
  const { client, state } = edge(),
    read = client.DescribeCertificates
  client.DescribeCertificates = async (args) => {
    if (args.CertIds) state.row.Alias = 'manual'
    return read(args)
  }
  await clean(day + 86400000, [[[]], [[0, zone, domain]]], () => client)
  expect(state.deletes).toEqual([])
})

test('deployment validates size and defers a single secret patch only for a missing worker', async () => {
  const sent = [],
    entries = [
      ['OPS_CONFIG', []],
      ['CERT_CLEAN', [[], []]]
    ]
  expect(() =>
    secretBinder('demo', [['OPS_CONFIG', '界'.repeat(2000)]])
  ).toThrow('limit')
  const bind = secretBinder('demo', entries, async (_, path, method, body) => {
    if (!method) throw Object.assign(Error(), { status: 404, apiCode: 10007 })
    sent.push([path, method, body])
    throw Error('simulated failure')
  })
  const first = await bind('test', 'demo')
  expect(sent).toHaveLength(0)
  await expect(first()).rejects.toThrow('simulated failure')
  expect(sent).toEqual([
    [
      '/accounts/demo/workers/scripts/demo/secrets-bulk',
      'PATCH',
      {
        secrets: {
          OPS_CONFIG: { name: 'OPS_CONFIG', type: 'secret_text', text: '[]' },
          CERT_CLEAN: {
            name: 'CERT_CLEAN',
            type: 'secret_text',
            text: '[[],[]]'
          }
        }
      }
    ]
  ])
  await expect(
    secretBinder('demo', entries, async () => {
      throw Error('denied')
    })('test', 'demo')
  ).rejects.toThrow('denied')
})
