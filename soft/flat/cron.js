import mapLimit from 'lib/async/mapLimit.js'
import { pgOne0, pgQ } from 'lib/db/pg.js'
import nowMin from 'lib/time/nowMin.js'
import resolve from 'lib/dns/resolve.js'
import verifier from './verify.js'
import { flatOpen, flatSync, UNVERIFIED } from 'lib/cloud/huawei/flat.js'

const PARALLEL = 2,
  PER_PROVIDER = 4,
  MAX_ROUTE = 16,
  TIMEOUT_MS = 42000,
  PROBE_MS = 30000,
  LOOKUP = 1,
  PROVIDER = 2,
  deadlineAt = (start, limit) => {
    const left = Math.floor(limit - (performance.now() - start))
    return left > 0 ? AbortSignal.timeout(left) : AbortSignal.abort()
  },
  groupRun = (row_li, key, work) =>
    mapLimit([...Map.groupBy(row_li, key).values()], PARALLEL, work),
  failed = ([id, domain, line, , , lease], err, cause) => {
    const message = typeof cause?.message === 'string' ? cause.message : '',
      detail =
        /^(?:DNS HTTP [0-9]{3}|Incomplete DNS answer|Invalid edge address|Missing edge address|DNS update pending|DNS record not safe to replace|DNS changed during (?:verification|cleanup)|HTTPS validation failed)$/.test(
          message
        )
          ? message
          : (message.match(/DNS\.\d{1,8}\b/)?.[0] ?? 'Error')
    console.error('flat failed', domain, line, err, detail)
    return [id, lease, err, false]
  },
  zoneSync = async (
    job_li,
    config,
    address,
    open,
    verify,
    signal,
    deadline
  ) => {
    const [[, domain]] = job_li,
      [, credential, , path_li] = config.get(domain),
      entry_li = job_li.map(([, , line, target, , , missing6, src]) => [
        line,
        target,
        address.get(src),
        missing6
      ]),
      beforeWrite = (pair) => verify(domain, pair, deadline, path_li)
    try {
      const req = await open(credential, domain, signal),
        error_li = await flatSync(req, domain, entry_li, beforeWrite)
      return job_li.map((row, i) => {
        const [id, , , , , lease, , src] = row,
          error = error_li[i],
          [, v6] = address.get(src)
        return error
          ? failed(
              row,
              error.code === UNVERIFIED ? UNVERIFIED : PROVIDER,
              error
            )
          : [id, lease, 0, !v6.length]
      })
    } catch (error) {
      return job_li.map((row) => failed(row, PROVIDER, error))
    }
  }

export default async (
  start,
  sql,
  site_li,
  lookup = resolve,
  open = flatOpen,
  clock = nowMin,
  verify = verifier()
) => {
  const min = clock(),
    route_li = site_li.flatMap(([domain, , line_li]) =>
      line_li.map((line) => [domain, ...line])
    ),
    due_li = await pgQ(
      sql,
      'SELECT * FROM flat.claim($1::text::jsonb,$2,$3,$4)',
      [JSON.stringify(route_li), min, PER_PROVIDER, MAX_ROUTE]
    )
  if (!due_li.length) return
  if (clock() !== min) throw Error('Delayed flatten claim')
  const config = new Map(
      site_li.map((row) => {
        const [domain] = row
        return [domain, row]
      })
    ),
    signal = deadlineAt(start, TIMEOUT_MS),
    deadline = deadlineAt(start, PROBE_MS),
    result_li = [],
    address = new Map()

  // Resolve each provider, target and ECS prefix once, even across DNS accounts.
  await groupRun(
    due_li,
    ([, , , , , , , src]) => src,
    async (job_li) => {
      const [[, , , target, subnet, , , src]] = job_li
      try {
        signal.throwIfAborted()
        address.set(src, await lookup(target, subnet, signal))
      } catch (error) {
        for (const row of job_li) result_li.push(failed(row, LOOKUP, error))
      }
    }
  )
  const ready_li = due_li.filter(([, , , , , , , src]) => address.has(src)),
    zone_li = await groupRun(
      ready_li,
      ([, domain]) => domain,
      (job_li) =>
        zoneSync(job_li, config, address, open, verify, signal, deadline)
    )
  result_li.push(...zone_li.flat())
  const count = await pgOne0(sql, 'SELECT flat.finish($1::text::jsonb,$2)', [
    JSON.stringify(result_li),
    clock()
  ])
  if (Number(count) !== due_li.length || result_li.some(([, , err]) => err))
    throw Error('Incomplete flatten batch')
}
