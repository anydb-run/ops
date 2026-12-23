import { CDN_CLEAN, CDN_SYNC } from 'lib/cdn/provider.js'
import { pgE, pgOne, pgQ, pgTx } from 'lib/db/pg.js'
import { exhausted, retryAt } from '../retry.js'
import { CDN_CRED, CDN_FN, CDN_ID, DOM_CDN_LI, DOM_NAME } from '../DOMAIN.js'
import { CDN_SYNC as CDN_TASK, taskClear, taskFail, taskId } from '../task.js'

export const cdnCronTick = async (sql, domains, min) => {
  const targets = new Map(),
    managed = domains.map((dom) => dom[DOM_NAME]),
    lease = min + 2
  for (const dom of domains)
    for (const cdn of dom[DOM_CDN_LI])
      targets.set(String(cdn[CDN_ID]), [dom[DOM_NAME], cdn])
  const rows = await pgQ(
      sql,
      'SELECT job_id,job_cdn,job_state,job_crt,job_key FROM cert.cdn_claim($1,$2,4)',
      [min, lease]
    ),
    task_type_id = await taskId(sql, CDN_TASK)
  await Promise.all(
    rows.map(async ([id, cdn_id, state, crt, key]) => {
      const hit = targets.get(String(cdn_id))
      try {
        const [domain, cdn] = hit,
          provider = cdn[CDN_FN](...cdn[CDN_CRED])
        if (state === 1) {
          if (!crt) throw Error('Missing certificate')
          await provider[CDN_SYNC]({ domain, crt, key, managed, min })
          if (
            await pgOne(
              sql,
              'UPDATE cert.cdn_job SET state=2,next_ts=$3 WHERE id=$1 AND next_ts=$2 RETURNING id',
              [id, lease, min + 1]
            )
          )
            await taskClear(sql, task_type_id, cdn_id)
        } else {
          await provider[CDN_CLEAN](min * 60000, { domain })
          if (
            await pgOne(
              sql,
              'DELETE FROM cert.cdn_job WHERE id=$1 AND next_ts=$2 RETURNING id',
              [id, lease]
            )
          )
            await taskClear(sql, task_type_id, cdn_id)
        }
      } catch {
        await pgTx(sql, async (tx) => {
          // The lease fences stale generations before an attempt is counted.
          const row = await pgOne(
            tx,
            'SELECT cdn_id FROM cert.cdn_job WHERE id=$1 AND next_ts=$2 FOR UPDATE',
            [id, lease]
          )
          if (!row) return
          const prior =
            (await taskFail(
              tx,
              task_type_id,
              row[0],
              state === 1 && !crt ? 2 : 4
            )) - 1
          if (exhausted(prior)) {
            await pgE(tx, 'DELETE FROM cert.cdn_job WHERE id=$1', [id])
            await pgE(tx, 'UPDATE cert.cdn SET reconcile_ts=$1 WHERE id=$2', [
              retryAt(min, prior),
              row[0]
            ])
            await taskClear(tx, task_type_id, row[0])
          } else
            await pgE(tx, 'UPDATE cert.cdn_job SET next_ts=$2 WHERE id=$1', [
              id,
              retryAt(min, prior)
            ])
        })
        console.error('CDN retry cdn_job=' + id)
      }
    })
  )
}
