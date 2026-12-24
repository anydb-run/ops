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
  HTML_TAIL_BYTES = 4096,
  MAX_BYTES = 32 * 1024 * 1024,
  // Older HTML may contain an edge-injected analytics tag. Compare the entire
  // original byte stream first, then remove only that exact trailing tag.
  BEACON =
    /<script [^>]*src="https:\/\/static\.cloudflareinsights\.com\/beacon\.min\.js\/[a-zA-Z0-9]+" [^>]*data-cf-beacon=[^>]*><\/script>\n(?=<\/body><\/html>\s*$)/,
  bodyCheck = async (response, mime, expected, edge) => {
    if (Number(response.headers['content-length']) > MAX_BYTES) return INVALID
    const hash = hashStart(mime),
      html = edge && /^text\/html(?:;|$)/i.test(mime)
    let total = 0,
      tail = Buffer.alloc(0)
    for await (const chunk of response) {
      total += chunk.byteLength
      if (total > MAX_BYTES) return INVALID
      if (!html) {
        hash.update(chunk)
        continue
      }
      // A full network chunk already contains the entire suffix we need.
      if (chunk.length >= HTML_TAIL_BYTES) {
        hash.update(tail).update(chunk.subarray(0, -HTML_TAIL_BYTES))
        tail = chunk.subarray(-HTML_TAIL_BYTES)
        continue
      }
      const split = tail.length + chunk.length - HTML_TAIL_BYTES
      if (split > 0) {
        hash.update(tail.subarray(0, split))
        tail = tail.subarray(split)
      }
      tail = tail.length ? Buffer.concat([tail, chunk]) : chunk
    }
    if (!html) return hashEnd(hash) === expected ? 0 : STALE
    if (hashEnd(hash.copy().update(tail)) === expected) return 0
    const clean = tail.toString('latin1').replace(BEACON, '')
    return clean.length !== tail.length &&
      hashEnd(hash.update(clean, 'latin1')) === expected
      ? 0
      : STALE
  },
  check = async (response, method, expected, mime, edge) => {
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
      return await bodyCheck(response, mime, expected, edge)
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
          mime,
          Boolean(ip)
        )
    return (await run('HEAD')) ?? (await run('GET'))
  } catch {
    return UNAVAILABLE
  }
}
