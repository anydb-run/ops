import { pgE, pgOne, pgQ, pgTx } from 'lib/db/pg.js'
import inPh from 'lib/db/inPh.js'
import { ACME_RR } from 'lib/dns/challenge.js'
import txtFormat from 'lib/dns/txtFormat.js'
import OPS from '_/db/pg/OPS.js'
import {
  DOM_ACCOUNT,
  DOM_CRED,
  DOM_FN,
  DOM_ID,
  certDomainLi
} from './DOMAIN.js'
import { exhausted, retryAt } from './retry.js'
import { DNS_CHALLENGE, taskClear, taskFail, taskId } from './task.js'

const RR = ['', ACME_RR, '_cf-custom-hostname'],
  LEASE = 2,
  BATCH = 2,
  TIMEOUT_MS = 8000

// A value survives the issuer, but never represents a permanent DNS record.
export const ACME = 1,
  SAAS_OWNER = 2,
  enqueue = async (sql, domain_id, kind, value, min, deadline) => {
    const task_type_id = await taskId(sql, DNS_CHALLENGE),
      [id] = await pgOne(
        sql,
        `WITH target AS (
      INSERT INTO cert.challenge_record_set(domain_id,kind) VALUES ($1,$2)
      ON CONFLICT(domain_id,kind) DO UPDATE SET kind=EXCLUDED.kind RETURNING id),
      queued AS (INSERT INTO cert.dns_job(record_set_id,next_ts)
      SELECT id,$4 FROM target ON CONFLICT(record_set_id) DO UPDATE SET id=DEFAULT,next_ts=EXCLUDED.next_ts),
      cleared AS (DELETE FROM cert.task_retry WHERE task_type_id=$6 AND subject_id IN (SELECT id FROM target))
      INSERT INTO cert.challenge_value(record_set_id,value,expire_ts)
      SELECT id,$3,$5 FROM target
      ON CONFLICT(record_set_id,value) DO UPDATE SET expire_ts=EXCLUDED.expire_ts
      RETURNING id`,
        [domain_id, kind, value, min, deadline, task_type_id]
      )
    return id
  },
  release = async (sql, domain_id, kind, min) => {
    const task_type_id = await taskId(sql, DNS_CHALLENGE)
    return pgE(
      sql,
      `WITH due AS (UPDATE cert.challenge_value c SET expire_ts=$3 FROM cert.challenge_record_set r
    WHERE c.record_set_id=r.id AND r.domain_id=$1 AND r.kind=$2 AND c.expire_ts>$3 RETURNING c.record_set_id),
    cleared AS (DELETE FROM cert.task_retry WHERE task_type_id=$4 AND subject_id IN (SELECT record_set_id FROM due))
    UPDATE cert.dns_job SET next_ts=$3 WHERE record_set_id IN (SELECT record_set_id FROM due)`,
      [domain_id, kind, min, task_type_id]
    )
  },
  challengeTick = async (sql, domains, min, timeout = TIMEOUT_MS) => {
    const map = new Map(domains.map((dom) => [String(dom[DOM_ID]), dom])),
      // 'account:' keeps account ids from colliding with domain ids in the same map.
      rows = await pgQ(
        sql,
        'SELECT due_record,due_domain,due_kind,due_job,due_name,due_account FROM cert.dns_claim($1,$2,$3)',
        [min, LEASE, BATCH]
      ),
      task_type_id = await taskId(sql, DNS_CHALLENGE)
    for (const dom of domains) map.set('account:' + dom[DOM_ACCOUNT], dom)
    const results = await Promise.allSettled(
      rows.map(([id, domain_id, kind, dns_job, name, account_id]) => {
        // Removed sites may still have pending cleanup on a shared DNS account.
        const source =
          map.get(String(domain_id)) ?? map.get('account:' + account_id)
        return processGroup(
          sql,
          id,
          source,
          name,
          kind,
          min,
          timeout,
          dns_job,
          task_type_id
        )
      })
    )
    for (const r of results)
      if (r.status === 'rejected') console.error('DNS queue write failed')
  }

const update = async (sql, min, name, source, kind, rows, timeout) => {
    const signal = AbortSignal.timeout(timeout),
      read = source[DOM_FN](...source[DOM_CRED]),
      [existing, write] = await read(name, RR[kind], signal),
      add = [],
      drop = []
    for (const [id, value, owned, deadline] of rows) {
      const txt = txtFormat(value)
      if (deadline <= min) {
        if (owned) drop.push(txt)
        continue
      }
      if (owned === null) {
        // Commit ownership before the write, even when the provider response is lost.
        await pgE(
          sql,
          'UPDATE cert.challenge_value SET owned=$2 WHERE id=$1 AND owned IS NULL',
          [id, !existing.includes(txt)]
        )
      }
      if (owned !== false) add.push(txt)
    }
    return await write(add, drop)
  },
  processGroup = async (
    sql,
    id,
    source,
    name,
    kind,
    min,
    timeout,
    dns_job,
    task_type_id
  ) => {
    const rows = await pgQ(
        sql,
        `SELECT c.id,c.value,c.owned,c.expire_ts FROM cert.challenge_value c JOIN cert.challenge_record_set r ON r.id=c.record_set_id
        WHERE r.id=$1 AND r.lease_ts=$2 ORDER BY c.id`,
        [id, min + LEASE]
      ),
      expired = rows.filter((row) => row[3] <= min).map((row) => row[0])
    let failed = false,
      confirm = false
    try {
      if (rows.some((row) => row[3] > min || row[2])) {
        if (!source) throw Error('Missing DNS account')
        confirm = await update(sql, min, name, source, kind, rows, timeout)
      }
    } catch {
      failed = true
    }
    // Provider acceptance is asynchronous. Confirm in a later read.
    const pending = failed || confirm
    await pgTx(sql, async (tx) => {
      // The lease fences stale workers before their attempt is counted.
      if (
        !(await pgOne(
          tx,
          'SELECT id FROM cert.challenge_record_set WHERE id=$1 AND lease_ts=$2 FOR UPDATE',
          [id, min + LEASE]
        ))
      )
        return
      let prior = 0
      if (pending) {
        prior = (await taskFail(tx, task_type_id, id, 0)) - 1
        if (failed)
          console.error(
            'DNS ' +
              (exhausted(prior) ? 'exhausted' : 'retry') +
              ' record_set_id=' +
              id
          )
      } else await taskClear(tx, task_type_id, id)
      const next = retryAt(min, prior)
      await pgE(
        tx,
        'UPDATE cert.challenge_record_set SET lease_ts=$2 WHERE id=$1',
        [id, pending && exhausted(prior) ? next : 0]
      )
      if (pending && !exhausted(prior)) {
        const deadline = Math.min(...rows.map((r) => r[3]))
        await pgE(tx, 'UPDATE cert.dns_job SET next_ts=$2 WHERE id=$1', [
          dns_job,
          confirm ? min + 1 : deadline > min ? Math.min(deadline, next) : next
        ])
        return
      }
      if (pending) await taskClear(tx, task_type_id, id)
      if (!pending && expired.length) {
        const ids = ' IN (' + inPh(expired.length) + ')'
        await pgE(
          tx,
          'DELETE FROM cert.acme_authorization WHERE challenge_id' + ids,
          expired
        )
        await pgE(
          tx,
          'DELETE FROM cert.challenge_value WHERE id' + ids,
          expired
        )
      }
      await pgE(tx, 'DELETE FROM cert.dns_job WHERE id=$1', [dns_job])
    })
  }

export default async (min, sql) => {
  const work = async (sql) => challengeTick(sql, await certDomainLi(sql), min)
  return sql ? work(sql) : OPS(work)
}
