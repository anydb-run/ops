import { expect, test } from 'bun:test'
import { Readable } from 'node:stream'
import { digest, memoryInventory, upload } from '../npm/s3/index.js'
import pages from '../npm/site/page.js'
import verify, { INVALID, STALE, UNAVAILABLE } from 'lib/cdn/verify.js'
import purgeBatch from 'lib/cdn/purge.js'
import siteOpen from '../soft/purge/site.js'
import batch from '../soft/purge/batch.js'
import { EDGE_ONE } from 'conf/site/_.js'

const mime = 'text/html;charset=utf-8',
  bytes = Buffer.from('你好</body></html>'),
  hash = digest(mime, bytes)
test('signed page PUT includes a version marker and preserves the canonical key', async () => {
  const calls = [],
    server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        calls.push([
          req.method,
          new URL(req.url).pathname,
          req.headers.get('content-type'),
          req.headers.get('x-amz-meta-dist-hash'),
          req.headers.get('authorization')?.includes('x-amz-meta-dist-hash'),
          Buffer.from(await req.arrayBuffer()).equals(bytes)
        ])
        return new Response(null, { status: 200 })
      }
    })
  try {
    const files = new Map([['zh/文 +#%', [bytes, mime]]]),
      [client] = pages(server.url.origin + '/site-example.test', 'us-east-1', [
        'mock',
        'mock'
      ])
    await upload(client, files, memoryInventory(files), 1)
    expect(calls).toEqual([
      [
        'PUT',
        '/site-example.test/zh/%E6%96%87%20%2B%23%25',
        mime,
        hash,
        true,
        true
      ]
    ])
  } finally {
    server.stop(true)
  }
})

test('only a matching header or an identical object with the expected MIME may advance', async () => {
  const check = async (
    headers,
    body = bytes,
    status = 200,
    ip = '104.21.16.1'
  ) => {
    const calls = []
    const result = await verify(
      'example.test',
      ip,
      '/zh',
      hash,
      mime,
      async (host, ip, path, method) => {
        calls.push(method)
        return Object.assign(
          Readable.from(
            method === 'HEAD' ? [] : [body.subarray(0, 5), body.subarray(5)]
          ),
          {
            headers: { 'content-type': mime, ...headers },
            statusCode: method === 'HEAD' ? status : 200
          }
        )
      }
    )
    return [result, calls]
  }
  expect(await check({ 'x-amz-meta-dist-hash': hash })).toEqual([0, ['HEAD']])
  expect(await check({ 'x-bz-info-dist-hash': hash })).toEqual([0, ['HEAD']])
  const escaped = hash.replaceAll('+', '%2B')
  expect(escaped).not.toBe(hash)
  expect(await check({ 'x-bz-info-dist-hash': escaped })).toEqual([0, ['HEAD']])
  expect(
    await check({ 'x-bz-info-dist-hash': encodeURIComponent(escaped) })
  ).toEqual([STALE, ['HEAD']])
  expect(await check({ 'x-bz-info-dist-hash': 'old' })).toEqual([
    STALE,
    ['HEAD']
  ])
  expect(
    await check({ 'content-type': 'text/plain', 'x-amz-meta-dist-hash': hash })
  ).toEqual([STALE, ['HEAD']])
  for (const status of [405, 501])
    expect(await check({}, bytes, status)).toEqual([0, ['HEAD', 'GET']])
  expect(await check({}, bytes, 525)).toEqual([UNAVAILABLE, ['HEAD']])
  expect(await check({ etag: '"opaque"' })).toEqual([0, ['HEAD', 'GET']])
  expect(
    await check({ 'content-length': String(32 * 1024 * 1024 + 1) })
  ).toEqual([INVALID, ['HEAD', 'GET']])
  expect(await check({}, Buffer.from('不同</body></html>'))).toEqual([
    STALE,
    ['HEAD', 'GET']
  ])
  const injected = Buffer.from(
    '你好<script type="module" src="https://static.cloudflareinsights.com/beacon.min.js/abc" data-cf-beacon="{}"></script>\n</body></html>'
  )
  expect(await check({}, injected)).toEqual([0, ['HEAD', 'GET']])
  expect(await check({}, injected, 200, null)).toEqual([STALE, ['HEAD', 'GET']])
  expect(
    await check({}, Buffer.from(injected.toString().replace('你好', '变了')))
  ).toEqual([STALE, ['HEAD', 'GET']])
})

test('verify large HTML with the trailing script split between network chunks', async () => {
  const before = Buffer.alloc(18000, 97),
    end = Buffer.from('</body></html>'),
    script = Buffer.from(
      '<script src="https://static.cloudflareinsights.com/beacon.min.js/abc" data-cf-beacon="{}"></script>\n'
    ),
    expected = digest(mime, Buffer.concat([before, end])),
    check = (chunk_li) =>
      verify(
        'example.test',
        '104.21.16.1',
        '/zh',
        expected,
        mime,
        async (_, __, ___, method) =>
          Object.assign(Readable.from(method === 'HEAD' ? [] : chunk_li), {
            headers: { 'content-type': mime },
            statusCode: 200
          })
      )
  expect(
    await check([before.subarray(0, 4096), before.subarray(4096), end])
  ).toBe(0)
  const block = Buffer.concat([before, script.subarray(0, 50)])
  expect(await check([block, script.subarray(50), end])).toBe(0)
  block[10000] = 98
  expect(await check([block, script.subarray(50), end])).toBe(STALE)
})

test('purge batches preserve row identity and cap the encoded JSON size', () => {
  const task_li = Array.from({ length: 80 }, (_, i) => [
      i,
      '/' + 'a'.repeat(990)
    ]),
    batch_li = [...purgeBatch(100, 'example.test', task_li)]
  expect(batch_li).toHaveLength(2)
  expect(batch_li.flatMap(([row_li]) => row_li)).toEqual(
    task_li.map(([id]) => id)
  )
  for (const [row_li, url_li] of batch_li) {
    expect(row_li.length).toBe(url_li.length)
    expect(Buffer.byteLength(JSON.stringify(url_li))).toBeLessThanOrEqual(65536)
  }
  expect(() => [...purgeBatch(0, 'example.test', task_li)]).toThrow()
  expect(() => [
    ...purgeBatch(100, 'example.test', [[1, '/'.repeat(65536)]])
  ]).toThrow()
})

test('listen before scan, process priority during slow work and rescan on reconnect', async () => {
  const { default: watch } = await import('../soft/purge/watch.js')
  const stop = new AbortController(),
    events = []
  let notify,
    reconnect,
    release,
    done,
    scans = 0
  const db = {
    async listen(channel, receive, ready) {
      expect(channel).toBe('s3dist_purge')
      notify = receive
      reconnect = ready
      events.push('listen')
      ready()
      return {
        unlisten: async () => {
          events.push('stop')
        }
      }
    },
    unsafe: () => ({
      values: async () => {
        scans++
        if (scans === 1) return [['a', false, 0]]
        if (scans === 2)
          return [
            ['a', false, 0],
            ['b', true, 0]
          ]
        return []
      }
    })
  }
  const started = new Promise((resolve) => {
    done = resolve
  })
  const task = watch(
    db,
    ['a', 'b'],
    async (host, priority) => {
      events.push(host)
      if (!priority)
        await new Promise((resolve) => {
          release = resolve
          queueMicrotask(() => {
            notify()
            notify()
          })
        })
      else done()
    },
    stop.signal
  )
  await started
  expect(events).toEqual(['listen', 'a', 'b'])
  await Bun.sleep(5)
  const previous = scans
  reconnect()
  await Bun.sleep(5)
  expect(scans).toBeGreaterThan(previous)
  stop.abort()
  release()
  await task
  expect(events.at(-1)).toBe('stop')
})

test('EdgeOne daily quota coalesces lanes for one snapshot without covering a later release', async () => {
  const host = 'example.test',
    base = 'https://s3.example.backblazeb2.com/site-example.test',
    binding = [EDGE_ONE, 'edge.example.test', null, ['zone', 'test', 'key']],
    calls = [],
    queries = [],
    db = {
      unsafe: (sql, args) => {
        expect(sql).toContain('purge_scope')
        queries.push(args)
        return {
          values: async () => [
            ['1', false],
            ['2', false],
            ['3', false]
          ]
        }
      }
    },
    original = globalThis.fetch
  let failure = 'LimitExceeded.DailyQuota'
  try {
    globalThis.fetch = async (_, init) => {
      const { Type, Targets } = JSON.parse(init.body)
      calls.push([Type, Targets])
      if (Type === 'purge_url' && failure)
        return Response.json({ Response: { Error: { Code: failure } } })
      await Bun.sleep(10)
      return Response.json({ Response: { JobId: 'ok' } })
    }
    const other = [EDGE_ONE, 'edge.example.test', null, ['other', 'id', 'key']],
      sites = await siteOpen(
        [
          [host, base, [binding]],
          ['second.test', base, [binding]],
          ['other.test', base, [other]]
        ],
        db
      ),
      send = (name, ...ids) => {
        const [origin, edgeMap] = sites.get(name)
        return batch(
          ids.map((id) => [id, '9', 1, EDGE_ONE, '/' + id]),
          name,
          origin,
          edgeMap(),
          null,
          false,
          () => false
        )
      }
    const pair = await Promise.all([send(host, '1'), send('second.test', '2')])
    expect(pair.map(([, , failed]) => failed)).toEqual([0, 0])
    expect(queries).toEqual([[JSON.stringify([host, 'second.test']), EDGE_ONE]])
    expect(calls.filter(([type]) => type === 'purge_all')).toEqual([
      ['purge_all', undefined]
    ])
    failure = 'LimitExceeded.BatchQuota'
    expect(await send(host, '3', '4')).toEqual([
      [
        ['3', '9', 0],
        ['4', '9', 4]
      ],
      2,
      1
    ])
    expect(calls.at(-1)).toEqual(['purge_url', ['https://example.test/4']])
    failure = ''
    await send(host, '1')
    expect(calls.at(-1)).toEqual(['purge_url', ['https://example.test/1']])
    expect(queries).toHaveLength(1)
  } finally {
    globalThis.fetch = original
  }
})

test('purge clients are reused without caching address lookups across runs', async () => {
  const host = 'example.test',
    base = 'https://s3.example.backblazeb2.com/site-example.test',
    binding = [2, 'edge.example.test', null, ['zone', 'test']],
    site_map = await siteOpen([[host, base, [binding]]]),
    [, edgeMap] = site_map.get(host),
    [lookup, submit] = edgeMap().get(2),
    [next_lookup, next_submit] = edgeMap().get(2)
  expect(next_lookup).not.toBe(lookup)
  expect(next_submit).toBe(submit)
  await expect(siteOpen([[host, base, [binding, binding]]])).rejects.toThrow()
  await expect(siteOpen([[host, base + '?foo', [binding]]])).rejects.toThrow()
})

test('an empty claim backs off only the locked site and lets other sites run', async () => {
  const { default: watch } = await import('../soft/purge/watch.js')
  const controller = new AbortController(),
    call_li = [],
    db = {
      listen: async () => ({ unlisten: async () => {} }),
      unsafe: () => ({
        values: async () => [
          ['locked', true, 0],
          ['ready', true, 0]
        ]
      })
    }
  await watch(
    db,
    ['locked', 'ready'],
    async (host) => {
      call_li.push(host)
      if (call_li.length === 3) controller.abort()
      return host === 'locked' ? 0 : 1
    },
    controller.signal
  )
  expect(call_li).toEqual(['locked', 'ready', 'ready'])
})

test('an incomplete HEAD cannot veto a valid GET or hide a mismatched response', async () => {
  for (const [type, expected] of [
    [mime, 0],
    ['text/plain', STALE]
  ]) {
    const method_li = []
    const result = await verify(
      'example.test',
      null,
      '/index.html',
      hash,
      mime,
      async (_host, _ip, _path, method) => {
        method_li.push(method)
        const head = method === 'HEAD'
        return Object.assign(Readable.from(head ? [] : [bytes]), {
          statusCode: 200,
          headers: head
            ? { 'x-amz-meta-dist-hash': hash }
            : { 'content-type': type }
        })
      }
    )
    expect(result).toBe(expected)
    expect(method_li).toEqual(['HEAD', 'GET'])
  }
})

test('slow submissions do not block origin or edge checks for other URLs', async () => {
  const start = Promise.withResolvers(),
    resume = Promise.withResolvers(),
    calls = [],
    edges = new Map([
      [
        EDGE_ONE,
        [
          async () => ['111.4.225.64'],
          [
            100,
            async () => {
              start.resolve()
              await resume.promise
            },
            () => false
          ]
        ]
      ]
    ]),
    row = (id, phase, path) => [id, '1', phase, EDGE_ONE, path, hash, mime],
    work = batch(
      [
        row('1', 1, '/submit'),
        row('2', 0, '/'),
        row('3', 0, '/index.html'),
        row('4', 2, '/zh')
      ],
      'example.test',
      new URL('https://example.test/bucket'),
      edges,
      async (host, ip, path) => {
        calls.push(path)
        return 0
      },
      true,
      () => false
    )
  await start.promise
  await Bun.sleep(0)
  const before = calls.slice()
  resume.resolve()
  const [receipts, done, failures] = await work
  expect(before.sort()).toEqual(['/bucket/index.html', '/zh'])
  expect([done, failures]).toEqual([4, 0])
  expect(receipts.map(([id]) => id).sort()).toEqual(['1', '2', '3', '4'])
})

test('mixed batches stay within the shared probe limits', async () => {
  const origin = new URL('https://example.test/bucket'),
    edges = new Map([[EDGE_ONE, [async () => ['111.4.225.64']]]]),
    rows = Array.from({ length: 96 }, (_, i) => [
      String(i),
      '1',
      i < 24 ? 0 : 2,
      EDGE_ONE,
      '/' + i,
      hash,
      mime
    ])
  for (const [priority, width, source_width] of [
    [true, 4, 4],
    [false, 48, 12]
  ]) {
    let busy = 0,
      active = 0,
      peak = 0,
      source_peak = 0
    const check = async (_, ip) => {
      peak = Math.max(peak, ++busy)
      if (!ip) source_peak = Math.max(source_peak, ++active)
      await Bun.sleep(1)
      if (!ip) --active
      --busy
      return 0
    }
    const [, done, failed] = await batch(
      rows,
      'example.test',
      origin,
      edges,
      check,
      priority,
      () => false
    )
    expect([done, failed]).toEqual([rows.length, 0])
    expect([peak, source_peak]).toEqual([width, source_width])
  }
})
