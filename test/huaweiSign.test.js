import { describe, expect, test } from 'bun:test'
import { hwSignHeaders } from 'lib/cloud/huawei/sign.js'

const hdrVal = (hdr_li, name) => hdr_li.find(([k]) => k === name)?.[1]

describe('hwSignHeaders', () => {
  test('generates SDK-HMAC-SHA256 header tuples for GET and POST', async () => {
    const fixed = new Date('2026-12-21T05:00:00.000Z'),
      get_hdr = await hwSignHeaders(
        'TESTAK',
        'TESTSK',
        'GET',
        'https://dns.myhuaweicloud.com/v2/zones?search_mode=equal&name=anydb.run.',
        '',
        fixed
      )
    expect(Array.isArray(get_hdr)).toBe(true)
    expect(hdrVal(get_hdr, 'X-Sdk-Date')).toBe('20261221T050000Z')
    expect(hdrVal(get_hdr, 'Content-Type')).toBeUndefined()
    expect(hdrVal(get_hdr, 'Authorization')).toStartWith(
      'SDK-HMAC-SHA256 Access=TESTAK, SignedHeaders=host;x-sdk-date, Signature='
    )
    const post_hdr = await hwSignHeaders(
      'TESTAK',
      'TESTSK',
      'POST',
      'https://dns.myhuaweicloud.com/v2/zones/z1/recordsets',
      '{"name":"a.anydb.run."}',
      fixed
    )
    expect(hdrVal(post_hdr, 'Content-Type')).toBe('application/json')
    expect(hdrVal(post_hdr, 'Authorization')).toStartWith(
      'SDK-HMAC-SHA256 Access=TESTAK, SignedHeaders=content-type;host;x-sdk-date, Signature='
    )
  })
})
