import { createHash } from 'node:crypto'
import { BOOT_KEY } from 'conf/site/_/cache.js'
import { requestNew, bodyDigest } from './origin.js'
import { markerRead, mimeEqual } from 'lib/http/dist.js'

export default (endpoint, region, pair, asset = false) => {
  const request = requestNew(endpoint, region, pair),
    matches = async (key, expected, type) => {
      // Read directly from the bucket. A CDN might still serve the old release.
      if (!asset) {
        const head = await request(key, 'HEAD')
        return (
          head !== null &&
          mimeEqual(head.headers.get('content-type'), type) &&
          markerRead(head.headers) === expected
        )
      }
      // Verify content-addressed assets directly on resume.
      const res = await request(key, 'GET', { 'Accept-Encoding': 'identity' })
      if (!res) return false
      if (!mimeEqual(res.headers.get('content-type'), type)) {
        await res.body?.cancel()
        return false
      }
      return (await bodyDigest(res, type)) === expected
    },
    put = async (key, bytes, type, digest) => {
      const res = await request(
        key,
        'PUT',
        {
          'Content-Type': type,
          ...(key === BOOT_KEY ? { 'Cache-Control': 'no-store' } : {}),
          'X-Amz-Content-Sha256': createHash('sha256')
            .update(bytes)
            .digest('hex'),
          'X-Amz-Meta-Dist-Hash': digest
        },
        bytes
      )
      await res.body?.cancel()
    }
  return [put, matches]
}
