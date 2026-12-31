import mapLimit from 'lib/async/mapLimit.js'
import { CDN_SYNC } from 'lib/cdn/provider.js'
import { pgE } from 'lib/db/pg.js'
import { CDN_CRED, CDN_FN, CDN_ID, DOM_CDN_LI, DOM_NAME } from '../DOMAIN.js'

const MAX_SYNC = 4,
  NO_CERT = 2,
  FAILED = 4,
  account = (open, keys) => {
    const domains = []
    let provider
    return [
      domains,
      async (domain, crt, key) => {
        provider ??= open(...keys)
        await provider[CDN_SYNC]({ domain, crt, key, domains })
      }
    ]
  },
  run = async (targets, [id, cdn_id, crt, key]) => {
    try {
      if (!crt || !key) throw Error('Missing certificate')
      const [domain, sync] = targets.get(String(cdn_id))
      await sync(domain, crt, key)
      return [String(id), 0]
    } catch {
      console.error('CDN retry cdn_job=' + id)
      return [String(id), !crt || !key ? NO_CERT : FAILED]
    }
  }

export const cdnCronTick = async (sql, domains, min, rows) => {
  if (!rows.length) return
  // The config decoder interns credentials. Distinguish services sharing a key.
  const targets = new Map(),
    accounts = new Map(),
    claimed = new Set(rows.map(([, id]) => String(id)))
  for (const dom of domains) {
    for (const cdn of dom[DOM_CDN_LI]) {
      const id = String(cdn[CDN_ID]),
        open = cdn[CDN_FN],
        keys = cdn[CDN_CRED]
      if (!claimed.has(id)) continue
      if (!accounts.has(keys)) accounts.set(keys, new Map())
      const clients = accounts.get(keys)
      if (!clients.has(open)) clients.set(open, account(open, keys))
      const [scope, sync] = clients.get(open)
      scope.push(dom[DOM_NAME])
      targets.set(id, [dom[DOM_NAME], sync])
    }
  }
  const results = await mapLimit(rows, MAX_SYNC, run.bind(null, targets))
  await pgE(sql, 'SELECT cert.cdn_finish($1,$2,$3::jsonb)', [
    min,
    min + 2,
    JSON.stringify(results)
  ])
}
