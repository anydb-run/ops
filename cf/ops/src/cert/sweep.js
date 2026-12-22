import { retireOrder } from './retire.js'
import { pgE, pgOne, pgQ, pgTx } from 'lib/db/pg.js'
import { exhausted, retryAt } from './retry.js'
import { ACME, release } from './challenge.js'
import { CERT_ISSUE, taskClear, taskFail, taskId } from './task.js'

// Attempts live in cert.task_retry; this only moves the job into backoff.
export const jobFail = (sql, id, min, code, lease) =>
    pgTx(sql, async (tx) => {
      const row = await pgOne(
        tx,
        'SELECT domain_id FROM cert.cert_job WHERE id=$1 AND state<>9 AND next_ts=$2 FOR UPDATE',
        [id, lease]
      )
      if (!row) return
      const domain_id = row[0],
        task_type_id = await taskId(tx, CERT_ISSUE),
        prior = (await taskFail(tx, task_type_id, domain_id, code)) - 1,
        next = retryAt(min, prior)
      await retireOrder(tx, id)
      await pgE(tx, 'UPDATE cert.cert_job SET state=9,next_ts=$2 WHERE id=$1', [
        id,
        next
      ])
      if (exhausted(prior)) {
        await taskClear(tx, task_type_id, domain_id)
        await pgE(tx, 'UPDATE cert.domain SET renew_ts=$2 WHERE id=$1', [
          domain_id,
          next
        ])
        await pgE(tx, 'DELETE FROM cert.cert_job WHERE id=$1', [id])
      }
      await release(tx, domain_id, ACME, min)
    }),
  jobTimeoutSweep = async (sql, min) => {
    const rows = await pgQ(
      sql,
      'SELECT id,next_ts FROM cert.cert_job WHERE state<>9 AND expire_ts <= $1 ORDER BY expire_ts LIMIT 16',
      [min]
    )
    for (const [id, lease] of rows) await jobFail(sql, id, min, 1, lease)
  }
