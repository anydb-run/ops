import { SAAS } from 'conf/cert/DOMAIN.js'
import { pgOne } from 'lib/db/pg.js'
import nowMin from 'lib/time/nowMin.js'
import OPS from '_/db/pg/OPS.js'
import { certDomainLi } from './DOMAIN.js'

export const workDue = (sql, min) =>
    pgOne(
      sql,
      `SELECT
    EXISTS(SELECT FROM cert.retry_jobs($1))
    OR EXISTS(SELECT FROM cert.cert_job WHERE state<>9 AND (next_ts<=$1 OR expire_ts<=$1))
    OR EXISTS(SELECT FROM cert.renewal_domains($1,1)),
    EXISTS(SELECT FROM cert.cf_hostname WHERE next_ts<=$1)
    OR ($2 AND NOT EXISTS(SELECT FROM cert.cf_hostname))`,
      [min, SAAS.length > 0]
    ),
  certCronLazy = async (ms, secret, ctx, sql) => {
    const min = nowMin(ms),
      work = async (sql) => {
        const domains = await certDomainLi(sql),
          [acme, cf] = await workDue(sql, min)
        if (secret && (cf || min % 60 === 0)) ctx.waitUntil(cfRun(min, secret))
        if (!acme) return false
        const { certCronTick } = await import('./step.js')
        await certCronTick(sql, domains, min)
        return true
      }
    return sql ? work(sql) : OPS(work)
  }

const cfRun = async (min, secret) => {
  try {
    const { default: run } = await import('./saas.js')
    await run(min, secret)
    console.log('cron saas ok')
  } catch {
    console.error('cron saas failed')
  }
}
