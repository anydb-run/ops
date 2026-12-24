import { AwsClient } from 'aws4fetch'
import { pathEncode } from 'lib/http/rfc3986.js'
import { hashStart, hashEnd } from '../s3/hash.js'
import { keyCheck } from './key.js'

export const bodyDigest = async (res, type) => {
    const hash = hashStart(type)
    for await (const chunk of res.body) hash.update(chunk)
    return hashEnd(hash)
  },
  requestNew = (endpoint, region, pair) => {
    const [accessKeyId, secretAccessKey] = keyCheck(pair),
      aws = new AwsClient({
        accessKeyId,
        secretAccessKey,
        service: 's3',
        region,
        retries: 0
      })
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
  }
