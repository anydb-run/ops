import { expect, test } from 'bun:test'
import read from '@1-/read'
import { PGlite } from '@electric-sql/pglite'
import send from '../npm/site/send.js'
import sqlWrap from './sqlWrap.js'

test('a rejected first batch leaves no permanent barrier to a corrected release', async () => {
  const pg = new PGlite(),
    db = sqlWrap(pg),
    host = 'draft.test',
    entry = (body) => [Buffer.from(body), 'text/html'],
    asset_map = new Map([['hash', entry('ok')]]),
    page_map = new Map([['index.html', entry('home')]]),
    put_li = [],
    publish = () =>
      send(
        db,
        host,
        [asset_map, page_map, []],
        ['assets', 'pages'],
        1,
        [],
        async () => [async (key) => put_li.push(key)]
      )
  try {
    await pg.exec(await read('npm/site/pg.sql'))
    expect(await publish()).toBe(2)
    asset_map.set('hash', entry('conflict'))
    await expect(publish()).rejects.toThrow('Object conflict')
    asset_map.set('hash', entry('ok'))
    expect(await publish()).toBe(0)
    asset_map.set('hash', entry('conflict'))
    await expect(publish()).rejects.toThrow('Object conflict')
    asset_map.delete('hash')
    asset_map.set('new-hash', entry('corrected'))
    expect(await publish()).toBe(2)
    expect(put_li).toEqual(['hash', 'index.html', 'new-hash'])

    // Once a batch is staged, a failed PUT may already have changed S3.
    page_map.set('index.html', entry('v2'))
    await expect(
      send(
        db,
        host,
        [asset_map, page_map, []],
        ['assets', 'pages'],
        1,
        [],
        async () => [
          () => {
            throw Object.assign(Error('denied'), { code: 'AccessDenied' })
          }
        ]
      )
    ).rejects.toThrow('AccessDenied')
    page_map.set('index.html', entry('v3'))
    await expect(publish()).rejects.toThrow(
      'Resume the incomplete release first'
    )
  } finally {
    await pg.close()
  }
}, 15000)

test('a later asset conflict retires only the abandoned unshared objects', async () => {
  const pg = new PGlite(),
    db = sqlWrap(pg),
    asset = (body) => [Buffer.from(body), 'text/plain'],
    page_map = new Map([['index.html', [Buffer.from('home'), 'text/html']]]),
    publish = (host, file_map) =>
      send(
        db,
        host,
        [file_map, page_map, []],
        ['shared-bucket', host],
        8,
        [],
        async () => [async () => {}]
      ),
    base = new Map([['z', asset('base')]]),
    shared = new Map([['0', asset('shared')]]),
    changed = new Map(shared),
    host = 'delta.test'
  try {
    await pg.exec(await read('npm/site/pg.sql'))
    await publish('second.test', shared)
    await publish(host, base)
    for (let i = 0; i < 1200; ++i) changed.set('x' + i, asset('new'))
    changed.set('z', asset('bad'))
    await expect(publish(host, changed)).rejects.toThrow('Object conflict')
    const draftCount = async () =>
      (
        await pg.query(
          'select count(*)::int as n from release_file f join release r on r.id=f.release_id where not r.active'
        )
      ).rows[0].n
    expect(await draftCount()).toBeGreaterThan(1)
    expect(await publish(host, base)).toBe(0)
    expect(await draftCount()).toBe(0)
    const { rows } = await pg.query(
      "select key,unused_since_ts is null as live from object where key in ('0','x0','z') order by key"
    )
    expect(rows).toEqual([
      { key: '0', live: true },
      { key: 'x0', live: false },
      { key: 'z', live: true }
    ])
  } finally {
    await pg.close()
  }
}, 20000)

test('an expired draft is resumable and stale attempts cannot write or finish it', async () => {
  const pg = new PGlite(),
    db = sqlWrap(pg),
    q = (text, args) => db.unsafe(text, args).values(),
    open = () =>
      q(
        "select draft,assets,token from dist_open('lease.test',repeat('aa',32),'assets','pages','B.js')"
      ),
    next = (draft, bucket, token) =>
      q("select * from dist_stream($1,$2,true,$3,'[]','[]',$4)", [
        draft,
        bucket,
        JSON.stringify([
          ['a', Buffer.alloc(32, 1).toString('base64'), 'text/plain']
        ]),
        token
      ])
  try {
    await pg.exec(await read('npm/site/pg.sql'))
    const [[draft, bucket, first]] = await open()
    await expect(open()).rejects.toThrow('already running')
    const [[, object]] = await next(draft, bucket, first)
    await q('update release set lease_ts=0 where id=$1', [draft])
    const [[same, , second]] = await open()
    expect(same).toBe(draft)
    expect(first).not.toBe(second)
    await expect(next(draft, bucket, first)).rejects.toThrow('Stale release')
    const finish = (token) =>
      q("select dist_finish($1,1,1,$2,'[]',repeat('x',8192)::bytea,'[]',$3)", [
        draft,
        JSON.stringify([object]),
        token
      ])
    await expect(finish(first)).rejects.toThrow()
    await finish(second)
    expect(await open()).toEqual([])
    expect(
      await q('select octet_length(manifest),lease_ts::int from release')
    ).toEqual([[32, 0]])
  } finally {
    await pg.close()
  }
}, 15000)

test('connection loss after a committed stage replays the same batch exactly once', async () => {
  const pg = new PGlite(),
    real = sqlWrap(pg),
    writes = []
  let disconnected = false
  const db = {
    unsafe: (sql, params) => ({
      values: async () => {
        const rows = await real.unsafe(sql, params).values()
        if (!disconnected && sql.includes('dist_stream')) {
          disconnected = true
          throw Object.assign(Error('closed'), {
            code: 'ERR_POSTGRES_CONNECTION_CLOSED'
          })
        }
        return rows
      }
    })
  }
  try {
    await pg.exec(await read('npm/site/pg.sql'))
    const data = [Buffer.from('text'), 'text/plain']
    expect(
      await send(
        db,
        'retry.test',
        [new Map([['key', data]]), new Map([['index.html', data]]), []],
        ['cdn', 'pages'],
        1,
        [],
        async () => [async (key) => writes.push(key), async () => false]
      )
    ).toBe(2)
    expect(writes).toEqual(['key', 'index.html'])
    expect(
      await real.unsafe('select count(*)::int from release_file').values()
    ).toEqual([[2]])
  } finally {
    await pg.close()
  }
}, 15000)
