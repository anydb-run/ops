import { SAAS } from 'conf/cert/DOMAIN.js'
import { open } from 'lib/cloud/cloudflare/saas.js'
import { CDN_SYNC } from 'lib/cdn/provider.js'
import { pgE, pgOne, pgTx, pgQ } from 'lib/db/pg.js'
import api from '_/lib/api.js'
import OPS from '_/db/pg/OPS.js'
import { DOM_NAME, certDomainLi } from './DOMAIN.js'
import { SAAS_OWNER, enqueue, release } from './challenge.js'
import { exhausted, retryAt } from './retry.js'
import { HOST, SSL, encode, uuidBuf, uuidHex, uuidText } from './cf/code.js'
import bind from './cf/bind.js'
import { CF_HOSTNAME as CF_TASK, taskClear, taskFail, taskId } from './task.js'

const LEASE = 5,
  claim = (sql, id, min, task_type_id) =>
    pgOne(
      sql,
      `WITH due AS (UPDATE cert.cf_hostname SET next_ts=$3 WHERE id=$1 AND next_ts <= $2
      RETURNING id,uuid)
    SELECT d.uuid,s.validation_ts,COALESCE(t.attempt,0)
    FROM due d LEFT JOIN cert.cf_cert s ON s.cf_hostname_id=d.id
    LEFT JOIN cert.task_retry t ON t.task_type_id=$4 AND t.subject_id=d.id`,
      [id, min, min + LEASE, task_type_id]
    ),
  fail = (sql, id, min, attempt, code, task_type_id) =>
    pgTx(sql, async (tx) => {
      if (
        !(await pgOne(
          tx,
          'UPDATE cert.cf_hostname SET check_ts=$2,next_ts=$3 WHERE id=$1 AND next_ts=$4 RETURNING id',
          [id, min, retryAt(min, attempt), min + LEASE]
        ))
      )
        return
      const prior = (await taskFail(tx, task_type_id, id, code)) - 1
      if (exhausted(prior)) await taskClear(tx, task_type_id, id)
    }),
  ownership = async (tx, domain_id, owner, min) => {
    const old = await pgOne(
      tx,
      'SELECT c.value FROM cert.challenge_value c JOIN cert.challenge_record_set r ON r.id=c.record_set_id WHERE r.domain_id=$1 AND r.kind=$2',
      [domain_id, SAAS_OWNER]
    )
    if (!old) await enqueue(tx, domain_id, SAAS_OWNER, owner, min, min + 60)
    else if (old[0] !== owner) await release(tx, domain_id, SAAS_OWNER, min)
  }

export const saasSync = async (
    sql,
    provider,
    [domain_id, domain],
    id,
    min,
    task_type_id
  ) => {
    task_type_id ??= await taskId(sql, CF_TASK)
    const row = await claim(sql, id, min, task_type_id)
    if (!row) return
    const [uuid, last, attempt] = row,
      previous = uuid ? uuidText(uuid) : null
    let stage = -1
    try {
      const [, [remote, host, ssl, expire, next, validation], owner] =
        await provider[CDN_SYNC]({ domain, min, previous, last })
      stage = -2
      await pgTx(sql, async (tx) => {
        if (
          !(await pgOne(
            tx,
            `UPDATE cert.cf_hostname SET uuid=$3,status=$4,check_ts=$5,next_ts=$6
        WHERE id=$1 AND next_ts=$2 RETURNING id`,
            [id, min + LEASE, uuidBuf(remote), encode(HOST, host), min, next]
          ))
        )
          return
        await pgE(
          tx,
          `INSERT INTO cert.cf_cert(cf_hostname_id,status,expire_ts,validation_ts) VALUES ($1,$2,$3,$4)
        ON CONFLICT(cf_hostname_id) DO UPDATE SET status=EXCLUDED.status,expire_ts=EXCLUDED.expire_ts,validation_ts=EXCLUDED.validation_ts`,
          [id, encode(SSL, ssl), expire, validation]
        )
        if (attempt) await taskClear(tx, task_type_id, id)
        if (host === 'active') await release(tx, domain_id, SAAS_OWNER, min)
        else if (owner) await ownership(tx, domain_id, owner, min)
      })
    } catch (e) {
      const code = e.apiCode ?? e.status ?? stage
      await fail(sql, id, min, attempt, code, task_type_id)
      throw Error('Cloudflare certificate sync failed (' + code + ')')
    }
  },
  syncDue = async (sql, accounts, saas, domains, min, request = api) => {
    const due = await pgQ(
        sql,
        `SELECT f.id,d.domain,z.uuid FROM cert.cf_hostname f
       JOIN cert.cf_zone z ON z.id=f.zone_id JOIN cert.domain d ON d.id=f.domain_id WHERE d.active AND f.next_ts <= $1 ORDER BY f.next_ts,f.id LIMIT 4`,
        [min]
      ),
      zones = new Map(saas),
      task_type_id = await taskId(sql, CF_TASK),
      results = await Promise.allSettled(
        due.map(async ([id, hostname, uuid]) => {
          const zone = (path, ...args) => {
            // Check configuration after claiming the row so failures also back off.
            const account = accounts[zones.get(hostname)],
              zone_id = uuidHex(uuid)
            if (!account?.[2] || zone_id !== account[0].toLowerCase())
              throw Error('Zone changed')
            return request(
              [account[1], account[2]],
              '/zones/' + zone_id + '/' + path,
              ...args
            )
          }
          await saasSync(
            sql,
            open(zone),
            domains.get(hostname),
            id,
            min,
            task_type_id
          )
        })
      )
    if (results.some((r) => r.status === 'rejected'))
      throw Error('Cloudflare certificate sync failed')
  }

export default async (min, secret) => {
  const accounts = JSON.parse(secret)
  await OPS(async (sql) => {
    const domains = new Map(
      (await certDomainLi(sql)).map((dom) => [dom[DOM_NAME], dom])
    )
    if (
      min % 60 === 0 ||
      !(await pgOne(sql, 'SELECT 1 FROM cert.cf_hostname LIMIT 1'))
    )
      await bind(sql, SAAS, accounts)
    await syncDue(sql, accounts, SAAS, domains, min)
  })
}
