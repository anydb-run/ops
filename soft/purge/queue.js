import { pgQ } from 'lib/db/pg.js'
import pgWait from '../lib/bun/pgWait.js'

const ACK_LIMIT = 1024

export const CHANNEL = 's3dist_purge',
  snapshot = async (db, host_li, kind) => {
    const rows = await pgWait(
      pgQ(db, 'select * from purge_scope($1::text::jsonb,$2::smallint)', [
        JSON.stringify(host_li),
        kind
      ])
    )
    const covered = new Set(),
      ready_li = []
    for (const [id, ready] of rows) {
      covered.add(id)
      if (ready) ready_li.push(id)
    }
    return [covered, ready_li]
  },
  // Only advance unleased submissions. Other lanes retain their normal receipts.
  submitted = async (db, kind, covered, ready_li) => {
    for (let i = 0; i < ready_li.length; i += ACK_LIMIT) {
      const rows = await pgWait(
        pgQ(db, 'select * from purge_cover($1::smallint,$2::text::bigint[])', [
          kind,
          '{' + ready_li.slice(i, i + ACK_LIMIT).join(',') + '}'
        ])
      )
      for (const [id] of rows) covered.delete(id)
    }
  },
  plan = (db, host_li) =>
    pgWait(
      pgQ(db, 'select * from purge_plan($1::text::jsonb)', [
        JSON.stringify(host_li)
      ])
    ),
  step = (db, host, receipt_li, limit, priority) =>
    pgWait(
      pgQ(db, 'select * from purge_step($1,$2::text::jsonb,$3,$4)', [
        host,
        JSON.stringify(receipt_li),
        limit,
        priority
      ])
    )
