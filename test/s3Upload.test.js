import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  digest,
  diskInventory,
  diskUpload,
  memoryInventory,
  upload
} from '../npm/s3/index.js'

const MIME = 'text/plain',
  type = () => MIME
let root
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'dist-s3-'))
  await mkdir(join(root, 'b'))
  for (const key of ['c', 'b/file', 'a']) await writeFile(join(root, key), key)
})
afterEach(async () => rm(root, { recursive: true, force: true }))

test('inventory includes MIME and upload preserves keys, bytes and bounded concurrency', async () => {
  const rows = await diskInventory(root, type),
    stored = new Map()
  expect(rows.map(([key]) => key)).toEqual(['a', 'b/file', 'c'])
  expect(rows[0][1]).not.toBe(digest('text/html', 'a'))
  let count = 0,
    peak = 0
  await diskUpload(
    async (key, bytes, type) => {
      peak = Math.max(peak, ++count)
      await Bun.sleep(10)
      stored.set(key, [bytes.toString(), type])
      --count
    },
    root,
    rows,
    2
  )
  expect(peak).toBe(2)
  for (const [key] of rows) expect(stored.get(key)).toEqual([key, MIME])
})

test('invalid batches stop before writes and links are rejected', async () => {
  const rows = await diskInventory(root, type),
    put = () => {
      throw Error('unexpected write')
    }
  for (const invalid of ['../c', 'b//file', '/c', 'a\\b']) {
    await expect(
      diskUpload(put, root, [...rows, [invalid, '', MIME]])
    ).rejects.toThrow('Unsafe path')
  }
  await expect(diskUpload(put, root, [rows[0], rows[0]])).rejects.toThrow(
    'Duplicate key'
  )
  await expect(diskUpload(put, root, rows, 0)).rejects.toThrow(
    'Invalid concurrency'
  )
  await expect(diskInventory(root, () => MIME + '\n')).rejects.toThrow(
    'Missing MIME'
  )
  await symlink(join(root, 'c'), join(root, 'alias'))
  await expect(diskInventory(root, type)).rejects.toThrow('Unexpected file')
  await expect(
    diskUpload(put, root, [['alias', digest(MIME, 'c'), MIME]])
  ).rejects.toThrow('Unexpected link')
})

test('transient failure retries; denied writes fail once and omit provider details', async () => {
  const [row] = await diskInventory(root, type)
  let attempts = 0
  await diskUpload(
    async () => {
      if (!attempts++) throw Error('timeout')
    },
    root,
    [row]
  )
  expect(attempts).toBe(2)
  attempts = 0
  await expect(
    diskUpload(
      async () => {
        ++attempts
        throw Object.assign(Error('private provider detail'), {
          code: 'AccessDenied'
        })
      },
      root,
      [row]
    )
  ).rejects.toThrow(/^S3 write failed a AccessDenied$/)
  expect(attempts).toBe(1)
})

test('upload keeps page and nested keys in memory with explicit MIME', async () => {
  const mime = 'text/html; charset=utf-8',
    files = new Map(['zh', 'zh/doc'].map((k) => [k, [Buffer.from(k), mime]])),
    rows = memoryInventory(files),
    sent = new Map(),
    put = (key, bytes, type) => sent.set(key, [bytes, type])
  await upload(put, files, rows)
  expect(sent).toEqual(files)
})

test('disk and memory inventories use the same UTF-8 byte order', async () => {
  const file_map = new Map()
  for (const key of ['a', 'b/file', 'c', '𠮷', '\uE010']) {
    file_map.set(key, [key, MIME])
    await writeFile(join(root, key), Buffer.from(key))
  }
  expect(await diskInventory(root, type)).toEqual(memoryInventory(file_map))
})

test('cancellation interrupts backoff without starting another PUT', async () => {
  const controller = new AbortController(),
    file_map = new Map([['a', ['a', MIME]]]),
    put = () => {
      throw Error('timeout')
    },
    cancel = () => controller.abort(Error('stopped'))
  await expect(
    upload(
      put,
      file_map,
      memoryInventory(file_map),
      1,
      undefined,
      cancel,
      controller.signal
    )
  ).rejects.toThrow('stopped')
}, 250)
