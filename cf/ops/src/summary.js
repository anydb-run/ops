import { pgOne } from 'lib/db/pg.js'
import nowMin from 'lib/time/nowMin.js'
import { domainView } from './cert/view.js'
import { monitorConfig } from './monitor/view.js'

export default async (sql, conf) => {
  const now_min = nowMin(),
    [monitor, domains] = await pgOne(
      sql,
      'SELECT monitor.view_state($1::jsonb),cert.domain_state()',
      [monitorConfig(conf)]
    )
  return {
    ok: true,
    now_min,
    monitor,
    cert: { domain_li: domainView(domains, now_min) }
  }
}
