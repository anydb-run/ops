import { expect, test } from 'bun:test'
import mapLimit from 'lib/async/mapLimit.js'
import build from '../soft/lib/bun/build.js'
import lifetime from '../soft/lib/bun/lifetime.js'
import pgWatch from '../soft/lib/bun/pgWatch.js'
import run from '../soft/purge/run.js'

test('service lifetime stops new claims after the active batch is acknowledged', async () => {
  const call_li = [],
    probe_li = [],
    tasks = Array.from({ length: 8 }, (_, index) => [
      String(index + 1),
      '1',
      0,
      2,
      '/p' + index,
      'v',
      'text/html'
    ]),
    db = {
      unsafe: (_sql, [, ack, limit]) => ({
        values: async () => {
          call_li.push([JSON.parse(ack).length, limit])
          return call_li.length === 1 ? tasks : []
        }
      })
    },
    before = process.listenerCount('SIGTERM')
  await lifetime(async (signal) => {
    const inspect = async (_, __, path) => {
        probe_li.push(path)
        if (!signal.aborted)
          await new Promise((resolve) =>
            signal.addEventListener('abort', resolve, { once: true })
          )
        return 0
      },
      result = await run(
        db,
        'example.test',
        new URL('https://example.test/bucket'),
        new Map([[2, []]]),
        true,
        signal,
        inspect
      )
    expect(result).toEqual([8, 0])
  }, 20)
  expect(probe_li).toHaveLength(8)
  expect(call_li).toEqual([
    [0, 96],
    [8, 0]
  ])
  expect(process.listenerCount('SIGTERM')).toBe(before)
})

test('an idle listener drains and unsubscribes without a notification', async () => {
  const event_li = [],
    db = {
      listen: async () => ({
        unlisten: async () => {
          event_li.push('unsubscribe')
        }
      })
    }
  await lifetime(
    (signal) =>
      pgWatch(
        db,
        'test',
        async () => {
          event_li.push('scan')
          return 60000
        },
        signal
      ),
    20
  )
  expect(event_li).toEqual(['scan', 'unsubscribe'])
})

test('bounded work preserves order and drains in-flight callbacks on error', async () => {
  let current = 0,
    peak = 0
  const result = await mapLimit([4, 3, 2, 1], 2, async (n) => {
    ++current
    peak = Math.max(peak, current)
    await Bun.sleep(n)
    --current
    return n
  })
  expect(result).toEqual([4, 3, 2, 1])
  expect(peak).toBe(2)
  const seen = []
  await expect(
    mapLimit([1, 2, 3], 2, async (n) => {
      if (n === 2) throw Error('stop')
      await Bun.sleep(5)
      seen.push(n)
    })
  ).rejects.toThrow('stop')
  expect(seen).toEqual([1])
})

test('an interrupted scan always releases the subscription', async () => {
  const stop = new AbortController(),
    event_li = [],
    db = {
      listen: async () => ({
        unlisten: async () => {
          event_li.push('unlisten')
        }
      })
    }
  await expect(
    pgWatch(
      db,
      'test',
      async () => {
        throw Error('scan failed')
      },
      stop.signal
    )
  ).rejects.toThrow('scan failed')
  expect(event_li).toEqual(['unlisten'])
  stop.abort()
  await pgWatch(
    db,
    'test',
    async () => {
      throw Error('unexpected scan')
    },
    stop.signal
  )
  expect(event_li).toEqual(['unlisten'])
})

test('both production entry points produce a standalone Bun bundle', async () => {
  for (const name of ['flat', 'purge']) {
    const artifact = await build(name)
    expect(artifact.size).toBeGreaterThan(0)
  }
})
