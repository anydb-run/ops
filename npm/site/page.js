import { createHash } from 'node:crypto'
import { BOOT_KEY } from 'conf/site/_/cache.js'
import { requestNew } from './origin.js'
import { SNAP_PREFIX } from './snap.js'

export default (endpoint, region, pair) => {
  const request = requestNew(endpoint, region, pair),
    put = async (key, bytes, type, digest) => {
      const headers = {
        'Content-Type': type,
        'X-Amz-Content-Sha256': createHash('sha256').update(bytes).digest('hex')
      }
      if (key === BOOT_KEY || key.startsWith(SNAP_PREFIX))
        headers['Cache-Control'] = 'no-store'
      if (digest) headers['X-Amz-Meta-Dist-Hash'] = digest
      const res = await request(key, 'PUT', headers, bytes)
      await res.body?.cancel()
    },
    get = async (key) => {
      const res = await request(key, 'GET')
      if (!res) return null
      return new Uint8Array(await res.arrayBuffer())
    }
  return [put, get]
}
