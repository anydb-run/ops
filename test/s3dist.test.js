import purge from '../soft/purge/run.js'
import { snapshot, submitted } from '../soft/purge/queue.js'
import { expect, test, afterAll, beforeAll } from 'bun:test'
import { PGlite } from '@electric-sql/pglite'
import { createHash } from 'node:crypto'
import { digest } from '@webc.site/s3'
import manifest from '@webc.site/s3/manifest.js'
import send, { releaseHash } from '../npm/site/send.js'
import { provider } from 'lib/cdn/purge.js'
import { EDGE_CF_SAAS, EDGE_ESA, EDGE_ONE } from 'conf/site/_.js'

const db = new PGlite(),
  q = async (text, args = []) =>
    (await db.query(text, args, { rowMode: 'array' })).rows,
  hex = (value) => createHash('sha3-256').update(value).digest('hex'),
  wire = (value) => createHash('sha3-256').update(value).digest('base64'),
  begin = (host, hash) =>
    q('select site_id,initial,pending_paths from dist_open($1,$2)', [
      host,
      hex(hash)
    ]),
  commit = (
    s,
    hash,
    pages = [],
    removed = [],
    providers = '{}',
    entries = '[]'
  ) =>
    q(
      'select dist_done($1,$2,$3::text::jsonb,$4::text::jsonb,$5::text::smallint[],$6::text::jsonb)',
      [
        s,
        hex(hash),
        JSON.stringify(pages.map(([key, val, mime]) => [key, wire(val), mime])),
        JSON.stringify(removed),
        providers,
        entries
      ]
    ),
  memStore = () => {
    const store = new Map(),
      connect = async (bucket) => [
        async (key, bytes) => {
          store.set(bucket + '/' + key, new Uint8Array(bytes))
        },
        async (key) => store.get(bucket + '/' + key) ?? null
      ]
    return [store, connect]
  }
beforeAll(async () => {
  const sql = await Bun.file('npm/site/pg.sql').text()
  await db.exec(sql)
  await db.exec('ALTER TABLE site DROP COLUMN publishing')
  await q("insert into site(host,manifest) values($1,decode($2,'hex'))", [
    'legacy.test',
    hex('active')
  ])
  await db.exec(sql)
  await db.exec(sql)
}, 20000)
afterAll(() => db.close())

test('dist_open fast exit and dist_done purge management', async () => {
  expect(await begin('legacy.test', 'active')).toEqual([])
  const [[s, initial]] = await begin('one', 'first')
  expect(initial).toBe(true)
  await commit(s, 'first', [['index.html', 'v1', 'text/html']], [], '{2}')
  expect(await q('select count(*)::int from purge_task')).toEqual([[0]])
  expect(await begin('one', 'first')).toEqual([])
  const [[, initial2]] = await begin('one', 'second')
  expect(initial2).toBe(false)
  await commit(s, 'second', [['index.html', 'v2', 'text/html']], [], '{2}')
  expect(
    await q('select path from purge_task where site_id=$1 order by path', [s])
  ).toEqual([['/'], ['/index.html']])
  const [[nullId, , pending]] = await begin('one', 'second')
  expect(nullId).toBeNull()
  expect(pending).toBeNull()
  await commit(s, 'third', [], ['/index.html', '/'])
  expect(
    await q('select count(*)::int from purge_task where site_id=$1', [s])
  ).toEqual([[0]])
})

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
    output = [assets, pages, ['zh']],
    result = manifest(output)
  expect(manifest([assets, new Map([...pages].reverse()), ['zh']])).toEqual(
    result
  )
  expect(() => manifest([assets, pages])).toThrow('Missing language list')
  expect(() => manifest([assets, pages, ['en']])).toThrow('language entry en')
  pages.set('zh', [html[0], 'text/plain'])
  expect(manifest(output)[2]).not.toBe(result[2])
  pages.delete('index.html')
  expect(() => manifest(output)).toThrow('Incomplete')
})

test('interrupted publish does not overwrite snapshot; retries and concurrent publishes succeed', async () => {
  const host = 'nodraft.test',
    adapter = { unsafe: (sql, args) => ({ values: () => q(sql, args) }) },
    file = (s) => [Buffer.from(s), 'text/plain'],
    assets = new Map([['a1', file('v1')]]),
    pages = new Map([['index.html', file('home')]]),
    [store, baseConnect] = memStore(),
    writes = []
  let fail = true
  const connect = async (bucket) => {
      const [put, get] = await baseConnect(bucket)
      return [
        async (key, bytes, type, digest) => {
          writes.push(bucket + '/' + key)
          if (fail && key === 'index.html') {
            fail = false
            throw Object.assign(Error('interrupted'), { code: 'AccessDenied' })
          }
          await put(key, bytes, type, digest)
        },
        get
      ]
    },
    publish = (a = assets, p = pages) =>
      send(
        adapter,
        host,
        [a, p, []],
        ['nodraft-assets', 'nodraft-pages'],
        4,
        [],
        connect
      )
  await expect(publish()).rejects.toThrow('AccessDenied')
  expect(store.has('nodraft-assets/.dist/' + host)).toBe(false)
  writes.length = 0
  expect(await publish()).toBe(2)
  expect(store.has('nodraft-assets/.dist/' + host)).toBe(true)
  pages.set('index.html', file('home-v2'))
  expect(await publish()).toBe(1)
  pages.set('index.html', file('home-v3'))
  const p2 = new Map([['index.html', file('home-v4')]])
  expect(
    await Promise.all([publish(assets, pages), publish(assets, p2)])
  ).toEqual([1, 1])
})

test('rollback restores overwritten pages and a failed commit still queues refreshes on retry', async () => {
  const host = 'recover.test',
    file = (value) => [Buffer.from(value), 'text/html'],
    assets = new Map([['hash', file('static')]]),
    pages = new Map([
      ['index.html', file('old')],
      ['doc', file('old')]
    ]),
    [store, baseConnect] = memStore()
  let fail_home = false,
    fail_commit = false
  const connect = async (bucket) => {
      const [put, get] = await baseConnect(bucket)
      return [
        async (key, bytes) => {
          if (fail_home && key === 'index.html')
            throw Object.assign(Error('interrupted'), { code: 'AccessDenied' })
          await put(key, bytes)
        },
        get
      ]
    },
    adapter = {
      unsafe: (sql, args) => ({
        values: () => {
          if (fail_commit && sql.includes('dist_done')) throw Error('offline')
          return q(sql, args)
        }
      })
    },
    publish = () =>
      send(
        adapter,
        host,
        [assets, pages, []],
        ['assets', 'pages'],
        4,
        [EDGE_ONE],
        connect
      ),
    pending = () =>
      q(
        `select path,encode(digest,'base64'),t.id
          from purge_task t join site s on s.id=t.site_id where s.host=$1 order by path`,
        [host]
      )
  await publish()
  for (const key of pages.keys()) pages.set(key, file('partial'))
  fail_home = true
  await expect(publish()).rejects.toThrow('AccessDenied')
  expect(Buffer.from(store.get('pages/doc')).toString()).toBe('partial')
  fail_home = false
  for (const key of pages.keys()) pages.set(key, file('old'))
  expect(await publish()).toBe(2)
  expect(Buffer.from(store.get('pages/doc')).toString()).toBe('old')
  const [[, , home_id]] = await pending()
  pages.set('doc', file('final'))
  fail_commit = true
  await expect(publish()).rejects.toThrow('offline')
  fail_commit = false
  await publish()
  const [[, , current_id], [path, expected]] = await pending()
  expect(current_id).toBe(home_id)
  expect([path, expected]).toEqual([
    '/doc',
    digest('text/html', Buffer.from('final'))
  ])
  expect(await publish()).toBeNull()
})

test('bucket switch uploads to new bucket and updates snapshot', async () => {
  const host = 'switch.test',
    adapter = { unsafe: (sql, args) => ({ values: () => q(sql, args) }) },
    file = (s) => [Buffer.from(s), 'text/plain'],
    assets = new Map([['shared', file('shared')]]),
    pages = new Map([['index.html', file('home')]]),
    [store, connect] = memStore(),
    publish = (cdn) =>
      send(
        adapter,
        host,
        [assets, pages, []],
        [cdn, 'switch-pages'],
        2,
        [],
        connect
      )
  await publish('switch-old')
  expect(store.has('switch-old/.dist/' + host)).toBe(true)
  expect(await publish('switch-new')).toBe(2)
  expect(store.has('switch-new/.dist/' + host)).toBe(true)
  expect(await publish('switch-new')).toBeNull()
})

test('incremental release sends only delta, queues only mutable URLs and drains bounded pages', async () => {
  const calls = [],
    writes = [],
    [store, baseConnect] = memStore(),
    adapter = {
      unsafe: (sql, args) => ({
        values: () => {
          calls.push(sql)
          return q(sql, args)
        }
      })
    },
    host = 'memory.test',
    scope = ' where site_id=(select id from site where host=$1)',
    tasks = (sql) => q(sql + scope, [host]),
    endpoints = ['memory-assets', 'memory-pages'],
    html = (s) => [Buffer.from(s), 'text/html; charset=utf-8'],
    assets = new Map(
      Array.from({ length: 60 }, (_, i) => ['hash' + i, html('a' + i)])
    ),
    pages = new Map([
      ['index.html', html('1')],
      ['zh', html('2')],
      ['zh/页面', html('3')]
    ]),
    connect = async (bucket) => {
      const [put, get] = await baseConnect(bucket)
      return [
        async (key, bytes, type, digest) => {
          if (!key.startsWith('.dist/')) writes.push(key)
          await put(key, bytes, type, digest)
        },
        get
      ]
    },
    run = () =>
      send(
        adapter,
        host,
        [assets, pages, []],
        endpoints,
        4,
        [EDGE_ONE],
        connect
      )
  const reads = () => tasks('select asset,path from readback_task')
  expect(await run()).toBe(63)
  expect(await reads()).toHaveLength(64)
  expect(writes.at(-1)).toBe('index.html')
  expect(store.has('memory-assets/.dist/' + host)).toBe(true)
  calls.length = 0
  writes.length = 0
  expect(await run()).toBeNull()
  expect(calls).toHaveLength(1)
  expect(writes).toEqual([])
  calls.length = 0
  expect(await tasks('select count(*)::int from purge_task')).toEqual([[0]])
  pages.set('index.html', html('home'))
  pages.set('zh/页面', html('new'))
  pages.delete('zh')
  expect(await run()).toBe(3)
  expect((await reads()).filter(([asset]) => !asset)).toEqual([])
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
      null,
      undefined,
      async () => 0
    )
  await processBatch()
  expect(await tasks('select distinct stage from purge_task')).toEqual([[2]])
  await tasks('update purge_task set next_ts=0')
  await processBatch()
  expect(sent.sort()).toEqual(
    ['/', '/index.html', '/zh/' + encodeURIComponent('页面')].sort()
  )
  expect(await tasks('select count(*)::int from purge_task')).toEqual([[0]])
  assets.clear()
  assets.set('new', html('again'))
  expect(await run()).toBe(61)
  expect((await reads()).filter(([asset]) => asset)).toEqual([[true, '/new']])
  expect((await reads()).filter(([asset]) => !asset)).toHaveLength(3)
})

test('new names bypass purge while MIME changes on existing pages trigger purge', async () => {
  const host = 'new-path.test',
    adapter = { unsafe: (sql, args) => ({ values: () => q(sql, args) }) },
    html = [Buffer.from('body'), 'text/html'],
    pages = new Map([
      ['index.html', html],
      ['help', html]
    ]),
    assets = new Map([['hash', [Buffer.from('a'), 'text/plain']]]),
    [, connect] = memStore(),
    run = () =>
      send(
        adapter,
        host,
        [assets, pages, []],
        ['a-test', 'p-test'],
        4,
        [EDGE_CF_SAAS, EDGE_ESA, EDGE_ONE],
        connect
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
})

const queue = async (host, count = 1) => {
  const [[s]] = await begin(host, 'initial'),
    rows = Array.from({ length: count }, (_, i) => [
      'p' + i,
      'digest',
      'text/html'
    ])
  await commit(s, 'initial', rows)
  const publish = async (hash) => {
    await begin(host, hash)
    await commit(
      s,
      hash,
      rows.map(([key]) => [key, hash, 'text/html']),
      [],
      '{' + [EDGE_CF_SAAS, EDGE_ONE].join(',') + '}'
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
    run = () => purge(adapter, host, origin, edges, null, undefined, checks)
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
    [[leased, ticket]] = await step(
      origin.map(([id, token]) => [id, token, 0]),
      1
    ),
    [ids, ready_li] = await snapshot(adapter, [host], EDGE_CF_SAAS)
  expect([...ids]).toEqual([[leased, ticket]])
  expect(ready_li).toHaveLength(3)
  await submitted(adapter, EDGE_ONE, ready_li)
  expect((await snapshot(adapter, [host], EDGE_CF_SAAS))[1]).toHaveLength(3)
  await submitted(adapter, EDGE_CF_SAAS, ready_li)
  expect(await step()).toEqual([])
  await publish('replace')
  const fresh = await step()
  await step(
    fresh.map(([id, token]) => [id, token, 0]),
    0
  )
  await submitted(adapter, EDGE_CF_SAAS, ready_li)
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
    [, connect] = memStore(),
    publish = () =>
      send(
        adapter,
        host,
        [assets, pages, lang_li],
        ['a-lang', 'p-lang'],
        4,
        [EDGE_ONE, EDGE_CF_SAAS],
        connect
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
    expect(notices).toHaveLength(1)
    lang_li.push('en')
    pages.set('index.html', html('new'))
    for (const key of ['zh', 'en', 'unrelated']) pages.set(key, html('new'))
    await publish()
    await publish()
    expect(notices).toHaveLength(2)
    const origin = await step()
    expect(urls(origin)).toEqual(['/', '/en', '/index.html', '/zh'])
    const scope = (kind) => snapshot(adapter, [host], kind),
      cf = await step(origin)
    expect(urls(cf)).toEqual(['/en', '/zh'])
    expect((await scope(EDGE_CF_SAAS))[0]).toEqual(
      new Map(cf.map(([id, token]) => [id, token]))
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

test('removing a pending page cancels its purge task and notifies', async () => {
  const host = 'remove.test',
    html = (value) => [Buffer.from(value), 'text/html'],
    page_map = new Map([
      ['index.html', html('home')],
      ['docs', html('v1')]
    ]),
    asset_map = new Map([['hash', html('static')]]),
    adapter = { unsafe: (sql, args) => ({ values: () => q(sql, args) }) },
    [, connect] = memStore(),
    publish = () =>
      send(
        adapter,
        host,
        [asset_map, page_map, []],
        ['remove-asset', 'remove-pages'],
        4,
        [EDGE_CF_SAAS],
        connect
      ),
    notice_li = [],
    unlisten = await db.listen('s3dist_purge', (value) => notice_li.push(value))
  try {
    await publish()
    page_map.set('docs', html('v2'))
    await publish()
    expect(notice_li).toHaveLength(2)
    expect(
      await q(
        'select path from purge_task t join site s on s.id=t.site_id where s.host=$1',
        [host]
      )
    ).toEqual([['/docs']])
    page_map.delete('docs')
    await publish()
    expect(notice_li).toHaveLength(3)
    expect(
      await q(
        'select path from purge_task t join site s on s.id=t.site_id where s.host=$1',
        [host]
      )
    ).toEqual([])
  } finally {
    await unlisten()
  }
})

test('the first boot precedes HTML and subsequent replacements switch last', async () => {
  const writes = [],
    adapter = { unsafe: (sql, args) => ({ values: () => q(sql, args) }) },
    row = (text) => [Buffer.from(text), 'text/javascript'],
    pages = new Map([
      ['0-0', row('a')],
      ['index.html', row('home')]
    ]),
    assets = new Map([['bundle', row('js')]]),
    [, baseConnect] = memStore(),
    connect = async (bucket) => {
      const [put, get] = await baseConnect(bucket)
      return [
        async (key, bytes, type, digest) => {
          if (!key.startsWith('.dist/')) writes.push(key)
          await put(key, bytes, type, digest)
        },
        get
      ]
    },
    run = () =>
      send(
        adapter,
        'boot.test',
        [assets, pages, []],
        ['boot-assets', 'boot-pages'],
        4,
        [],
        connect
      )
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
    [, baseConnect] = memStore(),
    connect = async (bucket) => {
      const [put, get] = await baseConnect(bucket)
      return [
        async (key, bytes, type, digest) => {
          if (!key.startsWith('.dist/')) writes.push([bucket, key])
          await put(key, bytes, type, digest)
        },
        get
      ]
    },
    publish = () =>
      send(
        adapter,
        host,
        [asset_map, page_map, []],
        ['asset-bucket', 'main-bucket'],
        2,
        [],
        connect
      )
  await publish()
  writes.length = 0
  page_map.set('same', value('changed'))
  expect(await publish()).toBe(1)
  expect(writes).toEqual([['main-bucket', 'same']])
  asset_map.delete('same')
  expect(await publish()).toBe(1)
  expect(await publish()).toBeNull()
})
