import { duration, progress } from '../npm/site/format.js'
import send from '../npm/site/send.js'
import { ROW_LIMIT } from '../npm/site/batch.js'
import { expect, test } from 'bun:test'
import { digest, memoryInventory, upload } from '../npm/s3/index.js'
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

test('prefetch overlaps upload, bounds receipts and never confirms a pending write', async () => {
  const body = [Buffer.from('content'), 'text/html'],
    assets = new Map(),
    pages = new Map([
      ['index.html', body],
      ['B.js', body],
      ['zh', body]
    ]),
    written = new Set(),
    saved = new Set(),
    first = Promise.withResolvers(),
    second = Promise.withResolvers()
  for (let i = 0; i < 3 * ROW_LIMIT; ++i) assets.set('a' + i, body)
  let queries = 0,
    active = 0,
    peak = 0,
    batches = 0
  const check = (json) => {
      const ack = JSON.parse(json)
      expect(ack.length).toBeLessThanOrEqual(2 * ROW_LIMIT + 2)
      for (const id of ack) {
        if (!written.has(id) || saved.has(id)) throw Error('invalid receipt')
        saved.add(id)
      }
    },
    q = async (sql, args) => {
      expect(++queries).toBe(1)
      try {
        if (sql.includes('dist_open'))
          return [['1', '2', '3', null, '1', false]]
        if (sql.includes('dist_stream')) {
          check(args[5])
          const rows = JSON.parse(args[3])
          if (++batches === 2) {
            second.resolve()
            await first.promise
            expect(written.size).toBe(0)
          }
          if (batches === 3)
            expect(written.size).toBeGreaterThanOrEqual(ROW_LIMIT)
          return rows.map(([key]) => [key, key, false])
        }
        expect(sql).toContain('dist_finish')
        check(args[3])
        return []
      } finally {
        --queries
      }
    },
    db = { unsafe: (sql, args) => ({ values: () => q(sql, args) }) },
    connect = async () => [
      async (key) => {
        peak = Math.max(peak, ++active)
        if (!written.size) {
          first.resolve()
          await second.promise
          await Bun.sleep(1)
        }
        written.add(key)
        --active
      }
    ]
  await send(
    db,
    'site.test',
    [assets, pages, []],
    ['assets', 'pages'],
    3,
    [],
    connect
  )
  expect(peak).toBe(3)
  expect(saved.size).toBe(assets.size + pages.size)
  expect([...written].slice(-3)).toEqual(['zh', 'index.html', 'B.js'])
})

test('a prefetch failure drains only the PUTs already in flight', async () => {
  const started = Promise.withResolvers(),
    body = [Buffer.from('a'), 'text/plain'],
    asset_map = new Map(
      Array.from({ length: ROW_LIMIT + 1 }, (_, i) => ['file-' + i, body])
    ),
    page_map = new Map([['index.html', body]]),
    write_li = [],
    query = async (sql, args) => {
      if (sql.includes('dist_open')) return [['1', '2', '3', null, '1', false]]
      if (!sql.includes('dist_stream')) throw Error('unexpected query')
      if (JSON.parse(args[3]).length === 1) {
        await started.promise
        throw Error('prefetch failed')
      }
      const row_li = JSON.parse(args[3])
      return row_li.map(([key]) => [key, key, false])
    },
    db = { unsafe: (sql, args) => ({ values: () => query(sql, args) }) },
    connect = async () => [
      async (key) => {
        started.resolve()
        await Bun.sleep(10)
        write_li.push(key)
      }
    ]
  await expect(
    send(
      db,
      'site.test',
      [asset_map, page_map, []],
      ['assets', 'pages'],
      1,
      [],
      connect
    )
  ).rejects.toThrow('prefetch failed')
  expect(write_li).toHaveLength(1)
})

test('a lost PUT response checks the stored version before retrying', async () => {
  const body = [Buffer.from('a'), 'text/html'],
    asset_map = new Map([['hash', body]]),
    page_map = new Map([['index.html', body]]),
    write_li = [],
    read_li = [],
    saved_li = [],
    query = async (sql, args) => {
      if (sql.includes('dist_open')) return [['1', '2', '3', null, '1', false]]
      if (sql.includes('dist_stream')) {
        saved_li.push(...JSON.parse(args[5]))
        const [[key]] = JSON.parse(args[3])
        return [[key, key, false]]
      }
      saved_li.push(...JSON.parse(args[3]))
      return []
    },
    db = { unsafe: (sql, args) => ({ values: () => query(sql, args) }) },
    connect = async () => [
      async (key) => {
        write_li.push(key)
        if (key === 'hash') throw Error('response lost')
      },
      async (key) => {
        read_li.push(key)
        return write_li.includes(key)
      }
    ]
  await send(
    db,
    'site.test',
    [asset_map, page_map, []],
    ['assets', 'pages'],
    1,
    [],
    connect
  )
  expect(write_li).toEqual(['hash', 'index.html'])
  expect(read_li).toEqual(['hash'])
  expect(saved_li).toEqual(write_li)
})

test('invalid release inputs fail before the first persistent write', async () => {
  let calls = 0
  const db = {
      unsafe() {
        ++calls
        throw Error('unexpected query')
      }
    },
    publish = (parallel, provider_li, mime = 'text/plain') =>
      send(
        db,
        'site.test',
        [
          new Map([['blob', [Buffer.from('asset'), mime]]]),
          new Map([['index.html', [Buffer.from('home'), 'text/html']]]),
          []
        ],
        ['assets', 'pages'],
        parallel,
        provider_li
      )
  await expect(publish(0, [])).rejects.toThrow('Invalid concurrency')
  await expect(publish(1, [99])).rejects.toThrow('Unknown CDN')
  await expect(publish(1, [], 'x'.repeat(256 * 1024))).rejects.toThrow(
    'Oversized manifest entry'
  )
  expect(calls).toBe(0)
})

test('live pagination preserves bigint cursors and bounds removal-only batches', async () => {
  const bytes = Buffer.from('same'),
    mime = 'text/plain',
    data = [bytes, mime],
    hash = Buffer.from(digest(mime, bytes), 'base64'),
    root = '9007199254740993',
    calls = [],
    db = {
      unsafe: (sql, args) => ({
        values: () => {
          calls.push(sql)
          if (sql.includes('dist_open'))
            return [['5', '2', '3', '4', '1', false, Buffer.alloc(8192)]]
          if (sql.includes('dist_stream')) {
            const [, , asset, json, removed] = args
            expect(asset).toBe(true)
            expect(json).toBe('[]')
            const ids = JSON.parse(removed)
            expect(ids.length).toBeLessThanOrEqual(ROW_LIMIT)
            retired.push(...ids)
            return []
          }
          if (sql.includes('dist_finish')) return []
          const [, cursor, limit] = args
          if (cursor === '0') {
            const rows = Array.from({ length: limit - 1 }, (_, i) => [
              String(i + 1),
              true,
              'old' + i,
              hash
            ])
            rows.push([root, true, 'keep', hash])
            return rows
          }
          expect(cursor).toBe(root)
          return [['9007199254740994', false, 'index.html', hash]]
        }
      })
    },
    retired = [],
    result = await send(
      db,
      'page.test',
      [new Map([['keep', data]]), new Map([['index.html', data]]), []],
      ['cdn', 'pages'],
      1,
      [],
      () => {
        throw Error('unexpected upload')
      }
    )
  expect(result).toBe(32767)
  expect(new Set(retired).size).toBe(result)
  expect(calls.length).toBe(4 + Math.ceil(result / ROW_LIMIT))
})

test.each([false, true])(
  'failed PUT stops prefetch (connection lost: %s)',
  async (lost) => {
    const writing = Promise.withResolvers(),
      prefetched = Promise.withResolvers(),
      body = [Buffer.from('data'), 'text/plain'],
      asset_map = new Map(
        Array.from({ length: 3 * ROW_LIMIT }, (_, i) => ['file-' + i, body])
      )
    let staged = 0
    const query = async (sql, args) => {
        if (sql.includes('dist_open'))
          return [['1', '2', '3', null, '1', false]]
        if (!sql.includes('dist_stream')) return []
        if (++staged === 1)
          return JSON.parse(args[3]).map(([key]) => [key, key, false])
        prefetched.resolve()
        await writing.promise
        await Bun.sleep(0)
        if (lost)
          throw Object.assign(Error('closed'), {
            code: 'ERR_POSTGRES_CONNECTION_CLOSED'
          })
        return []
      },
      db = { unsafe: (sql, args) => ({ values: () => query(sql, args) }) },
      connect = async () => [
        async () => {
          await prefetched.promise
          writing.resolve()
          throw Object.assign(Error('denied'), { code: 'AccessDenied' })
        }
      ]
    await expect(
      send(
        db,
        'site.test',
        [asset_map, new Map([['index.html', body]]), []],
        ['assets', 'pages'],
        1,
        [],
        connect
      )
    ).rejects.toThrow('AccessDenied')
    expect(staged).toBe(2)
  }
)
