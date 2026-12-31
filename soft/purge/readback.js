import mapLimit from 'lib/async/mapLimit.js'
import { publicGet } from 'lib/cdn/verify.js'

const DEFER = 6,
  WIDTH = 12

export default async (task_li, host, cdn, expired) => {
  let processed = 0
  const reason_map = new Map(),
    receipt_li = await mapLimit(
      task_li,
      WIDTH,
      async ([id, token, asset, path, expected, mime]) => {
        if (expired()) return [id, token, DEFER]
        const [code, reason] = await publicGet(
          host,
          cdn,
          asset,
          path,
          expected,
          mime
        )
        ++processed
        if (code) reason_map.set(id, reason)
        return [id, token, code]
      }
    )
  return [receipt_li, processed, reason_map.size, reason_map]
}
