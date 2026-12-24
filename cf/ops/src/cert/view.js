import { HOST, SSL, decode } from './cf/code.js'
import { pgOne } from 'lib/db/pg.js'
import nowMin, { MIN_PER_DAY } from 'lib/time/nowMin.js'

export const domainView = (domain_li, now_min) =>
  domain_li.map((dom) => ({
    id: dom.id,
    domain: dom.domain,
    cloud: dom.cloud,
    service: dom.service,
    has_cert: dom.expire_ts !== null,
    expire_ts: dom.expire_ts,
    update_ts: dom.update_ts,
    days_left:
      dom.expire_ts === null
        ? null
        : Math.round(((dom.expire_ts - now_min) * 10) / MIN_PER_DAY) / 10,
    job:
      dom.state === null
        ? null
        : {
            state: dom.state,
            next_ts: dom.next_ts,
            expire_ts: dom.deadline,
            retry: dom.retry,
            err: dom.err
          },
    dns_li: dom.dns_li,
    cdn_li: dom.cdn_li.map((cdn) => ({
      id: cdn.id,
      cloud: cdn.cloud,
      service: cdn.service,
      job:
        cdn.job_id === null
          ? null
          : {
              id: cdn.job_id,
              next_ts: cdn.next_ts,
              retry: cdn.retry,
              err: cdn.err
            }
    }))
  }))

export default async (sql) => {
  const now_min = nowMin(),
    { domain_li, saas } = (await pgOne(sql, 'SELECT cert.view_state()'))[0]
  return {
    ok: true,
    now_min,
    domain_li: domainView(domain_li, now_min),
    saas: saas.map((row) => ({
      hostname: row.hostname,
      host_status: decode(HOST, row.host_status),
      ssl_status: decode(SSL, row.ssl_status),
      expire_ts: row.expire_ts,
      check_ts: row.check_ts,
      next_ts: row.next_ts,
      retry: row.retry,
      err: row.err
    }))
  }
}
