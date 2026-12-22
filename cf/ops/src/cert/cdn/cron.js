import { pgOne } from 'lib/db/pg.js'
import nowMin from 'lib/time/nowMin.js'
import OPS from '_/db/pg/OPS.js'
import { certDomainLi } from '../DOMAIN.js'

export const cdnWorkDue = async (sql, min) =>
    !!(await pgOne(
      sql,
      'SELECT 1 WHERE EXISTS(SELECT FROM cert.cdn_job WHERE next_ts <= $1) OR EXISTS(SELECT FROM cert.cdn WHERE active AND reconcile_ts > 0 AND reconcile_ts <= $1)',
      [min]
    )),
  cdnCronLazy = async (ms, sql) => {
    const min = nowMin(ms),
      work = async (sql) => {
        if (!(await cdnWorkDue(sql, min))) return 0
        const domains = await certDomainLi(sql),
          { cdnCronTick } = await import('./sync.js')
        return cdnCronTick(sql, domains, min)
      }
    return sql ? work(sql) : OPS(work)
  }
