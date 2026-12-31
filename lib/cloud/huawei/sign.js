import hmacHex from 'lib/crypto/hmacHex.js'
import sha256Hex from 'lib/crypto/sha256Hex.js'
import rfc3986 from 'lib/http/rfc3986.js'

const SIGN_ALG = 'SDK-HMAC-SHA256',
  sdkDateFmt = (date) =>
    date
      .toISOString()
      .replace(/[-:]/g, '')
      .replace(/\.\d{3}Z$/, 'Z'),
  canonicalUri = (pathname) => {
    const joined = pathname.split('/').map(rfc3986).join('/')
    return joined.endsWith('/') ? joined : joined + '/'
  },
  canonicalQuery = (search_params) => {
    const pair_li = []
    search_params.forEach((val, key) => {
      pair_li.push([rfc3986(key), rfc3986(val)])
    })
    pair_li.sort((a, b) => {
      if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1
      return a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0
    })
    return pair_li.map(([k, v]) => k + '=' + v).join('&')
  }

export const hwSignHeaders = async (
  ak,
  sk,
  method,
  url_str,
  body_str = '',
  now_date = new Date()
) => {
  const url = new URL(url_str),
    sdk_date = sdkDateFmt(now_date),
    header_li = [
      ['host', url.host],
      ['x-sdk-date', sdk_date]
    ]
  if (body_str) {
    header_li.unshift(['content-type', 'application/json'])
  }
  const signed_headers = header_li.map(([k]) => k).join(';'),
    canon_headers = header_li.map(([k, v]) => k + ':' + v + '\n').join(''),
    body_hash = await sha256Hex(body_str),
    canon_req = [
      method.toUpperCase(),
      canonicalUri(url.pathname),
      canonicalQuery(url.searchParams),
      canon_headers,
      signed_headers,
      body_hash
    ].join('\n'),
    string_to_sign = [SIGN_ALG, sdk_date, await sha256Hex(canon_req)].join(
      '\n'
    ),
    sig = await hmacHex(sk, string_to_sign),
    out_li = [
      ['X-Sdk-Date', sdk_date],
      [
        'Authorization',
        SIGN_ALG +
          ' Access=' +
          ak +
          ', SignedHeaders=' +
          signed_headers +
          ', Signature=' +
          sig
      ]
    ]
  if (body_str) out_li.push(['Content-Type', 'application/json'])
  return out_li
}
