import purge from '../soft/purge/run.js'
import { snapshot, submitted } from '../soft/purge/queue.js'
import { batches, manifest } from '../npm/site/batch.js'
import { expect, test, afterAll, beforeAll } from 'bun:test'
import { PGlite } from '@electric-sql/pglite'
import { memoryInventory } from '../npm/s3/index.js'
import { createHash } from 'node:crypto'
import send, { releaseHash } from '../npm/site/send.js'
import { provider } from 'lib/cdn/purge.js'
import { EDGE_CF_SAAS, EDGE_ESA, EDGE_ONE } from 'conf/site/_.js'

const db = new PGlite(),
  q = async (text, args = []) =>
    (await db.query(text, args, { rowMode: 'array' })).rows,
  hex = (value) => createHash('sha3-256').update(value).digest('hex'),
  wire = (value) => createHash('sha3-256').update(value).digest('base64'),
  begin = (host, hash) =>
    q(
      "select draft,live,assets,pages from dist_open($1,$2,'assets',$1,'B.js')",
      [host, hex(hash)]
    ),
  stage = (r, b, asset, rows) =>
    q("select * from dist_stream($1,$2,$3,$4,'[]','[]',1)", [
      r,
      b,
      asset,
      JSON.stringify(rows.map(([key, hash, mime]) => [key, wire(hash), mime]))
    ]),
  save = (r, rows) =>
    q('select dist_uploaded($1,$2,1)', [
      r,
      JSON.stringify(rows.map((x) => x[1]))
    ]),
  commit = (r, n, size = n) =>
    q("select dist_finish($1,$2,$3,'[]','[]',repeat('x',8192)::bytea,'[]',1)", [
      r,
      n,
      size
    ])
beforeAll(async () => {
  const sql = await Bun.file('npm/site/pg.sql').text()
  await db.exec(sql)
  await db.exec(sql)
}, 20000)
afterAll(() => db.close())

test('bulk upload, delta publish, shared object and retirement', async () => {
  const [[r, , a, b]] = await begin('one', 'first'),
    assets = Array.from({ length: 1024 }, (_, i) => [
      'key' + i,
      'd' + i,
      'application/json'
    ]),
    first = await stage(r, a, true, assets),
    page = await stage(r, b, false, [['index.html', 'v1', 'text/html']])
  expect(first.length).toBe(1024)
  await save(r, first)
  await expect(commit(r, 1025)).rejects.toThrow()
  await save(r, page)
  await commit(r, 1025)
  expect(await begin('one', 'first')).toEqual([])
  const [[other]] = await begin('two', 'shared')
  expect(await stage(other, a, true, [assets[0]])).toEqual([])
  await commit(other, 1)
  const [[change]] = await begin('one', 'second')
  await expect(
    stage(change, a, true, [['key0', 'bad', 'text/html']])
  ).rejects.toThrow()
  const next = await stage(change, b, false, [
    ['index.html', 'v2', 'text/html']
  ])
  await save(change, next)
  const retired = first.filter(([key]) => key === 'key0' || key === 'key1')
  await q("select * from dist_stream($1,$2,true,'[]',$3,'[]',1)", [
    change,
    a,
    JSON.stringify(retired.map(([, id]) => id))
  ])
  await commit(change, 3, 1023)
  expect(
    await q(
      "select key,unused_since_ts is not null from object where key in ('key0','key1') order by key"
    )
  ).toEqual([
    ['key0', false],
    ['key1', true]
  ])
  expect(await q('select count(*)::int from release_file')).toEqual([[1024]])
}, 20000)

test('provider imports and endpoint scope', async () => {
  expect(releaseHash(['a', 'b'], 'x')).not.toBe(releaseHash(['a', 'c'], 'x'))
  for (const k of [EDGE_ONE, EDGE_CF_SAAS, EDGE_ESA])
    expect(typeof (await provider(k)).purge).toBe('function')
})

test('a memory release is independent of map order and includes response MIME', () => {
  const html = [Buffer.from('body'), 'text/html; charset=utf-8'],
    pages = new Map([
      ['index.html', html],
      ['zh', html],
      ['zh/doc', html]
    ]),
    assets = new Map([['hash', [Buffer.from('js'), 'text/javascript']]]),
    result = manifest([assets, pages])
  expect(manifest([assets, new Map([...pages].reverse())])).toEqual(result)
  pages.set('zh', [html[0], 'text/plain'])
  expect(manifest([assets, pages])[2]).not.toBe(result[2])
  pages.delete('index.html')
  expect(() => manifest([assets, pages])).toThrow('Incomplete')
})

test('sparse changes only read touched digest ranges and preserve the live count', async () => {
  const host = 'sparse.test',
    file = (s) => [Buffer.from(s), 'text/plain'],
    assets = new Map([['shared', file('shared')]]),
    pages = new Map(
      Array.from({ length: 700 }, (_, i) => ['p' + i, file('p' + i)])
    ),
    reads = [],
    writes = [],
    adapter = {
      unsafe: (sql, args) => ({
        values: async () => {
          const rows = await q(sql, args)
          if (sql.includes('f.object_id::text')) reads.push(rows.length)
          return rows
        }
      })
    },
    publish = (endpoints = ['sparse-assets', host]) =>
      send(adapter, host, [assets, pages, []], endpoints, 4, [], async () => [
        async (key) => writes.push(key)
      ])
  pages.set('index.html', file('home'))
  await publish()
  writes.length = 0
  pages.set('p0', file('updated'))
  pages.delete('p1')
  pages.set('new', file('new'))
  expect(await publish()).toBe(3)
  expect(reads).toHaveLength(1)
  expect(reads[0]).toBeGreaterThanOrEqual(2)
  expect(reads[0]).toBeLessThan(60)
  expect(writes.sort()).toEqual(['new', 'p0'])
  await expect(publish(['another', host])).rejects.toThrow('changing buckets')
  expect(await publish()).toBe(0)
  expect(
    await q(
      `select r.file_count,octet_length(r.parts),count(*)::int from release r
      join site s on s.id=r.site_id join release_file f on f.release_id=r.id
      where s.host=$1 and r.active group by 1,2`,
      [host]
    )
  ).toEqual([[702, 8192, 702]])
})

test('streaming batches cap rows and UTF-8 bytes and never split a tuple', () => {
  const body = [Buffer.from('ok'), 'text/plain'],
    [entries] = manifest([
      new Map(
        Array.from({ length: 1500 }, (_, i) => ['中'.repeat(100) + i, body])
      ),
      new Map([['index.html', body]])
    ]),
    chunks = [...batches(entries, [])]
  expect(chunks.length).toBeGreaterThan(2)
  expect(chunks.flatMap(([rows]) => rows)).toHaveLength(1500)
  for (const [rows, json] of chunks) {
    expect(Buffer.byteLength(json)).toBeLessThanOrEqual(256 * 1024)
    expect(rows.length).toBeLessThanOrEqual(1024)
    expect(JSON.parse(json)).toEqual(rows)
  }
})

test('a bootstrap batch can be replayed from the same manifest', () => {
  const body = [Buffer.from('page'), 'text/html'],
    page_map = new Map(Array.from({ length: 1030 }, (_, i) => ['0-' + i, body]))
  page_map.set('B.js', [Buffer.from('start()'), 'text/javascript'])
  page_map.set('index.html', body)
  const [, delta] = manifest([new Map([['asset', body]]), page_map]),
    replay = () => [...batches(delta, [], 'B.js')],
    initial = replay(),
    key_li = initial.flatMap(([row_li]) => row_li.map(([key]) => key))
  expect(key_li[0]).toBe('B.js')
  expect(key_li).toHaveLength(page_map.size)
  expect(new Set(key_li)).toEqual(new Set(page_map.keys()))
  expect(replay()).toEqual(initial)
})

test('streaming release sends only the delta, resumes, queues only mutable URLs and drains bounded pages', async () => {
  const calls = [],
    writes = [],
    adapter = {
      unsafe: (sql, args) => ({
        values: () => {
          calls.push(sql)
          return q(sql, args)
        }
      })
    },
    host = 'memory.test',
    endpoints = ['memory-assets', 'memory-pages'],
    html = (s) => [Buffer.from(s), 'text/html; charset=utf-8'],
    assets = new Map(
      Array.from({ length: 1100 }, (_, i) => ['hash' + i, html('a' + i)])
    ),
    pages = new Map([
      ['index.html', html('1')],
      ['zh', html('2')],
      ['zh/页面', html('3')]
    ]),
    client = async () => [async (key) => writes.push(key)],
    run = () =>
      send(adapter, host, [assets, pages, []], endpoints, 4, [EDGE_ONE], client)
  expect(await run()).toBe(1103)
  expect(writes.at(-1)).toBe('index.html')
  calls.length = 0
  expect(await run()).toBe(0)
  expect(calls).toHaveLength(1)
  calls.length = 0
  writes.length = 0
  expect(await q('select count(*)::int from purge_task')).toEqual([[0]])
  pages.set('index.html', html('home'))
  pages.set('zh/页面', html('new'))
  pages.delete('zh')
  expect(await run()).toBe(3)
  expect(calls).toHaveLength(4)
  expect(writes).toEqual(['zh/页面', 'index.html'])
  expect(await run()).toBeNull()
  const sent = [],
    edges = new Map([
      [
        EDGE_ONE,
        [
          async () => ['104.21.32.1'],
          [
            100,
            async (urls) =>
              sent.push(...urls.map((url) => new URL(url).pathname)),
            () => false
          ]
        ]
      ]
    ])
  const processBatch = () =>
    purge(
      adapter,
      host,
      new URL('https://example.test/bucket'),
      edges,
      async () => 0
    )
  await processBatch()
  expect(await q('select distinct stage from purge_task')).toEqual([[2]])
  await q('update purge_task set next_ts=0')
  await processBatch()
  expect(sent.sort()).toEqual(
    ['/', '/index.html', '/zh/' + encodeURIComponent('页面')].sort()
  )
  expect(await q('select count(*)::int from purge_task')).toEqual([[0]])
  assets.clear()
  assets.set('new', html('again'))
  expect(await run()).toBe(1101)
  expect(
    await q(
      "select count(*)::int from release_file f join release r on r.id=f.release_id join site s on s.id=r.site_id where s.host='memory.test'"
    )
  ).toEqual([[3]])
}, 30000)

test('new names bypass purge even when the release replaces an existing object', async () => {
  const host = 'new-path.test',
    adapter = { unsafe: (sql, args) => ({ values: () => q(sql, args) }) },
    html = [Buffer.from('body'), 'text/html'],
    pages = new Map([
      ['index.html', html],
      ['help', html]
    ]),
    assets = new Map([['hash', [Buffer.from('a'), 'text/plain']]]),
    run = () =>
      send(
        adapter,
        host,
        [assets, pages, []],
        ['a-test', 'p-test'],
        4,
        [EDGE_CF_SAAS, EDGE_ESA, EDGE_ONE],
        async () => [async () => {}]
      ),
    pending = () =>
      q(
        'select path from purge_task t join site s on s.id=t.site_id where s.host=$1',
        [host]
      )
  await run()
  expect(await pending()).toEqual([])
  pages.set('new', html)
  await run()
  expect(await pending()).toEqual([])
  pages.set('newer', html)
  pages.set('help', [html[0], 'text/plain'])
  await run()
  expect(await pending()).toEqual([['/help']])
}, 30000)

test('retry skips acknowledged uploads and reactivates a shared object without writing it again', async () => {
  const host = 'retry.test',
    written = [],
    adapter = { unsafe: (sql, args) => ({ values: () => q(sql, args) }) },
    entry = [Buffer.from('bytes'), 'text/html'],
    bg = new Map([['shared', entry]]),
    pages = new Map([['index.html', entry]]),
    run = (name) =>
      send(
        adapter,
        name,
        [bg, pages, []],
        ['shared-assets', name],
        1,
        [EDGE_ONE],
        async () => [
          async (key) => {
            if (key === 'index.html' && written.length === 1) {
              written.push('interrupted')
              throw Object.assign(Error('test'), { code: 'AccessDenied' })
            }
            written.push(key)
          },
          async () => false
        ]
      )
  await expect(run(host)).rejects.toThrow('AccessDenied')
  expect(await run(host)).toBe(2)
  expect(written).toEqual(['shared', 'interrupted', 'index.html'])
  bg.clear()
  bg.set('replacement', entry)
  await run(host)
  const unused = () =>
    q(`select unused_since_ts is null from object o join bucket b on b.id=o.bucket_id
       where b.endpoint='shared-assets' and o.key='shared'`)
  expect(await unused()).toEqual([[false]])
  bg.clear()
  bg.set('shared', entry)
  await run('other.test')
  expect(await unused()).toEqual([[true]])
  expect(written.filter((k) => k === 'shared')).toHaveLength(1)
})

const queue = async (host, count = 1) => {
  const [[r, , , b]] = await begin(host, 'initial'),
    rows = Array.from({ length: count }, (_, i) => [
      'p' + i,
      'digest',
      'text/html'
    ])
  await save(r, await stage(r, b, false, rows))
  await commit(r, count)
  const publish = async (hash) => {
    const [[next]] = await begin(host, hash)
    await save(
      next,
      await stage(
        next,
        b,
        false,
        rows.map(([key]) => [key, hash, 'text/html'])
      )
    )
    await q(
      "select dist_finish($1,$2,$2,'[]',$3,repeat('x',8192)::bytea,'[]',1)",
      [next, count, JSON.stringify([EDGE_ONE, EDGE_CF_SAAS])]
    )
  }
  await publish('second')
  return [
    (acks = [], limit = 256) =>
      q('select * from purge_step($1,$2,$3)', [
        host,
        JSON.stringify(acks),
        limit
      ]),
    () =>
      q(
        'update purge_task set next_ts=0 where site_id=(select id from site where host=$1)',
        [host]
      ),
    publish
  ]
}

test('bounded origin and CDN checks, independent URL progress and submission retries', async () => {
  const host = 'cascade.test',
    [step, due] = await queue(host, 135),
    origin = new URL('https://example.test/bucket'),
    events = [],
    adapter = { unsafe: (sql, args) => ({ values: () => q(sql, args) }) }
  let fail = true,
    stale = true
  const edges = new Map(
    [EDGE_CF_SAAS, EDGE_ONE].map((kind) => [
      kind,
      [
        async () => [kind === EDGE_ONE ? '111.4.225.64' : '104.21.32.1'],
        [
          kind === EDGE_ONE ? 100 : 30,
          async (urls) => {
            expect(urls.length).toBeLessThanOrEqual(
              kind === EDGE_ONE ? 100 : 30
            )
            events.push([kind, urls.length])
            if (fail && events.length === 2) {
              fail = false
              throw Error('interrupted')
            }
          },
          () => false
        ]
      ]
    ])
  )
  const checks = async (name, ip, path) =>
      ip === '104.21.32.1' && path === '/p0' && stale ? 1 : 0,
    run = () => purge(adapter, host, origin, edges, checks)
  expect(await run()).toEqual([195, 30])
  expect(
    await q(
      'select t.stage,t.attempt,t.err,count(*)::int from purge_task t join site s on s.id=t.site_id where s.host=$1 group by 1,2,3 order by 1,2',
      [host]
    )
  ).toEqual([
    [1, 0, 0, 75],
    [1, 1, 4, 30],
    [2, 0, 0, 30]
  ])
  expect(events).toEqual([
    [EDGE_CF_SAAS, 30],
    [EDGE_CF_SAAS, 30]
  ])
  await due()
  await run()
  await due()
  await run()
  expect(
    events.filter(([k]) => k === EDGE_ONE).reduce((a, [, n]) => a + n, 0)
  ).toBe(134)
  stale = false
  await due()
  await run()
  await due()
  await run()
  expect(
    events.filter(([k]) => k === EDGE_ONE).reduce((a, [, n]) => a + n, 0)
  ).toBe(135)
  expect(await step()).toEqual([])
  expect(
    await q(
      'select count(*)::int from purge_task t join site s on s.id=t.site_id where s.host=$1',
      [host]
    )
  ).toEqual([[0]])
}, 30000)

test('zone receipts persist only eligible submissions from the original snapshot', async () => {
  const host = 'zone.test',
    [step, , publish] = await queue(host, 4),
    adapter = { unsafe: (sql, args) => ({ values: () => q(sql, args) }) },
    origin = await step(),
    [[leased]] = await step(
      origin.map(([id, token]) => [id, token, 0]),
      1
    ),
    [ids, ready_li] = await snapshot(adapter, [host], EDGE_CF_SAAS)
  expect(ids.size).toBe(4)
  expect(ready_li).toHaveLength(3)
  await submitted(adapter, EDGE_ONE, ids, ready_li)
  expect(ids.size).toBe(4)
  await submitted(adapter, EDGE_CF_SAAS, ids, ready_li)
  expect([...ids]).toEqual([leased])
  expect(await step()).toEqual([])
  await publish('replace')
  const fresh = await step()
  await step(
    fresh.map(([id, token]) => [id, token, 0]),
    0
  )
  await submitted(adapter, EDGE_CF_SAAS, ids, ready_li)
  expect((await step()).map(([, , stage]) => stage)).toEqual([1, 1, 1, 1])
})

test('purge leases reject duplicate, expired and superseded receipts', async () => {
  const host = 'lease.test',
    [step, due, publish] = await queue(host, 260)
  await expect(step([], 257)).rejects.toThrow()
  const page = await step(),
    other = await step()
  expect(page.length).toBe(256)
  expect(other.length).toBe(4)
  expect(await step()).toEqual([])
  const [id, token] = page[0]
  await expect(
    step([
      [id, token, 0],
      [id, token, 0]
    ])
  ).rejects.toThrow()
  for (const invalid of [
    [id, token],
    [id, token, null],
    [id, token, 7],
    [id, null, 0],
    [null, token, 0]
  ])
    await expect(step([invalid])).rejects.toThrow('Invalid purge receipt')
  await q('update purge_task set next_ts=0 where id=$1', [id])
  const [[, newToken, stage]] = await step([[id, token, 0]])
  expect(stage).toBe(0)
  expect(newToken).not.toBe(token)
  await publish('third')
  await due()
  const changed = await step([[id, newToken, 0]])
  expect(
    changed.every(
      ([task, , phase, , , digest]) =>
        task !== id && phase === 0 && digest === wire('third')
    )
  ).toBe(true)
  expect(changed).toHaveLength(256)
}, 30000)

test('purge retries double, stop after 16 retries and reset only for new content', async () => {
  const host = 'backoff.test',
    [step, due, publish] = await queue(host),
    state = () =>
      q(
        `select stage,attempt,err,ticket=0,next_ts-floor(extract(epoch from clock_timestamp()))::bigint
         from purge_task where site_id=(select id from site where host=$1)`,
        [host]
      ),
    ack = ([id, ticket], code) => step([[id, ticket, code]], 0),
    take = async () => {
      await due()
      const [row] = await step()
      return row
    }
  let row = await take()
  for (let i = 0; i <= 16; ++i) {
    await ack(row, 2)
    const [[stage, attempt, err, free, seconds]] = await state()
    expect([stage, attempt, err, free]).toEqual([0, i + 1, 2, true])
    expect(await step()).toEqual([])
    if (i === 16) {
      expect(seconds).toBeNull()
      break
    }
    expect(seconds).toBeWithin(5 * 2 ** i - 1, 5 * 2 ** i + 1)
    await ack([row[0], '0'], 0)
    row = await take()
  }
  expect(
    await q('select * from purge_plan($1)', [JSON.stringify([host])])
  ).toEqual([])
  await ack(row, 0)
  expect(await state()).toEqual([[0, 17, 2, true, null]])
  await publish('third')
  const [fresh] = await step()
  expect(fresh[0]).not.toBe(row[0])
  expect((await state())[0].slice(0, 3)).toEqual([0, 0, 0])
})

test('resubmission and deferral keep failures until the provider verifies', async () => {
  const host = 'resubmit.test',
    [step, due] = await queue(host),
    advance = async (phase, code) => {
      await due()
      const [[id, ticket, stage]] = await step()
      expect(stage).toBe(phase)
      await step([[id, ticket, code]], 0)
    },
    state = () =>
      q(
        `select stage,attempt,err,providers[1] from purge_task
         where site_id=(select id from site where host=$1)`,
        [host]
      )
  await advance(0, 0)
  await advance(1, 0)
  for (let i = 0; i < 4; ++i) await advance(2, 1)
  await advance(1, 6)
  expect(await state()).toEqual([[1, 4, 1, EDGE_CF_SAAS]])
  await advance(1, 0)
  expect(await state()).toEqual([[2, 4, 1, EDGE_CF_SAAS]])
  await advance(2, 0)
  expect(await state()).toEqual([[1, 0, 0, EDGE_ONE]])
  await advance(1, 0)
  for (let i = 1; i <= 17; ++i) {
    await advance(2, 1)
    if (i >= 4 && i < 17) await advance(1, 0)
  }
  expect(await state()).toEqual([[2, 17, 1, EDGE_ONE]])
  expect(await step()).toEqual([])
})

test('release wakes once and each CDN waits only for its own language destinations', async () => {
  const host = 'redirect.test',
    adapter = { unsafe: (sql, args) => ({ values: () => q(sql, args) }) },
    html = (s) => [Buffer.from(s), 'text/html'],
    assets = new Map([['hash', html('static')]]),
    pages = new Map([
      ['index.html', html('old')],
      ['zh', html('old')],
      ['unrelated', html('old')]
    ]),
    lang_li = ['zh'],
    publish = () =>
      send(
        adapter,
        host,
        [assets, pages, lang_li],
        ['a-lang', 'p-lang'],
        4,
        [EDGE_ONE, EDGE_CF_SAAS],
        async () => [async () => {}]
      ),
    step = (rows = []) =>
      q('select * from purge_step($1,$2,96,true)', [
        host,
        JSON.stringify(rows.map(([id, token]) => [id, token, 0]))
      ]),
    due = () =>
      q(
        'update purge_task set next_ts=0 where site_id=(select id from site where host=$1)',
        [host]
      ),
    urls = (rows) => rows.map((r) => r[4]).sort(),
    notices = [],
    unlisten = await db.listen('s3dist_purge', (p) => notices.push(p))
  try {
    await publish()
    expect(notices).toHaveLength(0)
    lang_li.push('en')
    pages.set('index.html', html('new'))
    for (const key of ['zh', 'en', 'unrelated']) pages.set(key, html('new'))
    await publish()
    await publish()
    expect(notices).toHaveLength(1)
    const origin = await step()
    expect(urls(origin)).toEqual(['/', '/en', '/index.html', '/zh'])
    const scope = (kind) => snapshot(adapter, [host], kind),
      cf = await step(origin)
    expect(urls(cf)).toEqual(['/en', '/zh'])
    // A zone purge cannot cover a pending origin, blocked root or downstream CDN.
    expect((await scope(EDGE_CF_SAAS))[0]).toEqual(
      new Set(cf.map(([id]) => id))
    )
    expect((await scope(EDGE_ONE))[0].size).toBe(0)
    expect(await step(cf)).toEqual([])
    const schedule = () =>
      q('select priority,wait_ms from purge_plan($1)', [JSON.stringify([host])])
    const [[priority, ms], [normal, now]] = await schedule()
    expect(priority).toBe(true)
    expect(ms).toBeGreaterThan(0)
    expect([normal, now]).toEqual([false, 0])
    await due()
    const seen = await step()
    const next = await step(seen)
    expect(urls(next.filter((r) => r[3] === EDGE_CF_SAAS))).toEqual([
      '/',
      '/index.html'
    ])
    expect(urls(next.filter((r) => r[3] === EDGE_ONE))).toEqual(['/en', '/zh'])
    expect(await step(next)).toEqual([])
    await due()
    const eo = await step()
    const root = await step(eo.filter((r) => r[3] === EDGE_CF_SAAS))
    expect(root).toEqual([])
    expect(urls(await step(eo.filter((r) => r[3] === EDGE_ONE)))).toEqual([
      '/',
      '/index.html'
    ])
  } finally {
    await unlisten()
  }
}, 30000)

test('reject an oversized language list before opening a persistent draft', async () => {
  const host = 'oversized.test',
    page_map = new Map(),
    lang_li = Array.from({ length: 513 }, (_, i) => 'lang-' + i),
    asset_map = new Map([['hash', [Buffer.from('data'), 'text/plain']]]),
    db_call_li = [],
    adapter = {
      unsafe(text) {
        db_call_li.push(text)
        throw Error('draft opened')
      }
    }
  page_map.set('index.html', [Buffer.from('home'), 'text/html'])
  await expect(
    send(
      adapter,
      host,
      [asset_map, page_map, lang_li],
      ['assets', 'pages'],
      4,
      [EDGE_CF_SAAS]
    )
  ).rejects.toThrow('Too many language destinations')
  expect(db_call_li).toEqual([])
})

test('a returning page invalidates the retired URL while a new path skips purge', async () => {
  const host = 'restore.test',
    html = (value) => [Buffer.from(value), 'text/html'],
    page_map = new Map([
      ['index.html', html('home')],
      ['docs', html('v1')]
    ]),
    asset_map = new Map([['hash', html('static')]]),
    adapter = { unsafe: (sql, args) => ({ values: () => q(sql, args) }) },
    publish = () =>
      send(
        adapter,
        host,
        [asset_map, page_map, []],
        ['restore-asset', 'restore-pages'],
        4,
        [EDGE_CF_SAAS],
        async () => [async () => {}]
      )
  await publish()
  page_map.delete('docs')
  await publish()
  page_map.set('docs', html('v2'))
  page_map.set('brand-new', html('new'))
  await publish()
  expect(
    await q(
      'select t.path, o.unused_since_ts is null, t.digest=o.digest from purge_task t join site s on t.site_id=s.id join object o on t.object_id=o.id where s.host=$1',
      [host]
    )
  ).toEqual([['/docs', true, true]])
  const notice_li = [],
    unlisten = await db.listen('s3dist_purge', (value) => notice_li.push(value))
  try {
    page_map.delete('docs')
    await publish()
    expect(notice_li).toHaveLength(1)
    await publish()
    expect(notice_li).toHaveLength(1)
    page_map.set('docs', html('v2'))
    await publish()
    expect(notice_li).toHaveLength(2)
    expect(
      await q(
        'select t.path from purge_task t join site s on s.id=t.site_id where s.host=$1',
        [host]
      )
    ).toEqual([['/docs']])
  } finally {
    await unlisten()
  }
})

test('the release digest covers ordered rows once across batch boundaries', () => {
  const file = [Buffer.from('data'), 'text/plain'],
    assets = new Map(
      Array.from({ length: 2600 }, (_, i) => ['图标-' + i, file])
    ),
    pages = new Map([['index.html', file]]),
    [asset_li, , hash] = manifest([assets, pages]),
    expected = createHash('sha3-256')
      .update(JSON.stringify([memoryInventory(assets), memoryInventory(pages)]))
      .digest('hex')
  expect(asset_li.size).toBe(2600)
  expect([...batches(asset_li, [])].map(([rows]) => rows.length)).toEqual([
    1024, 1024, 552
  ])
  expect(hash).toBe(expected)
})

test('the first boot precedes HTML across batches, replacements switch last', async () => {
  const writes = [],
    adapter = { unsafe: (sql, args) => ({ values: () => q(sql, args) }) },
    row = (text) => [Buffer.from(text), 'text/javascript'],
    pages = new Map(
      Array.from({ length: 1030 }, (_, i) => ['0-' + i, row('a')])
    ),
    assets = new Map([['bundle', row('js')]]),
    run = () =>
      send(
        adapter,
        'boot.test',
        [assets, pages, []],
        ['boot-assets', 'boot-pages'],
        4,
        [],
        async () => [async (key) => writes.push(key)]
      )
  pages.set('index.html', row('home'))
  await run()
  writes.length = 0
  pages.set('B.js', row('first'))
  pages.set('0-0', row('html'))
  await run()
  expect(writes).toEqual(['B.js', '0-0'])
  writes.length = 0
  pages.set('B.js', row('second'))
  pages.set('0-0', row('html2'))
  await run()
  expect(writes).toEqual(['0-0', 'B.js'])
})

test('same path in two buckets stays independent across changes and removals', async () => {
  const host = 'bucket.test',
    adapter = { unsafe: (sql, args) => ({ values: () => q(sql, args) }) },
    value = (text) => [Buffer.from(text), 'text/plain'],
    asset_map = new Map([
      ['same', value('asset')],
      ['keep', value('stable')]
    ]),
    page_map = new Map([
      ['same', value('page')],
      ['index.html', value('home')]
    ]),
    writes = [],
    publish = (cdn) =>
      send(
        adapter,
        host,
        [asset_map, page_map, []],
        [cdn, 'main-bucket'],
        2,
        [],
        async (bucket) => [async (key) => writes.push([bucket, key])]
      )
  await publish('asset-bucket')
  writes.length = 0
  page_map.set('same', value('changed'))
  expect(await publish('asset-bucket')).toBe(1)
  expect(writes).toEqual([['main-bucket', 'same']])
  asset_map.delete('same')
  expect(await publish('asset-bucket')).toBe(1)
  expect(
    await q(
      "select b.endpoint,o.unused_since_ts is null from object o join bucket b on b.id=o.bucket_id where o.key='same' order by 1"
    )
  ).toEqual([
    ['asset-bucket', false],
    ['main-bucket', true]
  ])
  await expect(publish('other-bucket')).rejects.toThrow(
    'Migrate the active manifest'
  )
  expect(await publish('asset-bucket')).toBe(0)
})
