import mapLimit from 'lib/async/mapLimit.js'
import { SNAP_PREFIX, keyHash } from '../../npm/site/snap.js'

const BATCH = 64,
  PARALLEL = 16,
  remove = async (request, key) => {
    try {
      const res = await request(key, 'DELETE')
      await res?.body?.cancel()
      return true
    } catch {
      return false
    }
  },
  flush = async (request, batch_li) => {
    const result_li = await mapLimit(
        batch_li,
        PARALLEL,
        remove.bind(null, request)
      ),
      ok = result_li.filter(Boolean).length
    return [ok, batch_li.length - ok]
  }

export default async (endpoint, list, request, live_keys, cutoff_ms) => {
  let batch_li = [],
    done = 0,
    failed = 0
  for await (const [key, modified_ms] of list()) {
    if (key.startsWith(SNAP_PREFIX)) continue
    if (live_keys.has(keyHash(endpoint, key))) continue
    if (cutoff_ms > 0 && modified_ms > cutoff_ms) continue
    batch_li.push(key)
    if (batch_li.length >= BATCH) {
      const [ok, err] = await flush(request, batch_li)
      done += ok
      failed += err
      batch_li = []
    }
  }
  if (batch_li.length) {
    const [ok, err] = await flush(request, batch_li)
    done += ok
    failed += err
  }
  return [done, failed]
}
