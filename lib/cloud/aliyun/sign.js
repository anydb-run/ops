import hmacHex from 'lib/crypto/hmacHex.js'
import sha256Hex from 'lib/crypto/sha256Hex.js'
import rfc3986 from 'lib/http/rfc3986.js'

const ACS3_ALGO = 'ACS3-HMAC-SHA256',
  FORM_TYPE = 'application/x-www-form-urlencoded',
  MS_RE = /\.\d{3}Z$/,
  isoSec = (date) => date.toISOString().replace(MS_RE, 'Z')

export const acs3Body = (param_li = []) =>
    param_li
      .filter(([, val]) => val !== undefined && val !== null)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([key, val]) => rfc3986(key) + '=' + rfc3986(val))
      .join('&'),
  acs3Headers = async (
    ak,
    sk,
    host,
    action,
    version,
    body = '',
    now_date = new Date(),
    nonce = crypto.randomUUID(),
    method = 'POST',
    query = ''
  ) => {
    const date = isoSec(now_date),
      body_hash = await sha256Hex(body),
      hdr_li = [
        ['content-type', FORM_TYPE],
        ['host', host],
        ['x-acs-action', action],
        ['x-acs-content-sha256', body_hash],
        ['x-acs-date', date],
        ['x-acs-signature-nonce', nonce],
        ['x-acs-version', version]
      ],
      canon_hdr = hdr_li.map(([key, val]) => key + ':' + val + '\n').join(''),
      signed_hdr = hdr_li.map(([key]) => key).join(';'),
      canon_req = [method, '/', query, canon_hdr, signed_hdr, body_hash].join(
        '\n'
      ),
      str_to_sign = ACS3_ALGO + '\n' + (await sha256Hex(canon_req)),
      sig = await hmacHex(sk, str_to_sign),
      auth =
        ACS3_ALGO +
        ' Credential=' +
        ak +
        ',SignedHeaders=' +
        signed_hdr +
        ',Signature=' +
        sig
    return [
      ['content-type', FORM_TYPE],
      ['x-acs-action', action],
      ['x-acs-version', version],
      ['x-acs-date', date],
      ['x-acs-signature-nonce', nonce],
      ['x-acs-content-sha256', body_hash],
      ['authorization', auth]
    ]
  }

const acs3Req = async (
  ak,
  sk,
  host,
  action,
  version,
  param_li,
  method,
  query_li
) => {
  const body = acs3Body(param_li),
    query = acs3Body(query_li),
    headers = await acs3Headers(
      ak,
      sk,
      host,
      action,
      version,
      body,
      undefined,
      undefined,
      method,
      query
    ),
    res = await fetch('https://' + host + '/' + (query ? '?' + query : ''), {
      method,
      headers,
      signal: AbortSignal.timeout(15000),
      body: body || undefined
    }),
    text = await res.text(),
    data = text ? JSON.parse(text) : {}
  return [res.ok, res.status, data]
}

export const acs3Call = async (
  ak,
  sk,
  host,
  action,
  version,
  param_li = [],
  method = 'POST',
  query_li = []
) => {
  const [ok, status, data] = await acs3Req(
    ak,
    sk,
    host,
    action,
    version,
    param_li,
    method,
    query_li
  )
  if (!ok) {
    const code = data?.Code ?? '',
      msg = data?.Message ?? '',
      err = new Error(
        'Aliyun ' + action + ' failed (' + status + '): ' + code + ' ' + msg
      )
    err.code = code
    err.status = status
    throw err
  }
  return data
}
