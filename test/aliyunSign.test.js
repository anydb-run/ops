import { describe, expect, test } from 'bun:test'
import { derToPem } from 'lib/acme/b64.js'
import {
  derBitStr,
  derInt,
  derOid,
  derSeq,
  derTag,
  derUtf8
} from 'lib/acme/derEncode.js'
import { certFingerprint } from 'lib/acme/x509.js'
import aliCasExpiredClean from 'lib/cloud/aliyun/casClean.js'
import aliCdnHttpsLi from 'lib/cloud/aliyun/cdnHttpsLi.js'
import aliCdnSync from 'lib/cloud/aliyun/cdnSync.js'
import { aliyunDnsChallenge } from 'lib/cloud/aliyun/dnsFetch.js'
import { acs3Body, acs3Headers } from 'lib/cloud/aliyun/sign.js'
import domainMatch from 'lib/dns/domainMatch.js'

const hdrVal = (hdr_li, name) => hdr_li.find(([k]) => k === name)?.[1],
  makeCert = (cn) => {
    const enc = new TextEncoder()
    return derToPem(
      derSeq([
        derSeq([
          derTag(0xa0, derInt(Uint8Array.of(2))),
          derInt(Uint8Array.of(1)),
          derSeq([derOid([0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02])]),
          derSeq([derUtf8(cn)]),
          derSeq([
            derTag(0x17, enc.encode('261221000000Z')),
            derTag(0x17, enc.encode('270321000000Z'))
          ])
        ]),
        derSeq([derOid([0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02])]),
        derBitStr(Uint8Array.of(1))
      ]),
      'CERTIFICATE'
    )
  }

describe('domainMatch', () => {
  test('matches apex and single-level subdomains only', () => {
    expect(domainMatch('anydb.run', 'anydb.run')).toBe(true)
    expect(domainMatch('anydb.run', 'cdn.anydb.run')).toBe(true)
    expect(domainMatch('ANYDB.RUN.', 'CDN.anydb.run.')).toBe(true)
    expect(domainMatch('anydb.run', 'a.b.anydb.run')).toBe(false)
    expect(domainMatch('anydb.run', 'notanydb.run')).toBe(false)
  })
})

describe('aliyun ACS3 signer and DNS challenge', () => {
  test('sorts and RFC3986 encodes body and builds ACS3 header tuples', async () => {
    const body = acs3Body([
        ['Z', "a'b(c)*"],
        ['A', 1],
        ['Skip', undefined]
      ]),
      hdr = await acs3Headers(
        'AK1',
        'SK1',
        'cdn.aliyuncs.com',
        'DescribeUserDomains',
        '2018-05-10',
        body,
        new Date('2026-12-21T05:00:00.000Z'),
        'nonce-1'
      )
    expect(body).toBe('A=1&Z=a%27b%28c%29%2A')
    expect(Array.isArray(hdr)).toBe(true)
    expect(hdrVal(hdr, 'content-type')).toBe(
      'application/x-www-form-urlencoded'
    )
    expect(hdrVal(hdr, 'x-acs-date')).toBe('2026-12-21T05:00:00Z')
    expect(hdrVal(hdr, 'authorization')).toStartWith(
      'ACS3-HMAC-SHA256 Credential=AK1,SignedHeaders=content-type;host;x-acs-action;x-acs-content-sha256;x-acs-date;x-acs-signature-nonce;x-acs-version,Signature='
    )
  })

  test('aliyunDnsChallenge cleans TXT/CNAME and adds TXT values', async () => {
    const call_li = [],
      callFn = async (_ak, _sk, action, param_li) => {
        call_li.push([action, param_li])
        if (action === 'DescribeDomainRecords') {
          return {
            DomainRecords: {
              Record: [
                {
                  RecordId: 'r1',
                  RR: '_acme-challenge',
                  Type: 'TXT',
                  Value: 'old'
                },
                {
                  RecordId: 'r2',
                  RR: '_acme-challenge',
                  Type: 'CNAME',
                  Value: 'old.cname'
                },
                { RecordId: 'r3', RR: 'www', Type: 'TXT', Value: 'keep' }
              ]
            }
          }
        }
        return {}
      },
      [txtSet] = aliyunDnsChallenge('AK', 'SK', callFn)
    await txtSet('anydb.run', '_acme-challenge', ['v1', 'v2'])
    expect(
      call_li
        .filter(([a]) => a === 'DeleteDomainRecord')
        .map(([, p]) => p[0][1])
    ).toEqual(['r1', 'r2'])
    expect(
      call_li
        .filter(([a]) => a === 'AddDomainRecord')
        .map(([, p]) => p.find(([k]) => k === 'Value')?.[1])
    ).toEqual(['v1', 'v2'])
  })
})

describe('aliyun CDN sync and CAS cleanup', () => {
  test('tolerates NoHttpsDomain error', async () => {
    const res = aliCdnHttpsLi(async () => {
      const err = new Error('no https')
      err.code = 'NoHttpsDomain'
      throw err
    })
    expect((await res.next()).done).toBe(true)
  })

  test('skips identical cert, binds updated domain, unbinds expired unmanaged domain', async () => {
    const same_crt = makeCert('same'),
      new_crt = makeCert('new'),
      set_li = [],
      callFn = async (_host, action, _ver, param_li) => {
        if (action === 'DescribeUserDomains') {
          return {
            Domains: {
              PageData: [
                { DomainName: 'same.anydb.run', DomainStatus: 'online' },
                { DomainName: 'cdn.anydb.run', DomainStatus: 'online' },
                { DomainName: 'old.managed.run', DomainStatus: 'online' },
                { DomainName: 'dead.other.run', DomainStatus: 'online' },
                { DomainName: 'off.anydb.run', DomainStatus: 'offline' }
              ]
            }
          }
        }
        if (action === 'DescribeCdnHttpsDomainList') {
          return {
            CertInfos: {
              CertInfo: [
                {
                  DomainName: 'same.anydb.run',
                  CertStatus: 'ok',
                  CertName: 'c-same'
                },
                {
                  DomainName: 'cdn.anydb.run',
                  CertStatus: 'ok',
                  CertName: 'c-old'
                },
                {
                  DomainName: 'old.managed.run',
                  CertStatus: 'expired',
                  CertName: 'c-m'
                },
                {
                  DomainName: 'dead.other.run',
                  CertStatus: 'expired',
                  CertName: 'c-dead'
                }
              ]
            }
          }
        }
        if (action === 'DescribeCdnCertificateDetail') {
          const name = param_li[0][1]
          return { Cert: name === 'c-same' ? same_crt : new_crt }
        }
        if (action === 'SetCdnDomainSSLCertificate') {
          set_li.push(param_li)
          return {}
        }
        return {}
      },
      res = await aliCdnSync(callFn, 'anydb.run', same_crt, 'KEY', [
        'anydb.run',
        'managed.run'
      ])
    expect(await certFingerprint(same_crt)).not.toBe(
      await certFingerprint(new_crt)
    )
    expect(res).toEqual([1, 1, 1])
    expect(set_li.length).toBe(2)
    expect(hdrVal(set_li[0], 'DomainName')).toBe('cdn.anydb.run')
    expect(hdrVal(set_li[0], 'SSLProtocol')).toBe('on')
    expect(hdrVal(set_li[1], 'DomainName')).toBe('dead.other.run')
    expect(hdrVal(set_li[1], 'SSLProtocol')).toBe('off')
  })

  test('deletes expired unbound CAS certs and skips bound or active certs', async () => {
    const deleted_li = [],
      now_ms = Date.UTC(2026, 11, 21, 0, 0, 0),
      callFn = async (_host, action, _ver, param_li) => {
        if (action === 'DescribeCdnHttpsDomainList') {
          return {
            CertInfos: {
              CertInfo: [
                {
                  DomainName: 'a.run',
                  CertStatus: 'expired',
                  CertName: 'bound-by-name'
                }
              ]
            }
          }
        }
        if (action === 'ListCloudResources') {
          return { Data: [{ CertId: 102 }] }
        }
        if (action === 'ListUserCertificateOrder') {
          return {
            CertificateOrderList: [
              {
                CertificateId: 101,
                Name: 'free-exp',
                CertEndTime: now_ms - 1000
              },
              {
                CertificateId: 102,
                Name: 'bound-id',
                CertEndTime: now_ms - 1000
              },
              {
                CertificateId: 103,
                Name: 'bound-by-name',
                CertEndTime: now_ms - 1000
              },
              {
                CertificateId: 104,
                Name: 'future',
                CertEndTime: now_ms + 9999
              },
              { CertificateId: 105, Name: 'in-use', CertEndTime: now_ms - 1000 }
            ]
          }
        }
        if (action === 'DeleteUserCertificate') {
          const id = param_li[0][1]
          if (id === 105) {
            const err = new Error('certificate is in use')
            err.code = 'CertInUse'
            throw err
          }
          deleted_li.push(id)
          return {}
        }
        return {}
      },
      res = await aliCasExpiredClean(callFn, now_ms)
    expect(deleted_li).toEqual([101])
    expect(res).toEqual([1, 4])
  })
})
