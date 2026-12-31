import { expect, test } from 'bun:test'
import clean from 'lib/cloud/aliyun/cas/clean.js'
import esa from 'lib/cloud/aliyun/esa/list.js'
import ssl from 'lib/cloud/tencent/ssl/list.js'

test('ESA requests only consumed pages and normalizes UTC and upload labels', async () => {
  const calls = [],
    read = async (_, params) => {
      calls.push(Object.fromEntries(params).PageNumber)
      return {
        TotalCount: 21,
        Result: Array.from({ length: 20 }, (_, i) => ({
          Id: String(i),
          Type: 'upload',
          Name: 'ops-example.test',
          FingerprintSha256: 'AA:BB',
          NotAfter: '2026-01-01 00:00:00'
        }))
      }
    },
    pages = esa(read, 1)
  expect(calls).toEqual([])
  for await (const page of pages) {
    expect(page).toHaveLength(20)
    expect(page[0]).toEqual([
      '0',
      'aabb',
      'ops-example.test',
      undefined,
      [],
      null,
      Date.UTC(2026, 0, 1)
    ])
    break
  }
  expect(calls).toEqual([1])
})

test('Tencent SSL uses offsets and keeps absent binding data unknown', async () => {
  const calls = [],
    client = {
      DescribeCertificates: async ({ Offset, Limit }) => {
        calls.push(Offset)
        return {
          TotalCount: 21,
          Certificates: Array.from(
            { length: Math.min(21 - Offset, Limit) },
            (_, i) => ({
              CertificateId: String(Offset + i),
              Status: 3,
              Domain: 'a.test',
              CertSANs: ['a.test'],
              Alias: Offset ? 'ops-a.test' : 'manual',
              CertEndTime: '2026-01-01 08:00:00',
              BoundResource: Offset ? ['cdn'] : undefined
            })
          )
        }
      }
    }
  const sizes = []
  for await (const rows of ssl(client)) {
    sizes.push(rows.length)
    const [id, expires, bound, managed] = rows[0]
    expect(expires).toBe(Date.UTC(2026, 0, 1))
    expect(bound).toBe(id === '20' ? true : null)
    expect(managed).toBe(id === '20' ? 'a.test' : null)
  }
  expect(sizes).toEqual([1, 20])
  expect(calls).toEqual([0, 20, 0])
})

test('CAS deletion does not skip shifted records and keeps unowned certificates', async () => {
  const ids = Array.from({ length: 101 }, (_, i) => i + 1),
    owned = new Set(['example.org']),
    call = async (_, action, version, params) => {
      const { CurrentPage, ShowSize, CertId } = Object.fromEntries(params)
      if (action === 'ListUserCertificateOrder') {
        const start = (CurrentPage - 1) * ShowSize
        return {
          TotalCount: ids.length,
          CertificateOrderList: ids
            .slice(start, start + ShowSize)
            .map((CertificateId) => ({
              CertificateId,
              Upload: true,
              Expired: true,
              Name:
                CertificateId === 1
                  ? 'manual'
                  : 'ops-example.org-1234567890123',
              CommonName: 'example.org',
              Sans: '*.example.org'
            }))
        }
      }
      if (action === 'ListCloudResources') return { Total: 0, Data: [] }
      if (action === 'DescribeCdnHttpsDomainList')
        return { TotalCount: 0, CertInfos: { CertInfo: [] } }
      if (action !== 'DeleteUserCertificate' || !ids.includes(CertId))
        throw Error('unexpected request')
      ids.splice(ids.indexOf(CertId), 1)
    }
  await clean(call, owned)
  expect(ids).toEqual([1])
  await clean(call, owned)
  expect(ids).toEqual([1])
})

test('an incomplete page fails before a partial inventory can be used', async () => {
  const next = esa(async () => ({ TotalCount: 3, Result: [] }), 1).next()
  await expect(next).rejects.toThrow('Incomplete')
})

test('CAS refuses an incomplete cloud binding inventory', async () => {
  const writes = []
  await expect(
    clean(
      async (_, action) => {
        if (action === 'ListUserCertificateOrder')
          return {
            TotalCount: 1,
            CertificateOrderList: [
              {
                Name: 'ops-example.org-1234567890123',
                CommonName: 'example.org',
                Sans: '*.example.org',
                CertificateId: 13,
                Expired: true,
                Upload: true
              }
            ]
          }
        if (action === 'ListCloudResources') return { Total: 1, Data: [] }
        writes.push(action)
      },
      new Set(['example.org'])
    )
  ).rejects.toThrow('Incomplete')
  expect(writes).toEqual([])
})
