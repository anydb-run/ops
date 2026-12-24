import { expect, test } from 'bun:test'
import { B2_HISTORY_DAYS } from 'conf/site/_/base.js'
import { bucketEnsure } from 'lib/cloud/backblaze/b2/bucket.js'
import edgeCert from '../tool/lib/site/edgeCert.js'
import edge from '../tool/lib/site/cf/edge.js'
import { edgeHost } from '../tool/lib/site/edgeOne.js'

test('create an absent public bucket once and never repurpose private storage', async () => {
  const buckets = [],
    writes = [],
    request = async (action, body) => {
      if (action === 'list_buckets') return { buckets }
      writes.push(action)
      buckets.push(body)
    }
  await bucketEnsure(request, 'demo', B2_HISTORY_DAYS, false)
  expect(writes).toEqual([])
  await bucketEnsure(request, 'demo', B2_HISTORY_DAYS, true)
  await bucketEnsure(request, 'demo', B2_HISTORY_DAYS, true)
  expect(writes).toEqual(['create_bucket'])
  expect(buckets[0].lifecycleRules[0].daysFromHidingToDeleting).toBe(1)
  buckets[0].bucketType = 'allPrivate'
  await expect(
    bucketEnsure(request, 'demo', B2_HISTORY_DAYS, true)
  ).rejects.toThrow('public bucket')
  expect(writes).toHaveLength(1)
})

test('only return the mainland CNAME after origin, ownership and TLS are ready', async () => {
  const name = '0.example.org',
    origin = 'demo.s3.eu-central-003.backblazeb2.com',
    row = {
      DomainName: name,
      DomainStatus: 'online',
      IdentificationStatus: 'finished',
      OriginDetail: {
        OriginType: 'IP_DOMAIN',
        Origin: origin,
        HostHeader: origin
      },
      OriginProtocol: 'HTTPS',
      HttpsOriginPort: 443,
      Cname: 'cdn.example.net',
      Certificate: { Mode: 'eofreecert_manual', List: [] }
    },
    client = {
      DescribeZones: () => ({
        TotalCount: 1,
        Zones: [
          {
            ZoneName: 'example.org',
            Type: 'partial',
            CnameStatus: 'finished',
            ActiveStatus: 'active',
            Area: 'global',
            ZoneId: 'test'
          }
        ]
      }),
      DescribeAccelerationDomains: () => ({
        TotalCount: 1,
        AccelerationDomains: [row]
      })
    },
    run = () =>
      edgeHost(
        client,
        'example.org',
        name,
        'https://s3.eu-central-003.backblazeb2.com/demo',
        true
      )
  expect(await run()).toBeUndefined()
  row.Certificate.List.push({
    Status: 'deployed',
    ExpireTime: '2099-01-01T00:00:00Z'
  })
  expect(await run()).toBe(row.Cname)
  row.Certificate.Mode = 'disable'
  expect(await run()).toBeUndefined()
  row.Certificate.Mode = 'eofreecert_manual'
  row.ComplianceRestrictions = [{ Reason: 'ICP_RECORD_REQUIRED' }]
  expect(await run()).toBeUndefined()
  row.ComplianceRestrictions = []
  row.OriginDetail.Origin = 'foreign.example'
  await expect(run()).rejects.toThrow('Conflicting')
})

test('a single site cannot move the shared Cloudflare origin', async () => {
  const entry = 'edge.example.org',
    writes = [],
    zone = async (path, method) => {
      if (method) writes.push(method)
      if (path === 'settings/ssl') return { value: 'strict' }
      if (path === 'dns_records?name=' + entry)
        return [
          {
            id: 'record',
            name: entry,
            type: 'CNAME',
            content: 'f001.backblazeb2.com',
            proxied: true,
            comment: 'ops-static'
          }
        ]
      throw Error('unexpected operation')
    }
  await expect(
    edge(
      [zone, null, entry],
      [['0.example.org', ['https://f003.backblazeb2.com/file/demo', null]]],
      true
    )
  ).rejects.toThrow('Preserving shared Cloudflare origin')
  expect(writes).toEqual([])
})

test('waiting on stale EdgeOne responses submits a certificate only once', async () => {
  const name = '0.example.org',
    writes = [],
    client = {
      CheckFreeCertificateVerification: () => ({
        CommonName: name,
        ExpireTime: '2099-01-01T00:00:00Z'
      }),
      ModifyHostsCertificate: ({ Hosts }) => writes.push(Hosts)
    },
    ready = edgeCert(client, 'test', name, 'example.org', null, true)
  for (let i = 0; i < 3; ++i)
    expect(await ready({ Mode: 'disable', List: [] })).toBe(false)
  expect(writes).toEqual([[name]])
  expect(
    await ready({
      Mode: 'eofreecert_manual',
      List: [{ Status: 'deployed', ExpireTime: '2099-01-01T00:00:00Z' }]
    })
  ).toBe(true)
})
