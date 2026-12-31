import { expect, test } from 'bun:test'
import hostFlat from 'lib/host/flat.js'
import { MIN_PER_DAY } from 'lib/time/nowMin.js'
import { confTargetLi } from '../cf/ops/src/monitor/HOST.js'
import { pingCronRun } from '../cf/ops/src/monitor/ping.js'

const conf = hostFlat([
  [
    [2, 1],
    21,
    64,
    'gw6',
    [
      [
        'gw4',
        [
          ['c-us-01', '1.1.1.1', '2001:db8::1'],
          ['c-us-02', '2.2.2.2', '', 2222]
        ]
      ]
    ]
  ]
])

test('expands IPv4 and IPv6 targets and applies the default port', () => {
  expect(confTargetLi(conf)).toEqual([
    ['c-us-01', 4, '1.1.1.1', 22],
    ['c-us-01', 6, '2001:db8::1', 22],
    ['c-us-02', 4, '2.2.2.2', 2222]
  ])
})

test('cron probes concurrently and sends one fixed statement, including at midnight', async () => {
  const calls = [],
    started = [],
    ready = Promise.withResolvers(),
    sql = { unsafe: (text, args) => calls.push([text, args]) },
    probe = async (ip, port, ver) => {
      started.push([ip, port, ver])
      await ready.promise
      return ver === 4 ? [15, 0] : [-1, 3]
    },
    min = MIN_PER_DAY * 200,
    running = pingCronRun(min * 60000, sql, probe, conf)
  expect(started).toEqual([
    ['1.1.1.1', 22, 4],
    ['2001:db8::1', 22, 6],
    ['2.2.2.2', 2222, 4]
  ])
  expect(calls).toHaveLength(0)
  ready.resolve()
  await running
  expect(calls).toHaveLength(1)
  const [[statement, [payload, cutoff, ts]]] = calls
  expect(statement).toContain('monitor.ping_save(')
  expect(JSON.parse(payload)).toEqual([
    ['c-us-01', 4, '1.1.1.1', 22, 15, 0],
    ['c-us-01', 6, '2001:db8::1', 22, -1, 3],
    ['c-us-02', 4, '2.2.2.2', 2222, 15, 0]
  ])
  expect(cutoff).toBe(min - 185 * MIN_PER_DAY)
  expect(ts).toBe(min)
  await pingCronRun(min * 60000 + 120999, sql, probe, [])
  expect(calls[1]).toEqual([statement, ['[]', null, min + 2]])
})
