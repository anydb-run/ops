import { expect, test } from 'bun:test'
import { pgOne0, pgQ } from 'lib/db/pg.js'
import { cdnCronTick as distribute } from '../cf/ops/src/cert/cdn/sync.js'
import setup from './certDb.js'
const [sql, q, sync, db] = setup(),
  cdnWorkDue = (min) =>
    pgOne0(sql, 'SELECT cdn FROM cert.work_due($1,false)', [min]),
  cdnCronTick = async (db, domains, min, rows) => {
    rows ??= await pgQ(db, 'SELECT * FROM cert.cdn_claim($1,$2,4)', [
      min,
      min + 2
    ])
    await distribute(db, domains, min, rows)
  },
  issue = async () => {
    await q(
      "INSERT INTO cert.cert(domain_id,crt,key,expire_ts,update_ts) SELECT id,'crt','key',5000,1 FROM cert.domain ON CONFLICT(domain_id) DO UPDATE SET crt=cert.cert.crt||'v'"
    )
  }

test('adding and removing bindings creates and retires only their jobs', async () => {
  const calls = [],
    provider = () => [() => calls.push(1), () => calls.push(2)],
    domains = await sync(undefined, undefined, provider)
  expect(await cdnWorkDue(1)).toBe(false)
  await issue()
  await cdnCronTick(sql, domains, 1)
  expect(await cdnWorkDue(1)).toBe(false)
  await cdnCronTick(sql, domains, 2)
  expect(calls).toEqual([1])
  expect(await q('SELECT 1 FROM cert.cdn_job')).toEqual([])
  await sync(undefined, undefined, provider, [1, 2])
  expect(await q('SELECT 1 FROM cert.cdn_job')).toEqual([[1]])
  await sync()
  expect(await q('SELECT 1 FROM cert.cdn_job')).toEqual([])
})

test('a newer certificate survives stale success and failure in the same minute', async () => {
  for (const fail of [true, false]) {
    const domains = await sync(undefined, undefined, () => [
      async () => {
        await issue()
        if (fail) throw Error()
      }
    ])
    await issue()
    const [[id]] = await q('SELECT id FROM cert.cdn_job')
    await cdnCronTick(sql, domains, 1)
    expect(await q('SELECT 1 FROM cert.cdn_job WHERE id<>$1', [id])).toEqual([
      [1]
    ])
    expect(await q('SELECT 1 FROM cert.task_retry')).toEqual([])
  }
})

test('upload failures retry without scheduling a cleanup phase', async () => {
  let binds = 0
  const domains = await sync(undefined, undefined, () => [
    () => {
      if (++binds <= 6) throw Error()
    }
  ])
  await issue()
  for (const min of [1, 6, 16, 36, 76, 136])
    await cdnCronTick(sql, domains, min)
  expect(binds).toBe(6)
  expect(await q('SELECT 1 FROM cert.cdn_job')).toEqual([])
  expect(await q('SELECT reconcile_ts FROM cert.cdn')).toEqual([[1576]])
  expect(await cdnWorkDue(1576)).toBe(true)
  await cdnCronTick(sql, domains, 1576)
  expect(await q('SELECT reconcile_ts FROM cert.cdn')).toEqual([[0]])
  expect(await cdnWorkDue(1577)).toBe(false)
})

test('a binding waits until its domain has a certificate', async () => {
  let uploads = 0
  const domains = await sync(undefined, undefined, () => [() => ++uploads])
  await issue()
  await q('DELETE FROM cert.cert')
  await cdnCronTick(sql, domains, 1)
  expect(uploads).toBe(0)
  expect(await q('SELECT attempt,err FROM cert.task_retry')).toEqual([[1, 2]])
})

test('a removed site drops its certificate, coverage and pending distribution', async () => {
  await sync()
  await issue()
  expect(await q('SELECT 1 FROM cert.cdn_job')).toEqual([[1]])
  await sync([])
  for (const table of ['cert', 'cdn_job'])
    expect(await q('SELECT 1 FROM cert.' + table)).toEqual([])
})

test('a preclaimed batch writes once and isolates upload failures', async () => {
  const names = ['one.test', 'two.test', 'three.test'],
    domains = await sync(names, undefined, () => [
      ({ domain }) => {
        if (domain === names[1]) throw Error('provider')
      }
    ]),
    calls = [],
    trace = {
      unsafe: (text, args) => {
        calls.push([text, args])
        return sql.unsafe(text, args)
      }
    }
  await q(
    'ALTER TABLE cert.cdn_job ALTER COLUMN id RESTART WITH 9007199254740993'
  )
  await issue()
  const rows = await q(
    'SELECT job_id::text,job_cdn::text,job_crt,job_key FROM cert.cdn_claim(100,102,4)'
  )
  await cdnCronTick(trace, domains, 100, rows)
  expect(calls).toHaveLength(1)
  expect(JSON.stringify(calls[0][1])).not.toContain('crt')
  expect(
    await q(`SELECT d.domain,j.next_ts,r.attempt,r.err FROM cert.cdn_job j
    JOIN cert.cdn c ON c.id=j.cdn_id JOIN cert.domain d ON d.id=c.domain_id
    LEFT JOIN cert.task_retry r ON r.subject_id=j.cdn_id ORDER BY d.domain`)
  ).toEqual([['two.test', 105, 1, 4]])
  await cdnCronTick(trace, domains, 100, [])
  expect(calls).toHaveLength(1)
})

test('replaying material preserves jobs, migration retires only old cleanup work', async () => {
  await sync(undefined, undefined, () => {}, [1, 2])
  await issue()
  const jobs = () => q('SELECT id::text FROM cert.cdn_job ORDER BY id'),
    before = await jobs()
  expect(before).toHaveLength(2)
  await q('UPDATE cert.cert SET crt=crt,key=key')
  await q('UPDATE cert.cdn SET active=active')
  expect(await jobs()).toEqual(before)
  await db.exec(
    'ALTER TABLE cert.cdn_job ADD COLUMN state integer NOT NULL DEFAULT 1 CHECK(state IN(1,2)); UPDATE cert.cdn_job SET state=2 WHERE id=(SELECT max(id) FROM cert.cdn_job)'
  )
  const ddl =
    (await Bun.file('cf/ops/src/cert/pg.sql').text()) +
    (await Bun.file('cf/ops/src/cert/cdn/pg.sql').text())
  await db.exec(ddl)
  await db.exec(ddl)
  expect(await jobs()).toEqual([before[0]])
  expect(await q('SELECT crt,key FROM cert.cert')).toEqual([['crt', 'key']])
})

test('late completion cannot consume a re-leased upload', async () => {
  await sync()
  await issue()
  const [[id]] = await q('SELECT job_id::text FROM cert.cdn_claim(1,3,4)')
  expect(await q('SELECT job_id FROM cert.cdn_claim(2,4,4)')).toEqual([])
  expect(await q('SELECT job_id::text FROM cert.cdn_claim(3,5,4)')).toEqual([
    [id]
  ])
  await q('SELECT cert.cdn_finish(1,3,$1::jsonb)', [JSON.stringify([[id, 0]])])
  expect(await q('SELECT next_ts FROM cert.cdn_job')).toEqual([[5]])
})
