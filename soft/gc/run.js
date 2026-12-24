import { markerRead } from 'lib/http/dist.js'
import mapLimit from 'lib/async/mapLimit.js'
import { pgQ } from 'lib/db/pg.js'
import { bodyDigest } from '../../npm/site/origin.js'

const BATCH = 32,
  PARALLEL = 16,
  // Leave room for a final DELETE, verification and SQL receipt within the lease.
  WINDOW_MS = 5 * 60000,
  // Only immutable assets can be abandoned before their upload receipt arrives.
  verified = (key, expected, actual, headers) => {
    if (expected !== null) return actual === expected
    const hash = Buffer.from(actual, 'base64')
      .toString('base64url')
      .slice(0, 12)
    return key.split('.', 1)[0] === hash && markerRead(headers) === actual
  },
  collect = async (request, deadline, [ticket, key, expected]) => {
    try {
      const res = await request(key, 'GET', { 'Accept-Encoding': 'identity' })
      if (!res) return ticket
      // B2 strips the space before charset. Restore the MIME used by WebC.
      const mime = res.headers
          .get('content-type')
          .replace(/;\s*charset=/i, '; charset='),
        actual = await bodyDigest(res, mime)
      if (
        !verified(key, expected, actual, res.headers) ||
        performance.now() >= deadline
      )
        return
      const deleted = await request(key, 'DELETE')
      await deleted?.body?.cancel()
      if (!(await request(key, 'HEAD'))) return ticket
    } catch {
      // Keep the lease for retry, including when the DELETE result was lost.
      return
    }
  }

export default async (db, endpoint, request, age) => {
  let ack_li = [],
    done = 0,
    failed = 0
  for (;;) {
    const deadline = performance.now() + WINDOW_MS,
      task_li = await pgQ(
        db,
        `select * from dist_gc_step($1,
          floor(extract(epoch from statement_timestamp())/60)::int-$2::int,
          $3::text::jsonb,$4)`,
        [endpoint, age, JSON.stringify(ack_li), BATCH]
      )
    done += ack_li.length
    if (!task_li.length) return [done, failed]
    const result_li = await mapLimit(
      task_li,
      PARALLEL,
      collect.bind(null, request, deadline)
    )
    ack_li = result_li.filter(Boolean)
    failed += task_li.length - ack_li.length
  }
}
