import { step } from './queue.js'
import verify from 'lib/cdn/verify.js'
import batch from './batch.js'

const WINDOW_MS = 12000,
  MAX_BATCH = 16,
  ENTRY_LIMIT = 96,
  PAGE_LIMIT = 256

// Stop only between batches. A zero limit still acknowledges the last results.
export default async (
  db,
  host,
  origin,
  edge_map,
  priority = null,
  signal,
  inspect = verify
) => {
  const until = performance.now() + WINDOW_MS,
    expired = () => performance.now() >= until,
    limit = priority ? ENTRY_LIMIT : PAGE_LIMIT
  let receipt_li = [],
    processed = 0,
    failed = 0
  for (let i = 0; i <= MAX_BATCH; ++i) {
    const drain = i === MAX_BATCH || signal?.aborted || expired(),
      task_li = await step(db, host, receipt_li, drain ? 0 : limit, priority)
    if (!task_li.length) break
    const [ack_li, count, failures] = await batch(
      task_li,
      host,
      origin,
      edge_map,
      inspect,
      priority,
      expired
    )
    receipt_li = ack_li
    processed += count
    failed += failures
  }
  return [processed, failed]
}
