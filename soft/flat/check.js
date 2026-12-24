import { pgOne } from 'lib/db/pg.js'
import verifier from './verify.js'
import resolve from 'lib/dns/resolve.js'
import { flatOpen } from 'lib/cloud/huawei/flat.js'
import mapLimit from 'lib/async/mapLimit.js'

const CHECK_MS = 40000,
  ZONE_LIMIT = 2

export default async (sql, site_li) => {
  console.log('Checking database')
  // Resolve the claim signature without running the state-changing function.
  await pgOne(
    sql,
    `select flat.finish('[]'::jsonb,0), (select id from flat.route limit 1),
      (select job from flat.claim('[]'::jsonb,0,1,1) limit 0)`
  )
  const verify = verifier(),
    signal = AbortSignal.timeout(CHECK_MS),
    cache = new Map()
  await mapLimit(
    site_li,
    ZONE_LIMIT,
    async ([domain, credential, line_li, path_li]) => {
      console.log('Checking zone', domain)
      const req = await flatOpen(credential, domain, signal)
      await req('GET', '?limit=1')
      for (const [line, target, subnet] of line_li) {
        const key = JSON.stringify([target, subnet])
        if (!cache.has(key)) cache.set(key, resolve(target, subnet, signal))
        const pair = await cache.get(key),
          [v4, v6] = pair,
          ok = await verify(domain, pair, signal, path_li)
        console.log(domain, line, v4.length, v6.length, ok ? 'ok' : 'failed')
        if (!ok) throw Error('Unhealthy edge')
      }
    }
  )
}
