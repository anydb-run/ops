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
    const covered = new Map(),
      ready_li = []
    for (const [id, token] of rows) {
      if (token) covered.set(id, token)
      else ready_li.push(id)
    }
    return [covered, ready_li]
  },
  // Only advance unleased submissions. Other lanes retain their normal receipts.
  submitted = async (db, kind, ready_li) => {
    for (let i = 0; i < ready_li.length; i += ACK_LIMIT) {
      await pgWait(
        pgQ(db, 'select purge_cover($1::smallint,$2::text::bigint[])', [
          kind,
          '{' + ready_li.slice(i, i + ACK_LIMIT).join(',') + '}'
        ])
      )
    }
  },
  plan = (db, host_li) =>
    pgWait(
      pgQ(
        db,
        `select * from purge_plan($1::text::jsonb)
        union all
        select s.host,null::boolean,
          greatest(0,least(60000,ceil((q.due-extract(epoch from statement_timestamp()))*1000)))::int
        from jsonb_array_elements_text($1::text::jsonb) h join site s on s.host=h.value
        cross join lateral (
          select next_ts as due from readback_task where site_id=s.id and next_ts is not null
          order by next_ts,id limit 1
        ) q`,
        [JSON.stringify(host_li)]
      )
    ),
  readStep = (db, host, receipts, limit) =>
    pgWait(
      pgQ(db, 'select * from readback_step($1,$2::text::jsonb,$3)', [
        host,
        JSON.stringify(receipts),
        limit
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
