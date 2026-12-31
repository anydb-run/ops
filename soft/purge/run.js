import { readStep, step } from './queue.js'
import verify from 'lib/cdn/verify.js'
import batch from './batch.js'
import readback from './readback.js'
import failure from './failure.js'

const WINDOW_MS = 12000,
  MAX_BATCH = 16,
  ENTRY_LIMIT = 96,
  PAGE_LIMIT = 256,
  READ_LIMIT = 96,
  // A zero limit commits the final receipts without acquiring another lease.
  drain = async (db, host, signal, limit, claim, work, cdn) => {
    const until = performance.now() + WINDOW_MS,
      expired = () => performance.now() >= until
    let receipts = [],
      reasons,
      previous,
      processed = 0,
      failed = 0
    for (let i = 0; i <= MAX_BATCH; ++i) {
      const tasks = await claim(
        receipts,
        i === MAX_BATCH || signal?.aborted || expired() ? 0 : limit
      )
      if (previous) await failure(db, host, cdn, receipts, reasons, previous)
      if (!tasks.length) break
      const [ack, count, failures, details] = await work(tasks, expired)
      receipts = ack
      reasons = details
      previous = failures ? tasks : null
      processed += count
      failed += failures
    }
    return [processed, failed]
  }

export const readbackRun = (db, host, cdn, signal) =>
  drain(
    db,
    host,
    signal,
    READ_LIMIT,
    readStep.bind(null, db, host),
    (tasks, expired) => readback(tasks, host, cdn, expired),
    cdn
  )

export default (
  db,
  host,
  origin,
  edge_map,
  priority = null,
  signal,
  inspect = verify
) =>
  drain(
    db,
    host,
    signal,
    priority ? ENTRY_LIMIT : PAGE_LIMIT,
    (receipts, limit) => step(db, host, receipts, limit, priority),
    (tasks, expired) =>
      batch(tasks, host, origin, edge_map, inspect, priority, expired)
  )
