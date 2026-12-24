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
import { pgQ } from 'lib/db/pg.js'
import { ACME_RR, dohTxtReady } from 'lib/dns/challenge.js'
import nowMin from 'lib/time/nowMin.js'
import { renewAt } from 'lib/cdn/renew.js'

export const dependencies = (account) => {
  let acme_ctx_cache
  const load = async () => {
      const [acct_pem, acct_url] = account,
        [[acct_key, acct_thumb], [nonce_url, order_url]] = await Promise.all([
          accountKeyImport(acct_pem),
          acmeDir()
        ])
      return [acct_key, acct_thumb, acct_url, nonce_url, order_url]
    },
    acmeCtxGet = () => (acme_ctx_cache ??= load()),
    deps = [
      async (domains) => acmeOrderCreate(await acmeCtxGet(), domains),
      dohTxtReady,
      async (urls) => acmeChallengeTrigger(await acmeCtxGet(), urls),
      async (url) => acmeOrderGet(await acmeCtxGet(), url),
      csrCreate,
      async (url, csr) => acmeOrderFinalize(await acmeCtxGet(), url, csr),
      async (url) => acmeCertDownload(await acmeCtxGet(), url)
    ]
  return deps
}
const issued = async (id, status, cert, download) => {
    if (status !== 'valid' || !cert) return
    const crt = await download(cert),
      [start, expiry] = certValidity(crt).map(nowMin)
    return [id, 3, crt, expiry, renewAt(start, expiry)]
  },
  advance = async (
    pending,
    [id, , state, order, url, has_key, items],
    domain,
    [create, ready, trigger, get, make, finalize, download]
  ) => {
    const names = [domain, '*.' + domain]
    if (state === 0) {
      const [order_url, finalize_url, challenges] = await create(names)
      return [id, 0, order_url, finalize_url, challenges]
    }
    if (state === 1) {
      if (
        !items?.length ||
        !(await ready(
          ACME_RR + '.' + domain,
          items.map(([, value]) => value)
        ))
      )
        return
      await trigger(items.map(([challenge]) => challenge))
      return [id, 1]
    }
    const [status, , cert] = await get(order)
    if (status === 'ready' && state === 2) {
      const [pem, csr] = await make(domain, names)
      // The CA must see the CSR only after the key is durable.
      pending.set(id, async () => {
        try {
          const [next, certificate] = await finalize(url, csr)
          return await issued(id, next, certificate, download)
        } catch {
          // Poll the saved order on the next tick if the CA response was lost.
          return
        }
      })
      return [id, 2, pem]
    }
    if (status === 'invalid') throw Error('Invalid order')
    if (has_key) return issued(id, status, cert, download)
  },
  finish = async (sql, min, results) => {
    const ready = []
    if (results.length) {
      const updates = await pgQ(
        sql,
        'SELECT * FROM cert.acme_finish($1,$2::jsonb)',
        [min, JSON.stringify(results)]
      )
      for (const [id, prepared] of updates) {
        if (prepared) ready.push(id)
        else console.error('ACME failed cert_job=' + id)
      }
    }
    return ready
  }

export const certCronTick = async (sql, domains, min, rows, dep) => {
  if (!rows.length) return
  const map = new Map(domains.map(([id, name]) => [String(id), name])),
    pending = new Map(),
    results = (
      await Promise.all(
        rows.map(async (row) => {
          const [id, domain_id, state] = row
          try {
            const domain = map.get(domain_id)
            if (!domain) throw Error('Missing ACME domain')
            return await advance(pending, row, domain, dep)
          } catch {
            // A prior finalize may have succeeded. Poll until the deadline.
            if (state !== 3) return [id, 9]
          }
        })
      )
    ).filter(Boolean)
  const ready = await finish(sql, min, results)
  if (ready.length) {
    const signed = await Promise.all(ready.map((id) => pending.get(id)()))
    await finish(sql, min, signed.filter(Boolean))
  }
}
