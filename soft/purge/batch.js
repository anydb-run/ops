import { submitReason } from './failure.js'
import mapLimit from 'lib/async/mapLimit.js'
import purgeBatch from 'lib/cdn/purge.js'
import { INVALID, SUBMIT, UNAVAILABLE } from 'lib/cdn/verify.js'
import { pathEncode } from 'lib/http/rfc3986.js'

const ORIGIN = 0,
  SUBMIT_PURGE = 1,
  DEFER = 6,
  ENTRY_WIDTH = 4,
  ORIGIN_WIDTH = 12,
  EDGE_WIDTH = 48,
  group = (task_li, edge_map, record) => {
    const send_map = new Map(),
      origin_li = [],
      edge_li = []
    let home
    for (const row of task_li) {
      const [, , phase, kind, raw, expected, mime] = row
      if (!edge_map.has(kind)) {
        record(row, INVALID)
        continue
      }
      const path =
        phase === ORIGIN && raw === '/' ? '/index.html' : pathEncode(raw)
      if (phase === SUBMIT_PURGE) {
        if (!send_map.has(kind)) send_map.set(kind, [])
        send_map.get(kind).push([row, path])
        continue
      }
      // Paths are unique per site. Only the two homepage URLs share an origin key.
      const row_li = [row]
      if (phase === ORIGIN && path === '/index.html') {
        if (home) {
          const [hash, type, alias_li] = home
          if (hash === expected && type === mime) {
            alias_li.push(row)
            continue
          }
        }
        home = [expected, mime, row_li]
      }
      const check_li = phase === ORIGIN ? origin_li : edge_li
      check_li.push([phase, kind, path, expected, mime, row_li])
    }
    return [send_map, origin_li, edge_li]
  },
  submit = async (host, [limit, send, consume], item_li, expired, record) => {
    let paused = false
    for (const [row_li, url_li] of purgeBatch(limit, host, item_li)) {
      // Charge a failed attempt only to URLs actually sent in this request.
      let code = DEFER,
        reason
      if (!paused && !expired()) {
        try {
          await send(url_li, row_li)
          code = 0
        } catch (err) {
          reason = submitReason(err)
          paused = true
          code = SUBMIT
        }
      }
      for (const row of row_li) record(row, consume(row) ? 0 : code, reason)
    }
  },
  probe = async (
    host,
    origin,
    edge_map,
    inspect,
    [phase, kind, path, expected, mime]
  ) => {
    try {
      if (phase === ORIGIN)
        return await inspect(
          origin.hostname,
          null,
          origin.pathname + path,
          expected,
          mime
        )
      const [addresses] = edge_map.get(kind),
        ip_li = await addresses(),
        check = (ip) => inspect(host, ip, path, expected, mime)
      if (!ip_li.length) return UNAVAILABLE
      if (path !== '/' && path !== '/index.html') {
        const code = await check(ip_li[0])
        // A reachable node serving stale bytes must not be masked by its peer.
        if (code === UNAVAILABLE && ip_li[1]) return await check(ip_li[1])
        return code
      }
      const code_li = await Promise.all(ip_li.map(check))
      return code_li.find(Boolean) ?? 0
    } catch {
      return UNAVAILABLE
    }
  }

export default async (
  task_li,
  host,
  origin,
  edge_map,
  inspect,
  priority,
  expired
) => {
  let processed = 0,
    failed = 0
  const receipt_li = [],
    reasons = new Map(),
    record = ([id, ticket], code, reason) => {
      if (code && reason) reasons.set(id, reason)
      receipt_li.push([id, ticket, code])
      if (code === DEFER) return
      ++processed
      if (code) ++failed
    },
    [send_map, origin_li, edge_li] = group(task_li, edge_map, record),
    verifyGroup = async (item) => {
      const [, , , , , row_li] = item,
        code = expired()
          ? DEFER
          : await probe(host, origin, edge_map, inspect, item)
      for (const row of row_li) record(row, code)
    },
    // Keep both probe groups within the lane limit, even on mixed batches.
    work_li = priority
      ? [mapLimit([...origin_li, ...edge_li], ENTRY_WIDTH, verifyGroup)]
      : [
          mapLimit(origin_li, ORIGIN_WIDTH, verifyGroup),
          mapLimit(
            edge_li,
            EDGE_WIDTH - Math.min(ORIGIN_WIDTH, origin_li.length),
            verifyGroup
          )
        ]
  for (const [kind, item_li] of send_map) {
    const [, send] = edge_map.get(kind)
    work_li.push(submit(host, send, item_li, expired, record))
  }
  await Promise.all(work_li)
  return [receipt_li, processed, failed, reasons]
}
