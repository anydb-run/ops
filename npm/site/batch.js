import { createHash } from 'node:crypto'
import { pgQ } from 'lib/db/pg.js'
import { memoryInventory } from '../s3/index.js'

const BYTE_LIMIT = 256 * 1024,
  READ_LIMIT = 32768,
  PARTS = 256,
  HASH_BYTES = 32,
  // TiDB needs constant bytea bounds to estimate selectivity. No file data enters SQL.
  bound = (n) => "'\\x" + n.toString(16).padStart(2, '0') + "'::bytea",
  liveSql = (changed) => {
    const range_li = []
    for (let i = 0; i < PARTS; ++i) {
      if (!changed[i]) continue
      const start = i
      while (changed[i + 1]) ++i
      const lower = 'f.digest>=' + bound(start)
      range_li.push(
        i === PARTS - 1
          ? lower
          : '(' + lower + ' and f.digest<' + bound(i + 1) + ')'
      )
    }
    return `select f.object_id::text,f.asset,o.key,f.digest
      from release_file f join object o on o.id=f.object_id
      where f.release_id=$1 and f.object_id>$2
      ${range_li.length ? 'and (' + range_li.join(' or ') + ')' : ''}
      order by f.object_id limit $3`
  },
  prepare = (hash, groups, file_map, kind) => {
    const entries = new Map(),
      bytes = Buffer.allocUnsafe(HASH_BYTES)
    hash.update('[')
    for (const row of memoryInventory(file_map)) {
      const [key, digest] = row,
        json = JSON.stringify(row),
        size = Buffer.byteLength(json)
      if (size + 2 > BYTE_LIMIT) throw Error('Oversized manifest entry')
      if (entries.size) hash.update(',')
      hash.update(json)
      bytes.write(digest, 'base64')
      const part = bytes[0]
      groups[part].update(kind).update(json)
      entries.set(key, [row, json, size, part])
    }
    hash.update(']')
    return entries
  },
  ordered = (delta, first_key) => {
    const iter = delta.values()
    if (!first_key) return iter
    const first = delta.get(first_key)
    return Iterator.concat(
      [first],
      iter.filter((entry) => entry !== first)
    )
  }

export const ROW_LIMIT = 1024,
  manifest = ([asset_map, page_map]) => {
    if (!page_map.has('index.html') || !asset_map.size)
      throw Error('Incomplete build')
    const hash = createHash('sha3-256').update('['),
      groups = Array.from({ length: PARTS }, () => createHash('sha3-256')),
      asset = prepare(hash, groups, asset_map, 'a')
    hash.update(',')
    const page = prepare(hash, groups, page_map, 'p'),
      parts = Buffer.concat(groups.map((group) => group.digest()))
    return [asset, page, hash.update(']').digest('hex'), parts]
  },
  // The release lease pins the previous digests until the delta commits.
  diff = async (db, live, asset, page, parts, previous) => {
    const asset_rm = [],
      page_rm = []
    if (!live) return [asset_rm, page_rm]
    const changed = new Uint8Array(PARTS)
    let count = 0
    for (let i = 0; i < PARTS; ++i) {
      const start = i * HASH_BYTES,
        end = start + HASH_BYTES
      if (parts.compare(previous, start, end, start, end)) {
        changed[i] = 1
        ++count
      }
    }
    // Dense changes are cheaper as a single sequential read than two lookups per key.
    if (count < PARTS / 2) {
      for (const delta of [asset, page])
        for (const [key, [, , , part]] of delta)
          if (!changed[part]) delta.delete(key)
    } else changed.fill(0)
    const sql = liveSql(changed)
    let cursor = '0'
    for (;;) {
      const row_li = await pgQ(db, sql, [live, cursor, READ_LIMIT])
      for (const [id, is_asset, key, digest] of row_li) {
        const delta = is_asset ? asset : page,
          entry = delta.get(key)
        if (!entry) {
          const removed = is_asset ? asset_rm : page_rm
          removed.push(id)
          continue
        }
        const [[, expected]] = entry
        if (digest.toBase64() === expected) delta.delete(key)
      }
      if (row_li.length < READ_LIMIT) break
      const [last] = row_li.at(-1)
      cursor = last
    }
    return [asset_rm, page_rm]
  }

// Count brackets, separators and UTF-8 bytes before emitting a complete batch.
export function* batches(delta, removed, first_key) {
  const iter = ordered(delta, first_key)
  let entry = iter.next().value,
    offset = 0
  while (entry || offset < removed.length) {
    const row_li = [],
      json_li = []
    let bytes = 1
    while (entry && row_li.length < ROW_LIMIT) {
      const [row, json, size] = entry
      bytes += size + 1
      if (bytes > BYTE_LIMIT) break
      row_li.push(row)
      json_li.push(json)
      entry = iter.next().value
    }
    yield [
      row_li,
      '[' + json_li.join(',') + ']',
      removed.slice(offset, offset + ROW_LIMIT)
    ]
    offset += ROW_LIMIT
  }
}
