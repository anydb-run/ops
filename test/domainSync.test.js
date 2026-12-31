import { expect, test } from 'bun:test'
import certDb, { domainSync } from './certDb.js'

const [sql, query] = certDb(),
  provider = (service, owner) => [
    'example',
    service,
    owner,
    ['secret-' + service],
    () => service
  ],
  dns = provider('dns', 'owner'),
  cdn = provider('cdn', 'owner'),
  esa = provider('esa', 'owner'),
  conf = [
    ['z.test', dns, [esa, cdn, provider('esa', 'owner')]],
    ['a.test', dns, [cdn]]
  ]

test('a single identity-only request preserves provider order and 64-bit ids', async () => {
  await query(
    'ALTER TABLE cert.cdn ALTER COLUMN id RESTART WITH 9007199254740993'
  )
  const call_li = [],
    trace = {
      unsafe: (text, args) => {
        call_li.push([text, args])
        return sql.unsafe(text, args)
      }
    },
    result = await domainSync(trace, conf),
    [first, second] = result
  expect(call_li).toHaveLength(1)
  expect(JSON.stringify(call_li)).not.toContain('secret-')
  expect(first[1]).toBe('z.test')
  expect(second[1]).toBe('a.test')
  expect(first[2]).toBe(second[2])
  expect(first[3]).toBe(dns[3])
  expect(first[4]).toBe(dns[4])
  expect(first[5].map(([, , fn]) => fn())).toEqual(['esa', 'cdn'])
  const stored = await query(`SELECT d.id::text, b.id::text, s.name
    FROM cert.cdn b JOIN cert.domain d ON d.id=b.domain_id
    JOIN cert.account a ON a.id=b.account_id JOIN cert.service s ON s.id=a.service_id
    WHERE d.domain='z.test' ORDER BY s.name DESC`)
  expect(first[5].map(([id, , open]) => [first[0], id, open()])).toEqual(stored)
  expect(BigInt(stored[0][1])).toBeGreaterThan(BigInt(Number.MAX_SAFE_INTEGER))
  await query(
    "INSERT INTO cert.cert(domain_id,crt,key,expire_ts,update_ts) SELECT id,'crt','key',100,1 FROM cert.domain"
  )
  const job = 'SELECT id FROM cert.cdn_job ORDER BY id',
    before = await query(job)
  expect(await domainSync(trace, conf)).toEqual(result)
  expect(call_li).toHaveLength(2)
  expect(await query(job)).toEqual(before)
})

test('a retired domain survives outstanding TXT cleanup and is reclaimed afterward', async () => {
  const [[id]] = await domainSync(sql, conf)
  await query("SELECT cert.challenge_enqueue($1,1,'token',1,90)", [id])
  await domainSync(sql, conf.slice(1))
  expect(
    await query('SELECT active FROM cert.domain WHERE id=$1', [id])
  ).toEqual([[false]])
  expect(await query('SELECT expire_ts FROM cert.challenge_value')).toEqual([
    [0]
  ])
  await query('DELETE FROM cert.challenge_value')
  await domainSync(sql, conf.slice(1))
  expect(await query('SELECT domain FROM cert.domain')).toEqual([['a.test']])
  await domainSync(sql, [])
  expect(await query('SELECT 1 FROM cert.account')).toEqual([])
  expect(await query('SELECT 1 FROM cert.user')).toEqual([])
})
