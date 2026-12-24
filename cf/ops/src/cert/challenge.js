import { pgQ } from 'lib/db/pg.js'
import { ACME_RR } from 'lib/dns/challenge.js'
import txtFormat from 'lib/dns/txtFormat.js'
import { DOM_ACCOUNT, DOM_CRED, DOM_FN, DOM_ID } from './DOMAIN.js'

const RR = ['', ACME_RR, '_cf-custom-hostname'],
  TIMEOUT_MS = 8000,
  prepare = async (
    pending,
    map,
    min,
    timeout,
    [id, domain_id, kind, job, name, account_id, rows]
  ) => {
    const expired = rows.filter((row) => row[3] <= min).map((row) => row[0])
    if (!rows.some((row) => row[3] > min || row[2]))
      return [id, job, 0, expired]
    try {
      // Removed sites may still have pending cleanup on a shared DNS account.
      const source = map.get(domain_id) ?? map.get('account:' + account_id),
        signal = AbortSignal.timeout(timeout),
        read = source[DOM_FN](...source[DOM_CRED]),
        [existing, write] = await read(name, RR[kind], signal),
        add = [],
        drop = [],
        ownership = []
      for (const [value_id, value, owned, deadline] of rows) {
        const txt = txtFormat(value),
          present = existing.includes(txt)
        if (deadline <= min) {
          if (!owned || !present) continue
          drop.push(txt)
        } else {
          if (owned === false || (owned && present)) continue
          if (!present) add.push(txt)
        }
        // Recheck the snapshot even for an already owned retry or deletion.
        ownership.push([value_id, deadline, owned, owned ?? !present])
      }
      if (!ownership.length) return [id, job, 0, expired]
      // The database must commit ownership before any mutation reaches DNS.
      pending.push([
        [id, job, ownership],
        async () => {
          try {
            const confirm =
              (add.length || drop.length) && (await write(add, drop))
            return [id, job, confirm ? 2 : 0, expired]
          } catch {
            return [id, job, 1, expired]
          }
        }
      ])
    } catch {
      return [id, job, 1, expired]
    }
  }

export const challengeTick = async (
  sql,
  domains,
  min,
  rows,
  timeout = TIMEOUT_MS
) => {
  if (!rows.length) return
  const map = new Map(domains.map((dom) => [String(dom[DOM_ID]), dom]))
  for (const dom of domains) map.set('account:' + dom[DOM_ACCOUNT], dom)
  // Keep publication independent from slow cleanup requests.
  const queues = [[], []]
  for (const row of rows) {
    const [, , , , , , values] = row
    queues[values.some(([, , , deadline]) => deadline > min) ? 0 : 1].push(row)
  }
  const batches = await Promise.allSettled(
    queues.map((batch) => processBatch(sql, map, min, timeout, batch))
  )
  const results = batches.flatMap((batch) =>
    batch.status === 'fulfilled' ? batch.value : []
  )
  if (batches.some((batch) => batch.status === 'rejected'))
    console.error('DNS ownership batch failed')
  if (!results.length) return
  const failures = await pgQ(
    sql,
    'SELECT * FROM cert.dns_finish($1,$2::jsonb)',
    [min, JSON.stringify(results)]
  )
  for (const [id, exhausted] of failures)
    console.error(
      'DNS ' + (exhausted ? 'exhausted' : 'retry') + ' record_set_id=' + id
    )
}

const processBatch = async (sql, map, min, timeout, rows) => {
  const pending = [],
    results = (
      await Promise.all(
        rows.map((row) => prepare(pending, map, min, timeout, row))
      )
    ).filter(Boolean)
  if (pending.length) {
    const accepted = await pgQ(
        sql,
        'SELECT * FROM cert.dns_own($1,$2::jsonb)',
        [min, JSON.stringify(pending.map(([row]) => row))]
      ),
      current = new Set(accepted.map(([id]) => id))
    const writes = pending.filter(([[id]]) => current.has(String(id)))
    results.push(...(await Promise.all(writes.map(([, write]) => write()))))
  }
  return results
}
