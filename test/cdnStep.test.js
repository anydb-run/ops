import { expect, test } from 'bun:test'
import { cdnWorkDue } from '../cf/ops/src/cert/cdn/cron.js'
import { cdnCronTick } from '../cf/ops/src/cert/cdn/sync.js'
import setup from './certDb.js'
const [sql, q, sync] = setup(),
  issue = async () => {
    await q(
      "INSERT INTO cert.cert(domain_id,crt,key,expire_ts,update_ts) SELECT id,'crt','key',5000,1 FROM cert.domain ON CONFLICT(domain_id) DO UPDATE SET crt=EXCLUDED.crt"
    )
  }

test('adding and removing bindings creates and retires only their jobs', async () => {
  const calls = [],
    provider = () => [() => calls.push(1), () => calls.push(2)],
    domains = await sync(undefined, undefined, provider)
  expect(await cdnWorkDue(sql, 1)).toBe(false)
  await issue()
  await cdnCronTick(sql, domains, 1)
  expect(await cdnWorkDue(sql, 1)).toBe(false)
  await cdnCronTick(sql, domains, 2)
  expect(calls).toEqual([1, 2])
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
    expect(
      await q('SELECT state FROM cert.cdn_job WHERE id<>$1', [id])
    ).toEqual([[1]])
    expect(await q('SELECT 1 FROM cert.task_retry')).toEqual([])
  }
})

test('a failed cleanup retries without rebinding, then retires for a day', async () => {
  let binds = 0
  const domains = await sync(undefined, undefined, () => [
    () => ++binds,
    () => {
      throw Error()
    }
  ])
  await issue()
  for (const min of [1, 2, 7, 17, 37, 77, 137])
    await cdnCronTick(sql, domains, min)
  expect(binds).toBe(1)
  expect(await q('SELECT 1 FROM cert.cdn_job')).toEqual([])
  expect(await q('SELECT reconcile_ts FROM cert.cdn')).toEqual([[1577]])
  expect(await cdnWorkDue(sql, 137 + 1440)).toBe(true)
  // The scheduled reconcile is consumed once, then the row is idle again.
  await cdnCronTick(sql, domains, 137 + 1440)
  expect(await q('SELECT reconcile_ts FROM cert.cdn')).toEqual([[0]])
  expect(await cdnWorkDue(sql, 137 + 1440)).toBe(false)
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
