import { expect, test } from 'bun:test'
import clean from 'lib/cloud/aliyun/cas/clean.js'
import esa from 'lib/cloud/aliyun/esa/list.js'
import ssl from 'lib/cloud/tencent/ssl/list.js'

test('ESA requests only consumed pages and normalizes UTC and unknown bindings', async () => {
  const calls = [],
    read = async (_, params) => {
      calls.push(Object.fromEntries(params).PageNumber)
      return {
        TotalCount: 21,
        Result: Array.from({ length: 20 }, (_, i) => ({
          Id: String(i),
          Type: 'upload',
          FingerprintSha256: 'AA:BB',
          NotAfter: '2026-01-01 00:00:00'
        }))
      }
    },
    pages = esa(read, 1, new Set(['0']))
  expect(calls).toEqual([])
  for await (const page of pages) {
    expect(page).toHaveLength(20)
    expect(page[0].slice(0, 5)).toEqual([
      '0',
      'aabb',
      Date.UTC(2026, 0, 1),
      null,
      true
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
              CertEndTime: '2026-01-01 08:00:00',
              BoundResource: Offset ? ['cdn'] : undefined
            })
          )
        }
      }
    }
  const sizes = []
  for await (const rows of ssl(client, 0, new Set(['20']))) {
    sizes.push(rows.length)
    const [id, fp, expires, bound, managed] = rows[0]
    expect([fp, expires]).toEqual([null, Date.UTC(2026, 0, 1)])
    expect(bound).toBe(id === '20' ? true : null)
    expect(managed).toBe(id === '20')
  }
  expect(sizes).toEqual([20, 1])
  expect(calls).toEqual([0, 20])
})

test('CAS deletion does not skip shifted records and keeps unowned certificates', async () => {
  const ids = Array.from({ length: 101 }, (_, i) => i + 1),
    owned = new Set(ids.slice(1)),
    call = async (_, action, version, params) => {
      const { CurrentPage, ShowSize, CertId } = Object.fromEntries(params)
      if (action === 'ListUserCertificateOrder') {
        const start = (CurrentPage - 1) * ShowSize
        return {
          TotalCount: ids.length,
          CertificateOrderList: ids
            .slice(start, start + ShowSize)
            .map((CertificateId) => ({ CertificateId, CertEndTime: 1 }))
        }
      }
      if (action === 'ListCloudResources') return { Data: [] }
      if (action === 'DescribeCdnHttpsDomainList')
        return { CertInfos: { CertInfo: [] } }
      if (action !== 'DeleteUserCertificate' || !ids.includes(CertId))
        throw Error('unexpected request')
      ids.splice(ids.indexOf(CertId), 1)
    }
  expect(await clean(call, 2, owned)).toEqual([100, 1])
  expect(ids).toEqual([1])
  expect(await clean(call, 2, owned)).toEqual([0, 1])
})

test('an incomplete page fails before a partial inventory can be used', async () => {
  const next = esa(async () => ({ TotalCount: 3, Result: [] }), 1).next()
  await expect(next).rejects.toThrow('Incomplete')
})
