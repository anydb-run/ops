import { expect, spyOn, test } from 'bun:test'
import { digest } from 'lib/s3/index.js'
import readback from '../soft/purge/readback.js'

const HOST = 'site.test',
  CDN = 'static.test',
  MIME = 'text/javascript; charset=utf-8',
  HASH = digest(MIME, Buffer.from('new')),
  row = (id, path, asset = false) => [
    id,
    'ticket-' + id,
    asset,
    path,
    HASH,
    MIME
  ],
  run = (task_li, expired = () => false) =>
    readback(task_li, HOST, CDN, expired),
  reply = (body = 'new', origin = '*') =>
    new Response(body, {
      headers: {
        'content-type': 'text/javascript;charset=utf-8',
        'x-amz-meta-dist-hash': HASH,
        ...(origin && { 'Access-Control-Allow-Origin': origin })
      }
    })

test('public GET keeps each homepage alias separate and selects only configured hosts', async () => {
  const task_li = [
    row('a', '/'),
    row('b', '/index.html'),
    row('c', '/文 #?%+'),
    row('d', '/文 #?%+', true)
  ]
  using request = spyOn(globalThis, 'fetch').mockImplementation(async () =>
    reply('new', 'https://' + HOST)
  )
  expect(await run(task_li)).toEqual([
    task_li.map(([id, ticket]) => [id, ticket, 0]),
    4,
    0,
    new Map()
  ])
  const path = '/%E6%96%87%20%23%3F%25%2B'
  expect(request.mock.calls.map(([url]) => url)).toEqual([
    'https://site.test/',
    'https://site.test/index.html',
    'https://site.test' + path,
    'https://static.test' + path
  ])
  for (const [url, options] of request.mock.calls) {
    expect(options.method ?? 'GET').toBe('GET')
    expect(options.redirect).toBe('manual')
    expect(options.signal).toBeInstanceOf(AbortSignal)
    expect(options.headers).toEqual(
      url.startsWith('https://static.test/')
        ? { Origin: 'https://site.test' }
        : { Accept: '*/*', 'Accept-Encoding': 'identity' }
    )
  }
})

test('streamed GET verifies MIME and bytes without trusting a matching metadata header', async () => {
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(Buffer.from('n'))
      controller.enqueue(Buffer.from('ew'))
      controller.close()
    }
  })
  using request = spyOn(globalThis, 'fetch')
  for (const [response, code, reason] of [
    [reply(body), 0],
    [reply('old'), 1, 'DIGEST'],
    [reply('ne'), 1, 'DIGEST'],
    [
      reply(
        new ReadableStream({
          pull(controller) {
            controller.error(Error('private stream data'))
          }
        })
      ),
      2,
      'NETWORK'
    ],
    [
      new Response('new', { headers: { 'content-type': 'text/html' } }),
      3,
      'MIME'
    ],
    [reply('new', ''), 3, 'CORS'],
    [reply('new', 'https://other.test'), 3, 'CORS']
  ]) {
    request.mockResolvedValueOnce(response)
    expect(await run([row(1, '/a', true)])).toEqual([
      [[1, 'ticket-1', code]],
      1,
      Number(Boolean(code)),
      reason ? new Map([[1, reason]]) : new Map()
    ])
  }
})

test('redirects and bad requests stop, transient failures return one receipt per task', async () => {
  const cases = [
      [301, 3],
      [400, 3],
      [403, 3],
      [404, 1],
      [408, 2],
      [429, 5],
      [503, 2]
    ],
    task_li = cases.map(([status]) => row(status, '/a'))
  using request = spyOn(globalThis, 'fetch')
  for (const [status] of cases)
    request.mockResolvedValueOnce(new Response(null, { status }))
  request.mockRejectedValueOnce(Error('private data'))
  request.mockRejectedValueOnce(
    new DOMException('private data', 'TimeoutError')
  )
  const [receipt_li, processed, failed, reason_map] = await run([
    ...task_li,
    row(1, '/a'),
    row(2, '/b')
  ])
  expect(receipt_li).toEqual([
    ...cases.map(([status, code]) => [status, 'ticket-' + status, code]),
    [1, 'ticket-1', 2],
    [2, 'ticket-2', 2]
  ])
  expect(processed).toBe(receipt_li.length)
  expect(failed).toBe(processed)
  expect(request).toHaveBeenCalledTimes(processed)
  expect(reason_map).toEqual(
    new Map([
      ...cases.map(([status]) => [status, 'HTTP_' + status]),
      [1, 'NETWORK'],
      [2, 'TIMEOUT']
    ])
  )
})

test('invalid paths and metadata cannot turn a queue entry into another URL', async () => {
  const task_li = [
    '',
    'a',
    '//other.test',
    '/a/../b',
    '/./a',
    '/a\\b',
    '/a\0b',
    '/a//b',
    '/\ud800',
    '/' + 'x'.repeat(1025)
  ].map((path, i) => row(i, path))
  task_li.push(row(11, '/a', 'false'), [
    12,
    'ticket-12',
    false,
    '/b',
    'broken',
    MIME
  ])
  using request = spyOn(globalThis, 'fetch').mockImplementation(async () =>
    reply()
  )
  const [receipt_li, processed, failed] = await run(task_li)
  expect(receipt_li).toEqual(task_li.map(([id, token]) => [id, token, 3]))
  expect(processed).toBe(task_li.length)
  expect(failed).toBe(processed)
  const [invalid] = await readback(
    [row(20, '/a', true)],
    HOST,
    CDN + '/path',
    () => false
  )
  expect(invalid).toEqual([[20, 'ticket-20', 3]])
  expect(request).not.toHaveBeenCalled()
})

test('excessive response lengths cancel the stream before reading the entire body', async () => {
  const chunk = Buffer.alloc(1024 * 1024)
  let cancelled = 0
  using request = spyOn(globalThis, 'fetch').mockImplementation(async () => {
    const response = reply(
      new ReadableStream({
        pull(controller) {
          controller.enqueue(chunk)
        },
        cancel() {
          ++cancelled
        }
      })
    )
    if (!cancelled)
      response.headers.set('Content-Length', String(32 * chunk.length + 1))
    return response
  })
  for (let i = 0; i < 2; ++i) {
    expect(await run([row(1, '/a')])).toEqual([
      [[1, 'ticket-1', 3]],
      1,
      1,
      new Map([[1, 'SIZE']])
    ])
    expect(cancelled).toBe(i + 1)
  }
  expect(request).toHaveBeenCalledTimes(2)
})

test('at most twelve GETs run together and expired tasks do not count as attempts', async () => {
  let active = 0,
    peak = 0,
    expired = false
  using request = spyOn(globalThis, 'fetch').mockImplementation(async () => {
    peak = Math.max(peak, ++active)
    await Bun.sleep(1)
    expired = true
    --active
    return reply()
  })
  const task_li = Array.from({ length: 32 }, (_, i) => row(i, '/' + i)),
    [receipt_li, processed, failed, reason_map] = await run(
      task_li,
      () => expired
    )
  expect(receipt_li).toEqual(
    task_li.map(([id, token]) => [id, token, id < 12 ? 0 : 6])
  )
  expect([processed, failed, peak, active, reason_map.size]).toEqual([
    12, 0, 12, 0, 0
  ])
  expect(request).toHaveBeenCalledTimes(12)
  expect(await run([])).toEqual([[], 0, 0, new Map()])
})
