import { identityHeaders, markerRead, mimeEqual } from 'lib/http/dist.js'
import { hashStart, hashEnd } from '@webc.site/s3/hash.js'
import { pathEncode } from 'lib/http/rfc3986.js'
import edgeRequest from 'lib/http/edgeRequest.js'
import { isIP } from 'node:net'
import { ipClean } from 'lib/dns/resolve.js'

export const STALE = 1,
  UNAVAILABLE = 2,
  INVALID = 3,
  SUBMIT = 4

const BUSY = 5,
  PROBE_MS = 8000,
  FETCH_MS = 15000,
  MAX_BYTES = 32 * 1024 * 1024,
  MAX_KEY_BYTES = 1024,
  DIGEST_BYTES = 32,
  DIGEST_LENGTH = 4 * Math.ceil(DIGEST_BYTES / 3),
  bodyCheck = async (body, length, mime, expected) => {
    if (Number(length) > MAX_BYTES) return INVALID
    const hash = hashStart(mime)
    let total = 0
    for await (const chunk of body ?? []) {
      total += chunk.byteLength
      if (total > MAX_BYTES) return INVALID
      hash.update(chunk)
    }
    return hashEnd(hash) === expected ? 0 : STALE
  },
  statusCode = (status, rejected) => {
    if (status === 404) return STALE
    if (status === 429) return BUSY
    return status === 408 || status >= 500 ? UNAVAILABLE : rejected
  },
  check = async (response, method, expected, mime) => {
    try {
      const { statusCode: status, headers } = response
      if (method === 'HEAD' && (status === 405 || status === 501)) return null
      if (status !== 200) return statusCode(status, UNAVAILABLE)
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
      return await bodyCheck(
        response,
        headers['content-length'],
        mime,
        expected
      )
    } finally {
      response.destroy()
    }
  },
  digestValid = (value) => {
    if (typeof value !== 'string' || value.length !== DIGEST_LENGTH)
      return false
    const bytes = Buffer.from(value, 'base64')
    return bytes.length === DIGEST_BYTES && bytes.toString('base64') === value
  },
  pathValid = (raw) =>
    raw === '/' ||
    (typeof raw === 'string' &&
      raw.startsWith('/') &&
      raw.isWellFormed() &&
      !raw.includes('\\') &&
      !raw.includes('\0') &&
      Buffer.byteLength(raw) <= MAX_KEY_BYTES + 1 &&
      raw
        .slice(1)
        .split('/')
        .every((part) => part && part !== '.' && part !== '..'))

// Public delivery must prove the bytes even if the metadata matches.
export const publicGet = async (host, cdn, asset, raw, expected, mime) => {
  if (
    typeof asset !== 'boolean' ||
    !pathValid(raw) ||
    typeof mime !== 'string' ||
    !mime.trim() ||
    !digestValid(expected)
  )
    return [INVALID, 'INVALID']
  const origin = 'https://' + host,
    base = asset ? 'https://' + cdn : origin
  if (
    !host ||
    URL.parse(origin)?.origin !== origin ||
    (asset && (!cdn || URL.parse(base)?.origin !== base))
  )
    return [INVALID, 'INVALID']
  const signal = AbortSignal.timeout(FETCH_MS)
  try {
    const { status, headers, body } = await fetch(base + pathEncode(raw), {
      redirect: 'manual',
      headers: asset ? { Origin: origin } : identityHeaders,
      signal
    })
    try {
      if (status !== 200) return [statusCode(status, INVALID), 'HTTP_' + status]
      if (!mimeEqual(headers.get('content-type'), mime))
        return [INVALID, 'MIME']
      if (
        asset &&
        !['*', origin].includes(headers.get('access-control-allow-origin'))
      )
        return [INVALID, 'CORS']
      const code = await bodyCheck(
        body,
        headers.get('content-length'),
        mime,
        expected
      )
      if (!code) return [0]
      return [code, code === STALE ? 'DIGEST' : 'SIZE']
    } finally {
      await body?.cancel()
    }
  } catch (error) {
    return [
      UNAVAILABLE,
      signal.aborted || error?.name === 'TimeoutError' ? 'TIMEOUT' : 'NETWORK'
    ]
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
    const signal = AbortSignal.timeout(PROBE_MS),
      run = async (method) =>
        check(
          await fetchResponse(host, ip, path, method, signal),
          method,
          expected,
          mime
        )
    // Edge nodes strip the B2 marker. Avoid a second round trip per page.
    if (ip) return await run('GET')
    return (await run('HEAD')) ?? (await run('GET'))
  } catch {
    return UNAVAILABLE
  }
}
