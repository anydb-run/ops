import { expect, test } from 'bun:test'
import resolve, { answerRead } from 'lib/dns/resolve.js'

const TARGET = 'edge.test',
  address = (type) => (type === 1 ? '104.21.16.1' : '2606:4700:3030::1'),
  answer = (type) => ({
    Status: 0,
    TC: false,
    Question: [{ name: TARGET, type }],
    Answer: [{ name: TARGET, type, data: address(type) }]
  })

test('an alias cannot also supply an address, and the root is not an edge target', () => {
  const data = answer(1)
  data.Answer.push(
    { name: TARGET, type: 5, data: 'other.test' },
    { name: 'other.test', type: 1, data: address(1) }
  )
  expect(() => answerRead(data, TARGET, 1, '')).toThrow()
  const empty = answer(28)
  empty.Answer = [{ name: TARGET, type: 5, data: '.' }]
  empty.Authority = [{ name: '.', type: 6 }]
  expect(() => answerRead(empty, TARGET, 28, '')).toThrow()
})

test('fallback drains both primary queries and uses a complete new pair', async () => {
  const call_li = [],
    request = async (url, { signal }) => {
      const { hostname, searchParams } = new URL(url),
        type = Number(searchParams.get('type'))
      call_li.push([hostname, type])
      if (hostname === 'dns.google') {
        if (type === 1) return new Response(null, { status: 503 })
        await new Promise((done) =>
          signal.addEventListener('abort', done, { once: true })
        )
        call_li.push(['closed', type])
        signal.throwIfAborted()
      }
      return Response.json(answer(type))
    }
  expect(await resolve(TARGET, '', AbortSignal.timeout(1000), request)).toEqual(
    [[address(1)], [address(28)]]
  )
  expect(call_li).toEqual([
    ['dns.google', 1],
    ['dns.google', 28],
    ['closed', 28],
    ['dns.alidns.com', 1],
    ['dns.alidns.com', 28]
  ])
})

test('an expired job starts no DNS requests', async () => {
  let count = 0
  const request = () => {
    ++count
  }
  await expect(
    resolve(TARGET, '', AbortSignal.abort(), request)
  ).rejects.toThrow()
  expect(count).toBe(0)
})
