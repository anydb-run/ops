import { pgOne, pgQ } from 'lib/db/pg.js'
import nowMin from 'lib/time/nowMin.js'
import resolve from 'lib/dns/resolve.js'
import { flatOpen, flatRead, flatSync } from 'lib/cloud/huawei/flat.js'
import { FLAT } from 'conf/cert/DOMAIN.js'

const PARALLEL = 2,
  BATCH = 4,
  TIMEOUT_MS = 20000,
  LOOKUP = 1,
  PROVIDER = 2,
  work = async (
    request,
    [id, domain, line, target, subnet, lease, missing6],
    lookup,
    signal
  ) => {
    let err = LOOKUP
    try {
      const address = await lookup(target, subnet, signal)
      err = PROVIDER
      const [req, snapshot] = await request(domain)
      await flatSync(
        req,
        domain,
        line,
        target,
        address,
        missing6,
        true,
        snapshot
      )
      return [id, lease, 0, !address[1].length]
    } catch (cause) {
      const detail =
        /^(?:DNS HTTP [0-9]+|Incomplete DNS answer|Invalid edge address|Missing edge address|DNS update pending|DNS record not safe to replace)$/.test(
          cause.message
        )
          ? cause.message
          : (cause.message.match(/DNS\.\d+/)?.[0] ?? cause.name)
      console.error('flat failed', domain, line, err, detail)
      return [id, lease, err, false]
    }
  }

export const flatTick = async (
  sql,
  config = FLAT,
  lookup = resolve,
  open = flatOpen,
  clock = nowMin
) => {
  const min = clock(),
    routes = config.flatMap(([domain, , lines]) =>
      lines.map((line) => [domain, ...line])
    ),
    due = await pgQ(sql, 'SELECT * FROM flat.claim($1::jsonb,$2,$3)', [
      JSON.stringify(routes),
      min,
      BATCH
    ])
  if (!due.length) return
  if (clock() !== min) throw Error('Delayed flatten claim')
  const credentials = new Map(config),
    signal = AbortSignal.timeout(TIMEOUT_MS),
    zones = new Map(),
    snapshot = async (domain) => {
      const req = await open(credentials.get(domain), domain, signal)
      return [req, await flatRead(req, domain)]
    },
    request = (domain) => {
      if (!zones.has(domain)) zones.set(domain, snapshot(domain))
      return zones.get(domain)
    },
    result = []
  // Share one initial read per apex. Verification always uses fresh records.
  for (let i = 0; i < due.length; i += PARALLEL) {
    result.push(
      ...(await Promise.all(
        due
          .slice(i, i + PARALLEL)
          .map((row) => work(request, row, lookup, signal))
      ))
    )
  }
  const [count] = await pgOne(sql, 'SELECT flat.finish($1::jsonb,$2)', [
    JSON.stringify(result),
    clock()
  ])
  if (Number(count) !== due.length || result.some(([, , err]) => err))
    throw Error('Incomplete flatten batch')
}
