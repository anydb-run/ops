import utf8 from 'lib/crypto/utf8.js'
import hex from 'lib/crypto/hex.js'
import sha256Hex from 'lib/crypto/sha256Hex.js'

const sign = async (raw, value) => {
    const key = await crypto.subtle.importKey(
      'raw',
      raw,
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    )
    return new Uint8Array(await crypto.subtle.sign('HMAC', key, utf8(value)))
  },
  type = 'application/json; charset=utf-8'

// Workers use Web Crypto and fetch. Never forward signed requests on redirect.
export default (id, secret, request = fetch) => {
  const method =
    (action, edge = false) =>
    async (params) => {
      const service = edge ? 'teo' : 'ssl',
        host = service + '.tencentcloudapi.com',
        now = Math.floor(Date.now() / 1000),
        date = new Date(now * 1000).toISOString().slice(0, 10),
        scope = date + '/' + service + '/tc3_request',
        body = JSON.stringify(params),
        canonical =
          'POST\n/\n\ncontent-type:' +
          type +
          '\nhost:' +
          host +
          '\n\ncontent-type;host\n' +
          (await sha256Hex(body)),
        msg =
          'TC3-HMAC-SHA256\n' +
          now +
          '\n' +
          scope +
          '\n' +
          (await sha256Hex(canonical)),
        day = await sign(utf8('TC3' + secret), date),
        key = await sign(await sign(day, service), 'tc3_request'),
        signature = hex(await sign(key, msg)),
        res = await request('https://' + host + '/', {
          method: 'POST',
          redirect: 'manual',
          signal: AbortSignal.timeout(10000),
          body,
          headers: {
            'Content-Type': type,
            'X-TC-Timestamp': String(now),
            'X-TC-Action': action,
            'X-TC-Version': edge ? '2022-09-01' : '2019-12-05',
            Authorization:
              'TC3-HMAC-SHA256 Credential=' +
              id +
              '/' +
              scope +
              ', SignedHeaders=content-type;host, Signature=' +
              signature
          }
        })
      if (!res.ok)
        throw Object.assign(Error('Tencent ' + action + ' failed'), {
          status: res.status
        })
      const data = (await res.json()).Response
      if (!data || data.Error) {
        const err = Error('Tencent ' + action + ' failed')
        const code = data?.Error?.Code
        if (action === 'CreatePurgeTask' && typeof code === 'string')
          err.code = code
        throw err
      }
      return data
    }
  return {
    DescribeZones: method('DescribeZones', true),
    CreatePurgeTask: method('CreatePurgeTask', true),
    DescribeAccelerationDomains: method('DescribeAccelerationDomains', true),
    DescribeCertificates: method('DescribeCertificates'),
    DeleteCertificate: method('DeleteCertificate')
  }
}
