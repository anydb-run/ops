import { markerRead, mimeEqual } from 'lib/http/dist.js'
import { hashStart, hashEnd } from '../../npm/s3/hash.js'
import edgeRequest from 'lib/http/edgeRequest.js'
import { isIP } from 'node:net'
import { ipClean } from 'lib/dns/resolve.js'

export const STALE = 1,
  UNAVAILABLE = 2,
  INVALID = 3,
  SUBMIT = 4

const BUSY = 5,
  CHECK_MS = 8000,
  MAX_BYTES = 32 * 1024 * 1024,
  bodyCheck = async (response, mime, expected) => {
    if (Number(response.headers['content-length']) > MAX_BYTES) return INVALID
    const hash = hashStart(mime)
    let total = 0
    for await (const chunk of response) {
      total += chunk.byteLength
      if (total > MAX_BYTES) return INVALID
      hash.update(chunk)
    }
    return hashEnd(hash) === expected ? 0 : STALE
  },
  check = async (response, method, expected, mime) => {
    try {
      const { statusCode: status, headers } = response
      if (method === 'HEAD' && (status === 405 || status === 501)) return null
      if (status !== 200)
        return status === 404 ? STALE : status === 429 ? BUSY : UNAVAILABLE
      const type = headers['content-type']
      // Some edges omit representation headers on HEAD. Verify the actual body.
      if (method === 'HEAD' && !type) return null
      if (!mimeEqual(type, mime)) return STALE
      if (method === 'HEAD') {
        const marker = markerRead(headers)
        if (marker === null) return null
        return marker === expected ? 0 : STALE
      }
      if (
        headers['content-encoding'] &&
        headers['content-encoding'] !== 'identity'
      )
        return INVALID
      return await bodyCheck(response, mime, expected)
    } finally {
      response.destroy()
    }
  }

export default async (
  host,
  ip,
  path,
  expected,
  mime,
  fetchResponse = edgeRequest
) => {
  try {
    if (ip) {
      const family = isIP(ip)
      if (!family || ipClean(ip, family === 6) !== ip) return INVALID
    }
    const signal = AbortSignal.timeout(CHECK_MS),
      run = async (method) =>
        check(
          await fetchResponse(host, ip, path, method, signal),
          method,
          expected,
          mime
        )
    return (await run('HEAD')) ?? (await run('GET'))
  } catch {
    return UNAVAILABLE
  }
}
