import { describe, expect, test } from 'bun:test'
import { pgE, pgOne, pgOne0, pgQ, pgTag, pgTx } from 'lib/db/pg.js'

const fakeSqlMake = (rows_li = []) => {
  const call_li = [],
    sql = (strings, ...vals) => {
      call_li.push(['tag', strings.join('?'), vals])
      const pending = Promise.resolve(rows_li)
      pending.values = async () => rows_li
      return pending
    }
  sql.unsafe = (text, param_li) => {
    call_li.push(['unsafe', text, param_li])
    const pending = Promise.resolve(rows_li)
    pending.values = async () => rows_li
    return pending
  }
  sql.begin = async (fn) => {
    call_li.push(['begin'])
    return await fn(sql)
  }
  return [sql, call_li]
}

describe('pg free functions', () => {
  test('pgQ, pgOne, pgOne0, pgE use .values() array rows and unsafe SQL', async () => {
    const [sql, call_li] = fakeSqlMake([
      [1, 'a'],
      [2, 'b']
    ])
    expect(await pgQ(sql, 'SELECT id, name FROM t')).toEqual([
      [1, 'a'],
      [2, 'b']
    ])
    expect(await pgOne(sql, 'SELECT id, name FROM t LIMIT 1')).toEqual([1, 'a'])
    expect(await pgOne0(sql, 'SELECT id FROM t LIMIT 1')).toBe(1)
    expect(await pgE(sql, 'UPDATE t SET name = $1', ['x'])).toBeUndefined()
    expect(call_li[3]).toEqual(['unsafe', 'UPDATE t SET name = $1', ['x']])
  })

  test('pgOne and pgOne0 return undefined when result is empty', async () => {
    const [sql] = fakeSqlMake([])
    expect(await pgOne(sql, 'SELECT 1 WHERE false')).toBeUndefined()
    expect(await pgOne0(sql, 'SELECT 1 WHERE false')).toBeUndefined()
  })

  test('pgTx and pgTag work directly with sql handle', async () => {
    const [sql, call_li] = fakeSqlMake([[99]]),
      tag = pgTag(sql)
    expect(await tag`SELECT ${1}`).toEqual([[99]])
    expect(await pgTx(sql, (tx) => pgOne0(tx, 'SELECT 4'))).toBe(99)
    expect(call_li[0]).toEqual(['tag', 'SELECT ?', [1]])
    expect(call_li[1]).toEqual(['begin'])
  })
})
