import { pgOne } from 'lib/db/pg.js'
import nowMin from 'lib/time/nowMin.js'
import { domainConfig } from './DOMAIN.js'

let cache, source

const run = async (name, task) => {
  try {
    await task()
  } catch {
    console.error('Certificate ' + name + ' task failed')
  }
}

export const tickClaim = async (sql, min, conf, saas = []) => {
    const args = [min, saas.length > 0]
    if (!conf) return pgOne(sql, 'SELECT * FROM cert.tick($1,$2)', args)
    const [params, resolve] = domainConfig(conf),
      [acme, dns, cdn, cf, bindings] = await pgOne(
        sql,
        'SELECT * FROM cert.tick($1,$2,$3::jsonb,$4::jsonb)',
        [...args, ...params]
      )
    return [acme, dns, cdn, cf, resolve(bindings)]
  },
  certCronLazy = async (sql, ms, secret, sites, saas, acme_account) => {
    const min = nowMin(ms),
      [acme, dns, cdn, cf, loaded] = await tickClaim(
        sql,
        min,
        cache && source === sites ? null : sites,
        saas
      ),
      domains = loaded ?? cache
    cache = domains
    source = sites
    // All database users must settle before the outer OPS callback returns.
    const tasks = []
    if (secret && (cf || min % 60 === 0))
      tasks.push(
        run('saas', async () => {
          const { syncDue } = await import('./saas.js')
          await syncDue(sql, JSON.parse(secret), saas, min)
        })
      )
    if (acme.length)
      tasks.push(
        run('acme', async () => {
          const { certCronTick, dependencies } = await import('./step.js')
          await certCronTick(
            sql,
            domains,
            min,
            acme,
            dependencies(acme_account)
          )
        })
      )
    if (dns.length)
      tasks.push(
        run('dns', async () => {
          const { challengeTick } = await import('./challenge.js')
          await challengeTick(sql, domains, min, dns)
        })
      )
    if (cdn.length)
      tasks.push(
        run('cdn', async () => {
          const { cdnCronTick } = await import('./cdn/sync.js')
          await cdnCronTick(sql, domains, min, cdn)
        })
      )
    await Promise.all(tasks)
  }
