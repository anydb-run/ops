import { BOOT_KEY } from 'conf/site/_/cache.js'
import { pgQ } from 'lib/db/pg.js'
import { batches } from './batch.js'
import { DB } from './report.js'

const BATCH_TIMEOUT_MS = 210000,
  STREAM =
    'select * from dist_stream($1,$2,$3,$4::text::jsonb,$5::text::jsonb,$6::text::jsonb,$7)',
  // A lost reply can be replayed with the same lease, rows and receipts.
  step = async (db, signal, args) => {
    try {
      return await pgQ(db, STREAM, args)
    } catch (error) {
      if (error.code !== 'ERR_POSTGRES_CONNECTION_CLOSED') throw error
      signal.throwIfAborted()
      return pgQ(db, STREAM, args)
    }
  },
  single = (row, id, retry) => [[row], [id], new Set(retry ? [row[0]] : [])]

// At most one query and one upload batch can be in flight. On query failure,
// let outstanding PUTs finish, but do not schedule any more writes.
const pipeline = async (stream, write, ack_li, controller) => {
  let item = await stream.next()
  while (!item.done) {
    const [row_li, id_li, resume] = item.value,
      signal = AbortSignal.any([
        controller.signal,
        AbortSignal.timeout(BATCH_TIMEOUT_MS)
      ]),
      work = [stream.next(), write(row_li, resume, signal)]
    try {
      const [next] = await Promise.all(work)
      item = next
    } catch (error) {
      controller.abort(error)
      await Promise.allSettled(work)
      throw error
    }
    ack_li.push(...id_li)
  }
}

export default (db, draft, token, phase, advance) => {
  let changes = 0,
    batch_no = 0
  const ack_li = [],
    controller = new AbortController(),
    stream = async function* (asset, files, removed, bucket, first) {
      let home, boot
      for (const [row_li, json, retired] of batches(
        files,
        removed,
        first && BOOT_KEY
      )) {
        controller.signal.throwIfAborted()
        phase?.(DB, '登记差异 · 第 ' + ++batch_no + ' 批')
        const pending = await step(db, controller.signal, [
          draft,
          bucket,
          asset,
          json,
          JSON.stringify(retired),
          JSON.stringify(ack_li),
          token
        ])
        ack_li.length = 0
        phase?.(DB)
        changes += row_li.length + retired.length
        advance?.(row_li.length, pending.length)
        if (!pending.length) continue
        const by_key = new Map(),
          resume = new Set(),
          write_li = [],
          id_li = []
        for (const receipt of pending) by_key.set(receipt[0], receipt)
        for (const row of row_li) {
          const [key] = row,
            receipt = by_key.get(key)
          if (!receipt) continue
          const [, id, retry] = receipt
          if (!asset && key === BOOT_KEY) {
            const entry = single(row, id, retry)
            if (first) yield entry
            else boot = entry
          } else if (!asset && key === 'index.html')
            home = single(row, id, retry)
          else {
            write_li.push(row)
            id_li.push(id)
            if (retry) resume.add(key)
          }
        }
        if (write_li.length) yield [write_li, id_li, resume]
      }
      if (home) yield home
      if (boot) yield boot
    },
    transfer = (asset, delta, removed, bucket, first, write) =>
      pipeline(
        stream(asset, delta, removed, bucket, first),
        write,
        ack_li,
        controller
      ),
    finish = async (total, provider_li, paths, parts) => {
      phase?.(DB, '提交版本与缓存刷新任务')
      await pgQ(
        db,
        'select dist_finish($1,$2,$3,$4::text::jsonb,$5::text::jsonb,$6::bytea,$7::text::jsonb,$8)',
        [
          draft,
          changes,
          total,
          JSON.stringify(ack_li),
          JSON.stringify(provider_li),
          parts,
          paths,
          token
        ]
      )
      phase?.(DB)
      return changes
    }
  return [transfer, finish]
}
