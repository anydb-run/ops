import CONF from 'conf/cert/DOMAIN.js'
import inPh from 'lib/db/inPh.js'
import { pgE, pgQ, pgOne } from 'lib/db/pg.js'
import { retireOrder } from './retire.js'
import { taskPurge } from './task.js'

const disable = (sql, table, stale) => {
    const id_li = [...stale.values()].map(([id]) => id)
    if (id_li.length === 0) return
    return pgE(
      sql,
      'UPDATE cert.' +
        table +
        ' SET active=FALSE WHERE id IN (' +
        inPh(id_li.length) +
        ')',
      id_li
    )
  },
  // Removed sites keep nothing; the database deletes children first.
  purgeDomain = (sql, id) => pgE(sql, 'SELECT cert.domain_purge($1)', [id])

let cache, loading

// Conf entries are [cloud, service, account, credentials, fn]. cert.cloud,
// cert.service, cert.user and cert.account hold the identities; one account owner may
// accounts in several services (for example Aliyun CDN and ESA).
export const DOM_ID = 0,
  DOM_NAME = 1,
  DOM_ACCOUNT = 2,
  DOM_CRED = 3,
  DOM_FN = 4,
  DOM_CDN_LI = 5,
  CDN_ID = 0,
  CDN_CRED = 1,
  CDN_FN = 2,
  domainSync = (db, conf) =>
    db.begin(async (sql) => {
      const domains = new Map(
          (
            await pgQ(
              sql,
              'SELECT id,domain,account_id FROM cert.domain WHERE active'
            )
          ).map((row) => [row[1], row])
        ),
        targets = new Map(
          (
            await pgQ(
              sql,
              'SELECT id,domain_id,account_id FROM cert.cdn WHERE active'
            )
          ).map((row) => [row[1] + ':' + row[2], row])
        ),
        account_map = new Map(),
        // The database resolves the whole chain in one call.
        accountId = async (cloud, service, account) => {
          const k = cloud + '\0' + service + '\0' + account
          if (!account_map.has(k)) {
            const [id] = await pgOne(sql, 'SELECT cert.account_get($1,$2,$3)', [
              cloud,
              service,
              account
            ])
            account_map.set(k, id)
          }
          return account_map.get(k)
        },
        result = []
      for (const [name, dns, bindings = []] of conf) {
        const [cloud, service, account, cred, fn] = dns,
          account_id = await accountId(cloud, service, account),
          existing = domains.get(name),
          [id] =
            existing && existing[2] === account_id
              ? existing
              : await pgOne(
                  sql,
                  `INSERT INTO cert.domain(domain,account_id) VALUES ($1,$2)
         ON CONFLICT(domain) DO UPDATE SET account_id=EXCLUDED.account_id,active=TRUE RETURNING id`,
                  [name, account_id]
                ),
          cdns = [],
          seen = new Set()
        domains.delete(name)
        for (const [b_cloud, b_service, b_account, b_cred, b_fn] of bindings) {
          const b_account_id = await accountId(b_cloud, b_service, b_account),
            k = id + ':' + b_account_id
          if (seen.has(k)) continue
          seen.add(k)
          const [cid] =
            targets.get(k) ??
            (await pgOne(
              sql,
              `INSERT INTO cert.cdn(domain_id,account_id) VALUES ($1,$2)
          ON CONFLICT(domain_id,account_id) DO UPDATE SET active=TRUE,reconcile_ts=0 RETURNING id`,
              [id, b_account_id]
            ))
          targets.delete(k)
          cdns.push([String(cid), b_cred, b_fn])
        }
        result.push([String(id), name, String(account_id), cred, fn, cdns])
      }
      await disable(sql, 'cdn', targets)
      const changed = targets.size > 0 || domains.size > 0
      if (changed) {
        const cancelled = await pgQ(
          sql,
          `SELECT id,domain_id FROM cert.cert_job j WHERE NOT EXISTS
        (SELECT FROM cert.cdn WHERE domain_id=j.domain_id AND active) FOR UPDATE`
        )
        for (const [cert_job, domain] of cancelled) {
          await retireOrder(sql, cert_job)
          await pgE(sql, 'DELETE FROM cert.cert_job WHERE id=$1', [cert_job])
          await pgE(
            sql,
            'UPDATE cert.challenge_value SET expire_ts=0 WHERE record_set_id IN (SELECT id FROM cert.challenge_record_set WHERE kind=1 AND domain_id=$1)',
            [domain]
          )
        }
      }
      for (const [id] of domains.values()) {
        const pending = await pgOne(
          sql,
          'SELECT 1 FROM cert.challenge_record_set r JOIN cert.challenge_value c ON c.record_set_id=r.id WHERE r.domain_id=$1 LIMIT 1',
          [id]
        )
        await pgE(sql, 'DELETE FROM cert.cert WHERE domain_id=$1', [id])
        if (pending) {
          // Keep the row until the DNS queue removes the TXT values.
          await pgE(
            sql,
            'UPDATE cert.challenge_value SET expire_ts=0 WHERE record_set_id IN (SELECT id FROM cert.challenge_record_set WHERE domain_id=$1)',
            [id]
          )
          await pgE(
            sql,
            'UPDATE cert.domain SET renew_ts=0,active=FALSE WHERE id=$1',
            [id]
          )
          continue
        }
        await purgeDomain(sql, id)
      }
      // Cancelled jobs, purged subjects and released accounts only change state
      // when the configuration no longer matches the database.
      if (changed) {
        await taskPurge(sql)
        await pgE(
          sql,
          'DELETE FROM cert.account a WHERE NOT EXISTS (SELECT FROM cert.domain WHERE account_id=a.id) AND NOT EXISTS (SELECT FROM cert.cdn WHERE account_id=a.id)'
        )
        await pgE(
          sql,
          'DELETE FROM cert.user u WHERE NOT EXISTS (SELECT FROM cert.account WHERE user_id=u.id)'
        )
      }
      return result
    }),
  certDomainLi = async (sql) => {
    if (cache) return cache
    loading ??= domainSync(sql, CONF)
    try {
      cache = await loading
      return cache
    } finally {
      loading = null
    }
  }
