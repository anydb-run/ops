import { AwsClient } from 'aws4fetch'
import { pathEncode } from 'lib/http/rfc3986.js'
import { keyCheck } from './key.js'

const xmlDecode = (text) =>
    text
      .replaceAll('&lt;', '<')
      .replaceAll('&gt;', '>')
      .replaceAll('&quot;', '"')
      .replaceAll('&apos;', "'")
      .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
      .replace(/&#x([0-9a-fA-F]+);/g, (_, code) =>
        String.fromCodePoint(parseInt(code, 16))
      )
      .replaceAll('&amp;', '&'),
  awsClient = (region, pair) => {
    const [accessKeyId, secretAccessKey] = keyCheck(pair)
    return new AwsClient({
      accessKeyId,
      secretAccessKey,
      service: 's3',
      region,
      retries: 0
    })
  }

export const requestNew = (endpoint, region, pair) => {
    const aws = awsClient(region, pair)
    return async (key, method, headers, body) => {
      const url = endpoint + '/' + pathEncode(key),
        signed = await aws.sign(url, { method, headers, body }),
        res = await fetch(signed, {
          redirect: 'error',
          signal: AbortSignal.timeout(60000)
        })
      if (method !== 'PUT' && res.status === 404) {
        await res.body?.cancel()
        return null
      }
      if (method === 'PUT' || method === 'DELETE' ? res.ok : res.status === 200)
        return res
      await res.body?.cancel()
      const error = Error('S3 ' + method + ' failed')
      if (res.status === 429 || res.status === 503) error.code = 'SlowDown'
      if (res.status === 403) error.code = 'AccessDenied'
      if (res.status === 400) error.code = 'InvalidRequest'
      throw error
    }
  },
  listObjects = async function* (endpoint, region, pair) {
    const aws = awsClient(region, pair)
    let token
    for (;;) {
      const url =
          endpoint +
          '?list-type=2&max-keys=1000' +
          (token ? '&continuation-token=' + encodeURIComponent(token) : ''),
        signed = await aws.sign(url, { method: 'GET' }),
        res = await fetch(signed, {
          redirect: 'error',
          signal: AbortSignal.timeout(60000)
        })
      if (res.status !== 200) {
        await res.body?.cancel()
        throw Error('S3 LIST failed ' + res.status)
      }
      const xml = await res.text()
      for (const [, block] of xml.matchAll(
        /<Contents>([\s\S]*?)<\/Contents>/g
      )) {
        const key_match = block.match(/<Key>([^<]*)<\/Key>/),
          time_match = block.match(/<LastModified>([^<]*)<\/LastModified>/)
        if (!key_match || !time_match) continue
        yield [xmlDecode(key_match[1]), Date.parse(time_match[1])]
      }
      if (!/<IsTruncated>true<\/IsTruncated>/.test(xml)) break
      const next = xml.match(
        /<NextContinuationToken>([^<]*)<\/NextContinuationToken>/
      )
      if (!next) break
      token = xmlDecode(next[1])
    }
  }
