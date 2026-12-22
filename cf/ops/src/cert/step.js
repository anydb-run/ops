import { retireOrder } from './retire.js'
import FREESSL from 'conf/cert/FREESSL.js'
import {
  acmeCertDownload,
  acmeChallengeTrigger,
  acmeDir,
  acmeOrderCreate,
  acmeOrderFinalize,
  acmeOrderGet
} from 'lib/acme/client.js'
import { csrCreate } from 'lib/acme/csr.js'
import { accountKeyImport } from 'lib/acme/jws.js'
import { certValidity } from 'lib/acme/x509.js'
import { pgE, pgQ, pgOne, pgTx } from 'lib/db/pg.js'
import { ACME_RR, dohTxtReady } from 'lib/dns/challenge.js'
import nowMin from 'lib/time/nowMin.js'
import { ACME, enqueue, release } from './challenge.js'
import { renewAt } from 'lib/cdn/renew.js'
import { jobFail, jobTimeoutSweep } from './sweep.js'
import { CERT_ISSUE, taskClear, taskId } from './task.js'

let acme_ctx_cache = null

const acmeCtxGet = async () => {
    if (acme_ctx_cache) return acme_ctx_cache
    const [acct_pem, acct_url] = FREESSL,
      [[acct_key, acct_thumb], [nonce_url, order_url]] = await Promise.all([
        accountKeyImport(acct_pem),
        acmeDir()
      ])
    acme_ctx_cache = [acct_key, acct_thumb, acct_url, nonce_url, order_url]
    return acme_ctx_cache
  },
  TIMEOUT = 15,
  deps = [
    async (domains) => acmeOrderCreate(await acmeCtxGet(), domains),
    dohTxtReady,
    async (urls) => acmeChallengeTrigger(await acmeCtxGet(), urls),
    async (url) => acmeOrderGet(await acmeCtxGet(), url),
    csrCreate,
    async (url, csr) => acmeOrderFinalize(await acmeCtxGet(), url, csr),
    async (url) => acmeCertDownload(await acmeCtxGet(), url)
  ],
  claim = (sql, min) =>
    pgQ(
      sql,
      'SELECT job_id,job_domain,job_state,job_expire FROM cert.cert_job_claim($1,$2,2,4)',
      [min, TIMEOUT]
    ),
  advance = async (
    sql,
    [id, domain_id, state, deadline],
    domain,
    min,
    [create, ready, trigger, get, make, finalize, download]
  ) => {
    const names = [domain, '*.' + domain],
      move = (tx, to) =>
        pgOne(
          tx,
          'UPDATE cert.cert_job SET state=$2 WHERE id=$1 AND state=$3 AND next_ts=$4 RETURNING id',
          [id, to, state, min + 1]
        )
    if (state === 0) {
      const [order, url, items] = await create(names)
      return pgTx(sql, async (tx) => {
        if (!(await move(tx, items.length ? 1 : 2))) return
        const [acme_order_id] = await pgOne(
          tx,
          'INSERT INTO cert.acme_order(cert_job_id,order_url,finalize_url) VALUES ($1,$2,$3) RETURNING id',
          [id, order, url]
        )
        for (const [challenge, value] of items) {
          const cid = await enqueue(tx, domain_id, ACME, value, min, deadline)
          await pgE(
            tx,
            'INSERT INTO cert.acme_authorization(acme_order_id,challenge_id,url) VALUES ($1,$2,$3)',
            [acme_order_id, cid, challenge]
          )
        }
      })
    }
    if (state === 1) {
      const rows = await pgQ(
        sql,
        `SELECT a.url,c.value FROM cert.acme_order o JOIN cert.acme_authorization a ON a.acme_order_id=o.id
        JOIN cert.challenge_value c ON c.id=a.challenge_id WHERE o.cert_job_id=$1 ORDER BY a.id`,
        [id]
      )
      if (
        !rows.length ||
        !(await ready(
          ACME_RR + '.' + domain,
          rows.map((r) => r[1])
        ))
      )
        return
      await trigger(rows.map((r) => r[0]))
      return move(sql, 2)
    }
    let [order, url, key] = await pgOne(
        sql,
        `SELECT a.order_url,a.finalize_url,a.pending_key FROM cert.acme_order a JOIN cert.cert_job j ON a.cert_job_id=j.id
         WHERE j.id=$1 AND j.state=$2 AND j.next_ts=$3`,
        [id, state, min + 1]
      ),
      [status, , cert] = await get(order)
    if (status === 'ready' && state === 2) {
      const [pem, csr] = await make(domain, names)
      // Persist the key before finalization, even if the CA response is lost.
      const saved = await pgTx(sql, async (tx) => {
        if (!(await move(tx, 3))) return false
        await pgE(
          tx,
          'UPDATE cert.acme_order SET pending_key=$2 WHERE cert_job_id=$1',
          [id, pem]
        )
        return true
      })
      if (!saved) return
      key = pem
      ;[status, cert] = await finalize(url, csr)
    }
    if (status === 'invalid') throw Error('Invalid order')
    if (status !== 'valid' || !cert || !key) return
    const crt = await download(cert),
      [start, expiry] = certValidity(crt).map(nowMin)
    await pgTx(sql, async (tx) => {
      if (
        !(await pgOne(
          tx,
          'SELECT id FROM cert.cert_job WHERE id=$1 AND state=3 AND next_ts=$2 FOR UPDATE',
          [id, min + 1]
        ))
      )
        return
      await retireOrder(tx, id)
      await pgE(tx, 'DELETE FROM cert.cert_job WHERE id=$1', [id])
      await taskClear(tx, await taskId(tx, CERT_ISSUE), domain_id)
      await pgE(
        tx,
        `INSERT INTO cert.cert(domain_id,crt,key,expire_ts,update_ts) VALUES ($1,$2,$3,$4,$5)
        ON CONFLICT(domain_id) DO UPDATE SET crt=EXCLUDED.crt,key=EXCLUDED.key,expire_ts=EXCLUDED.expire_ts,update_ts=EXCLUDED.update_ts`,
        [domain_id, crt, key, expiry, min]
      )
      await pgE(tx, 'UPDATE cert.domain SET renew_ts=$2 WHERE id=$1', [
        domain_id,
        renewAt(start, expiry)
      ])
      await release(tx, domain_id, ACME, min)
    })
  }

export const certCronTick = async (sql, domains, min, dep = deps) => {
  await jobTimeoutSweep(sql, min)
  const map = new Map(domains.map(([id, name]) => [String(id), name])),
    rows = await claim(sql, min)
  await Promise.all(
    rows.map(async (row) => {
      const [id, domain_id, state] = row
      try {
        await advance(sql, row, map.get(String(domain_id)), min, dep)
      } catch {
        // A prior finalize may have succeeded. Poll with its saved key until the deadline.
        if (
          state === 3 ||
          (state === 2 &&
            (await pgOne(
              sql,
              'SELECT 1 FROM cert.cert_job WHERE id=$1 AND state=3',
              [id]
            )))
        )
          return
        await jobFail(sql, id, min, 2, min + 1)
        console.error('ACME failed cert_job=' + id)
      }
    })
  )
}
