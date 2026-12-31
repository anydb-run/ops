import { createHash } from 'node:crypto'
import { BinSet } from '@3-/binset'

const HASH_BYTES = 32,
  HEADER_BYTES = 4,
  snapCount = (buf) => {
    if (buf.byteLength < HEADER_BYTES) throw Error('Invalid snapshot')
    const count = new DataView(
      buf.buffer,
      buf.byteOffset,
      buf.byteLength
    ).getUint32(0, false)
    if (!count || buf.byteLength !== HEADER_BYTES + count * HASH_BYTES * 2)
      throw Error('Invalid snapshot')
    return count
  }

export const SNAP_PREFIX = '.dist/',
  snapKey = (host) => SNAP_PREFIX + host,
  entryHash = (endpoint, key, digest) =>
    createHash('sha3-256')
      .update(endpoint)
      .update('\0')
      .update(key)
      .update('\0')
      .update(digest)
      .digest(),
  keyHash = (endpoint, key) =>
    createHash('sha3-256').update(endpoint).update('\0').update(key).digest(),
  snapEncode = (entry_li, key_li) => {
    const count = entry_li.length,
      buf = Buffer.allocUnsafe(HEADER_BYTES + count * HASH_BYTES * 2),
      keys_offset = HEADER_BYTES + count * HASH_BYTES
    buf.writeUInt32BE(count, 0)
    for (let i = 0; i < count; ++i) {
      buf.set(entry_li[i], HEADER_BYTES + i * HASH_BYTES)
      buf.set(key_li[i], keys_offset + i * HASH_BYTES)
    }
    return buf
  },
  snapDecode = (buf) => {
    const entry_set = new BinSet(),
      key_set = new BinSet()
    if (buf === null) return [entry_set, key_set]
    try {
      const count = snapCount(buf),
        keys_offset = HEADER_BYTES + count * HASH_BYTES
      for (let i = 0; i < count; ++i) {
        const entry_pos = HEADER_BYTES + i * HASH_BYTES,
          key_pos = keys_offset + i * HASH_BYTES
        entry_set.add(buf.subarray(entry_pos, entry_pos + HASH_BYTES))
        key_set.add(buf.subarray(key_pos, key_pos + HASH_BYTES))
      }
      return [entry_set, key_set]
    } catch (error) {
      entry_set.free()
      key_set.free()
      throw error
    }
  },
  snapKeysInto = (buf, key_set) => {
    if (buf === null) throw Error('Missing snapshot')
    const count = snapCount(buf),
      keys_offset = HEADER_BYTES + count * HASH_BYTES
    for (let i = 0; i < count; ++i) {
      const pos = keys_offset + i * HASH_BYTES
      key_set.add(buf.subarray(pos, pos + HASH_BYTES))
    }
  }
