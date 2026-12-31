import { beforeAll, afterAll, expect, spyOn, test } from 'bun:test'
import { PGlite } from '@electric-sql/pglite'
import { digest } from 'lib/s3/index.js'
import { plan, readStep, step } from '../soft/purge/queue.js'
import { readbackRun } from '../soft/purge/run.js'
import failure, { submitReason } from '../soft/purge/failure.js'

const pg = new PGlite(),
  q = async (text, args = []) =>
    (await pg.query(text, args, { rowMode: 'array' })).rows,
  db = { unsafe: (text, args) => ({ values: () => q(text, args) }) },
  cdn = 'static.test',
  row = (key, value = 'new') => [
    key,
    digest('text/plain', Buffer.from(value)),
    'text/plain'
  ],
  commit = async (host, version, assets, pages, purge = []) => {
    const hash = version.repeat(64),
      [[id]] = await q('select site_id from dist_open($1,$2)', [host, hash])
    await q("select dist_done($1,$2,$3,'[]','{2}','[]',$4)", [
      id,
      hash,
      JSON.stringify(purge),
      JSON.stringify([assets, pages])
    ])
    return id
  },
  due = (id) =>
    q(
      'update readback_task set next_ts=0 where site_id=$1 and next_ts is not null',
      [id]
    ),
  ack = ([id, token], code = 0) => [id, token, code]

beforeAll(async () => {
  const sql = await Bun.file('npm/site/pg.sql').text()
  await pg.exec(sql)
  await pg.exec(sql)
}, 20000)
afterAll(() => pg.close())

test('each public URL waits only for its own purge and stale leases cannot clear a replacement', async () => {
  const host = 'live.test',
    id = await commit(
      host,
      '1',
      [row('same')],
      [row('same'), row('index.html')]
    ),
    take = (receipts = []) => readStep(db, host, receipts, 96)
  expect(await plan(db, [host])).toEqual([[host, null, 0]])
  const tasks = await take()
  expect(tasks).toHaveLength(4)
  expect(await take()).toEqual([])
  const page = tasks.find(([, , asset, path]) => !asset && path === '/same')
  await commit(host, '2', [], [row('other')], [row('same', 'two')])
  const ready = await take(tasks.map((r) => ack(r)))
  expect(ready.map((r) => r[3])).toEqual(['/other'])
  await take(ready.map((r) => ack(r)))
  const purge = (receipts = []) => step(db, host, receipts, 96, false)
  const origin = await purge(),
    submit = await purge(origin.map((r) => ack(r)))
  await purge(submit.map((r) => ack(r)))
  await q('update purge_task set next_ts=0 where site_id=$1', [id])
  const edge = await purge()
  expect(await take()).toEqual([])
  await purge(edge.map((r) => ack(r)))
  const [current] = await take()
  expect(current[0]).not.toBe(page[0])
  expect(current[4]).toBe(row('same', 'two')[1])
  await due(id)
  const [again] = await take([ack(current)])
  expect(again[1]).not.toBe(current[1])
  await take([ack(again)])
  expect(await plan(db, [host])).toEqual([])
})

test('temporary errors back off twice, defer costs no attempt and permanent errors stop immediately', async () => {
  const host = 'retry.test',
    id = await commit(host, '3', [row('bad')], [row('stale')]),
    take = (receipts = []) => readStep(db, host, receipts, 96),
    state = () =>
      q(
        "select attempt,err,next_ts-floor(extract(epoch from clock_timestamp()))::bigint from readback_task where site_id=$1 and path='/stale'",
        [id]
      )
  const first = await take()
  await take(first.map((r) => ack(r, r[2] ? 3 : 6)))
  expect(
    await q(
      'select attempt,err,next_ts from readback_task where site_id=$1 and asset',
      [id]
    )
  ).toEqual([[1, 3, null]])
  expect((await state())[0][0]).toBe(0)
  for (const [i, seconds] of [2, 5, null].entries()) {
    await due(id)
    const [job] = await take()
    await take([ack(job, 2)])
    const [[attempt, err, left]] = await state()
    expect([attempt, err]).toEqual([i + 1, 2])
    if (seconds === null) expect(left).toBeNull()
    else expect([seconds, seconds - 1]).toContain(left)
  }
  expect(await plan(db, [host])).toEqual([])
  await commit(host, '4', [row('bad')], [row('stale', 'newer')])
  expect((await take()).map((r) => r[3])).toEqual(['/stale'])
})

test('journal records committed repeat failures, groups samples and omits credentials and response bodies', async () => {
  const host = 'journal.test',
    id = await commit(
      host,
      '5',
      Array.from({ length: 8 }, (_, i) => row('url ' + i)),
      []
    ),
    lines = []
  using _log = spyOn(console, 'warn').mockImplementation((...parts) =>
    lines.push(parts.join(' '))
  )
  using request = spyOn(globalThis, 'fetch').mockImplementation(
    async () => new Response('secret body', { status: 503 })
  )
  for (let i = 0; i < 3; ++i) {
    await due(id)
    expect(await readbackRun(db, host, cdn)).toEqual([8, 8])
    expect(lines).toHaveLength(i)
  }
  expect(lines[0]).toContain(
    'stage=readback provider=public reason=HTTP_503 attempt=2 retry_at='
  )
  expect(lines[1]).toContain('attempt=3 stopped count=8')
  expect(lines[1].split('/url%20')).toHaveLength(4)
  expect(lines.join(' ')).not.toContain('secret')
  expect(request).toHaveBeenCalledTimes(24)
  expect(submitReason({ code: 'secret', message: 'auth' })).toBe('SUBMIT')
  const key = row('example')
  await commit(host, '6', [], [], [key])
  const origin = await step(db, host, [], 96, false),
    [task] = await step(
      db,
      host,
      origin.map((r) => ack(r)),
      96,
      false
    )
  let job = task
  for (let i = 0; i < 2; ++i) {
    const receipts = [ack(job, 4)]
    await step(db, host, receipts, 0, false)
    await failure(
      db,
      host,
      null,
      receipts,
      new Map([[job[0], 'LimitExceeded.DailyQuota']]),
      [job]
    )
    await q('update purge_task set next_ts=0 where site_id=$1', [id])
    ;[job] = await step(db, host, [], 96, false)
  }
  expect(lines[2]).toContain('stage=submit')
  expect(lines[2]).toContain(
    'reason=LimitExceeded.DailyQuota attempt=2 retry_at='
  )
})

test('a handoff during upload cannot expose an older page or either homepage alias after commit', async () => {
  const host = 'handoff.test',
    id = await commit(host, 'a', [], []),
    pages = (version) => ['p', 'index.html'].map((key) => row(key, version))
  await commit(host, 'b', [], [], pages('previous'))
  await q('update purge_task set stage=2 where site_id=$1', [id])
  const jobs = await step(db, host, [], 96, null),
    hash = 'c'.repeat(64)
  expect(jobs).toHaveLength(3)
  expect(
    await q('select pending_reads from dist_open($1,$2)', [host, hash])
  ).toEqual([[[]]])
  await step(
    db,
    host,
    jobs.map((r) => ack(r)),
    0,
    null
  )
  expect(await readStep(db, host, [], 96)).toHaveLength(3)
  await q("select dist_done($1,$2,$3,'[]','{2}','[]')", [
    id,
    hash,
    JSON.stringify(pages('current'))
  ])
  expect(
    await q('select path from readback_task where site_id=$1', [id])
  ).toEqual([])
  expect(await step(db, host, [], 96, null)).toHaveLength(3)
})
