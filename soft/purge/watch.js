import pgWatch from '../lib/bun/pgWatch.js'
import { CHANNEL, plan } from './queue.js'

const PRIORITY_LI = [true, false, null],
  MAX_IDLE_MS = 60000,
  EMPTY_CLAIM_MS = 1000,
  // SKIP LOCKED can yield no work despite a due row. Back off this host only.
  laneNew = (priority) => {
    const retry_at = new Map(),
      defer = (host) => retry_at.set(host, performance.now() + EMPTY_CLAIM_MS)
    let previous
    const pick = (row_li) => {
      const lane = row_li.filter(([, key]) => key === priority),
        offset = lane.findIndex(([host]) => host === previous) + 1,
        now = performance.now()
      let delay = MAX_IDLE_MS
      for (let i = 0; i < lane.length; ++i) {
        const [host, , ms] = lane[(offset + i) % lane.length],
          wait = Math.max(ms, Math.ceil((retry_at.get(host) ?? 0) - now))
        if (wait > 0) {
          delay = Math.min(delay, wait)
          continue
        }
        previous = host
        retry_at.delete(host)
        return [host, MAX_IDLE_MS]
      }
      return [null, delay]
    }
    return [pick, defer]
  }

// Give public GETs their own lane so they cannot starve CDN submissions.
export default async (db, host_li, work, signal) => {
  let failure
  const busy = new Map(),
    lane_map = new Map(
      PRIORITY_LI.map((priority) => [priority, laneNew(priority)])
    ),
    execute = async (host, priority, defer, wake) => {
      try {
        if ((await work(host, priority)) === 0) defer(host)
      } catch (err) {
        failure ??= err ?? Error('Purge failed')
      } finally {
        busy.delete(priority)
        wake()
      }
    },
    scan = async (wake) => {
      if (failure !== undefined) throw failure
      if (busy.size === lane_map.size) return MAX_IDLE_MS
      const row_li = await plan(db, host_li)
      if (failure !== undefined) throw failure
      if (signal.aborted) return MAX_IDLE_MS
      let delay = MAX_IDLE_MS
      for (const [priority, [pick, defer]] of lane_map) {
        if (busy.has(priority)) continue
        const [host, wait] = pick(row_li)
        if (host) busy.set(priority, execute(host, priority, defer, wake))
        delay = Math.min(delay, wait)
      }
      return delay
    }
  try {
    await pgWatch(db, CHANNEL, scan, signal)
  } finally {
    await Promise.allSettled(busy.values())
  }
  if (failure !== undefined) throw failure
}
