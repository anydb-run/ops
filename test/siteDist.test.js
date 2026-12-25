import { expect, test } from 'bun:test'
import { duration, progress } from '../npm/site/format.js'
import signed from '../npm/site/page.js'
import {
  entryHash,
  keyHash,
  snapDecode,
  snapEncode,
  snapKeysInto
} from '../npm/site/snap.js'
import { BinSet } from '@3-/binset'
import { memoryInventory, upload } from '../npm/s3/index.js'
import report from '../npm/site/report.js'

test('report only successful uploads, count UTF-8 bytes and retry once', async () => {
  const lines = [],
    log = (line) => lines.push(line),
    [uploaded, finish] = report('site.test', 'cdn.test', log),
    assets = new Map([['hash', [Buffer.alloc(1_250_000), 'image/png']]]),
    pages = new Map([
      ['zh', ['中文', 'text/html']],
      ['old', ['unchanged', 'text/plain']]
    ])
  let attempts = 0
  await upload(
    async () => {},
    assets,
    memoryInventory(assets),
    1,
    uploaded.bind(null, true)
  )
  await upload(
    async () => {
      if (!attempts++) throw Error('retry')
    },
    pages,
    memoryInventory(pages).filter(([key]) => key === 'zh'),
    1,
    uploaded.bind(null, false)
  )
  expect(attempts).toBe(2)
  finish(3)
  expect(lines).toHaveLength(3)
  expect(lines[0]).toContain('cdn.test/hash  1.25 MB')
  expect(lines[1]).toContain('site.test/zh  6 B')
  expect(lines[2]).toContain('发布完成 · 上传 2 个文件，共 1.25 MB')
})

test('failed and cancelled writes do not report success', async () => {
  const files = new Map(['a', 'b'].map((key) => [key, [key, 'text/plain']])),
    put = async (key) => {
      if (key === 'a') throw Error('retry')
      throw Object.assign(Error('denied'), { code: 'AccessDenied' })
    },
    keys = []
  await expect(
    upload(put, files, memoryInventory(files), 2, (key) => keys.push(key))
  ).rejects.toThrow('AccessDenied')
  expect(keys).toEqual([])
})

test('distinguish unchanged releases, pending refreshes and manifest-only updates', () => {
  for (const [changes, status] of [
    [0, '内容未变'],
    [null, '内容未变，缓存刷新待完成'],
    [1, '发布完成']
  ]) {
    const lines = [],
      [, finish] = report('site.test', 'cdn.test', (line) => lines.push(line))
    finish(changes)
    expect(lines[0]).toContain(status + ' · 上传 0 个文件，共 0.00 MB')
  }
})

test('format elapsed time and estimate overall sync from processed objects', () => {
  expect(duration(239.8)).toBe('239 ms')
  expect(duration(999.99)).toBe('999 ms')
  expect(duration(1000)).toBe('1.0 s')
  expect(duration(1560)).toBe('1.6 s')
  expect(progress(0, 10, null, 90)).toContain('ETA —')
  expect(progress(4, 10, 3000, 90)).toContain('40%  4/10  ETA 3.0 s')
  const lines = [],
    [uploaded] = report('site.test', 'cdn.test', (line) => lines.push(line))
  uploaded(true, 'hash', 2620, 234.5)
  expect(lines).toEqual(['已上传 cdn.test/hash  2.62 KB  234 ms'])
})

test('manifest order matches PostgreSQL C collation for Unicode paths', () => {
  const keys = ['𠮷', '中', 'a', '\uE010', '🚀', 'ō'],
    rows = memoryInventory(new Map(keys.map((k) => [k, [k, 'text/plain']])))
  expect(rows.map(([key]) => key)).toEqual(
    keys.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
  )
})

test('binary snapshot round-trips entries and keys into BinSet and rejects truncation', () => {
  const e1 = entryHash('assets', 'a', 'd1'),
    e2 = entryHash('pages', 'index.html', 'd2'),
    k1 = keyHash('assets', 'a'),
    k2 = keyHash('pages', 'index.html'),
    buf = snapEncode([e1, e2], [k1, k2])
  expect(buf.byteLength).toBe(4 + 2 * 64)
  const [entry_set, key_set] = snapDecode(buf),
    merged = new BinSet()
  try {
    expect(entry_set.size).toBe(2)
    expect(entry_set.has(e1)).toBe(true)
    expect(entry_set.has(e2)).toBe(true)
    expect(entry_set.has(entryHash('assets', 'a', 'other'))).toBe(false)
    expect(key_set.has(k1)).toBe(true)
    expect(key_set.has(k2)).toBe(true)
    snapKeysInto(buf, merged)
    expect(merged.has(k1)).toBe(true)
    expect(merged.has(e1)).toBe(false)
  } finally {
    entry_set.free()
    key_set.free()
    merged.free()
  }
  expect(() => snapDecode(buf.subarray(0, 10))).toThrow('Invalid snapshot')
  expect(() => snapDecode(Buffer.alloc(2))).toThrow('Invalid snapshot')
})

test('signed PUT disables caching for bootstrap and snapshot keys and GET returns null on 404', async () => {
  const control_map = new Map(),
    store = new Map(),
    server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const key = decodeURIComponent(new URL(req.url).pathname.slice(1))
        if (req.method === 'PUT') {
          control_map.set(key, req.headers.get('cache-control'))
          store.set(key, new Uint8Array(await req.arrayBuffer()))
          return new Response(null)
        }
        if (!store.has(key)) return new Response(null, { status: 404 })
        return new Response(store.get(key))
      }
    }),
    [put, get] = signed(server.url.origin, 'us-east-1', ['local', 'test'])
  try {
    expect(await get('.dist/missing')).toBeNull()
    await put('B.js', Buffer.from('start()'), 'text/javascript', 'hash')
    await put(
      '.dist/site.test',
      Buffer.from([1, 2, 3]),
      'application/octet-stream'
    )
    await put('other.js', Buffer.from('other()'), 'text/javascript', 'hash')
    expect(control_map.get('B.js')).toBe('no-store')
    expect(control_map.get('.dist/site.test')).toBe('no-store')
    expect(control_map.get('other.js')).toBeNull()
    expect(Buffer.from(await get('.dist/site.test'))).toEqual(
      Buffer.from([1, 2, 3])
    )
  } finally {
    server.stop(true)
  }
})
