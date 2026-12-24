import { fileURLToPath } from 'node:url'
import { describe, expect, test } from 'bun:test'
import { pgRunner } from '_/lib/db/pg.js'
import { pgE, pgOne, pgOne0, pgTx } from 'lib/db/pg.js'

// Every statement appends its text, so interleaving shows up as a wrong order.
const mockD1 = () => {
  const event_li = [],
    stmt = (text) => ({
      raw: async () => {
        event_li.push(text)
        return [[7]]
      },
      all: async () => {
        event_li.push(text)
        return { results: [[7]] }
      }
    }),
    db = {
      prepare: (text) => ({ ...stmt(text), bind: () => stmt(text) }),
      begin: async (fn) => {
        event_li.push('begin')
        const res = await fn(db)
        event_li.push('commit')
        return res
      },
      end: async () => {
        event_li.push('end')
      }
    }
  return [db, event_li]
}

describe('pgRunner', () => {
  test('adapts a D1-style binding and hands end() to waitUntil exactly once', async () => {
    const [db, event_li] = mockD1(),
      wait_li = [],
      OPS = pgRunner(
        async () => ({
          env: { OPS: db },
          waitUntil: (promise) => wait_li.push(promise)
        }),
        'OPS'
      )
    expect(
      await OPS(async (sql) => {
        const one = await pgOne(sql, 'SELECT $1::int AS n', [7])
        await pgTx(sql, (tx) =>
          pgE(tx, 'DELETE FROM cert.cert_job WHERE domain_id = $1', [1])
        )
        return one
      })
    ).toEqual([7])
    expect(wait_li.length).toBe(1)
    await Promise.all(wait_li)
    expect(event_li).toEqual([
      'SELECT $1::int AS n',
      'begin',
      'DELETE FROM cert.cert_job WHERE domain_id = $1',
      'commit',
      'end'
    ])
  })

  test('awaits end() without waitUntil and rejects a missing binding', async () => {
    const [db, event_li] = mockD1(),
      OPS = pgRunner(async () => ({ env: { OPS: db } }), 'OPS')
    expect(await OPS((sql) => pgOne0(sql, 'SELECT 7'))).toBe(7)
    expect(event_li).toEqual(['SELECT 7', 'end'])
    await expect(
      pgRunner(
        async () => ({ env: {} }),
        'OPS'
      )((sql) => pgOne0(sql, 'SELECT 1'))
    ).rejects.toThrow('Missing binding: OPS')
  })

  test('concurrent tasks cannot interleave statements into an open transaction', async () => {
    const [db, event_li] = mockD1()
    await pgRunner(
      async () => ({ env: { OPS: db } }),
      'OPS'
    )((sql) =>
      Promise.all(
        ['a', 'b'].map((name) =>
          sql.begin(async (tx) => {
            await pgE(tx, name)
            await Bun.sleep(1)
            await pgE(tx, name)
          })
        )
      )
    )
    expect(event_li).toEqual([
      'begin',
      'a',
      'a',
      'commit',
      'begin',
      'b',
      'b',
      'commit',
      'end'
    ])
  })
})

test('worker shares one connection until managed certificates finish and opens one per matched route', () => {
  const child = Bun.spawnSync(
    [
      process.execPath,
      '--conditions=workerd',
      fileURLToPath(import.meta.resolve('./workerRuntime.js'))
    ],
    { timeout: 5000 }
  )
  if (child.exitCode !== 0)
    throw Error(child.stderr.toString() || 'Worker fixture timed out')
  expect(child.exitCode).toBe(0)
})
