import { expect, test } from 'bun:test'
import { PGlite } from '@electric-sql/pglite'
import read from '@1-/read'
import { digest } from '../npm/s3/index.js'
import { requestNew } from '../npm/site/origin.js'
import run from '../soft/gc/run.js'
import sqlWrap from './sqlWrap.js'

test('GC claims only retired keys, fences a concurrent publisher and rejects stale receipts', async () => {
  const pg = new PGlite(),
    db = sqlWrap(pg),
    q = (sql, args) => db.unsafe(sql, args).values(),
    hash = digest('text/plain', 'ok'),
    step = (before, ids = []) =>
      q("select * from dist_gc_step('assets',$1,$2,32)", [
        before,
        JSON.stringify(ids)
      ])
  try {
    await pg.exec(await read('npm/site/pg.sql'))
    await pg.exec(`
      insert into site(host) values ('example.test');
      insert into bucket(endpoint) values ('assets'),('pages');
      insert into release(site_id,manifest,active,asset_bucket_id,page_bucket_id,parts,file_count)
        values (1,decode(repeat('00',32),'hex'),true,1,2,repeat('x',8192)::bytea,1),
               (1,decode(repeat('11',32),'hex'),false,1,2,null,0);
      insert into object(bucket_id,key,digest,unused_since_ts)
        select 1,k,decode('${hash}','base64'),10 from unnest(array['live','draft','retired','purging']) k;
      insert into release_file(release_id,object_id,digest,mime,asset)
        select case when key='live' then 1 else 2 end,id,digest,'text/plain',true from object where key in ('live','draft');
      insert into purge_task(site_id,object_id,path,digest,mime,providers)
        select 1,id,'/purging',digest,'text/plain','{1}' from object where key='purging';
      alter sequence gc_task_id_seq restart with 9007199254740993;
    `)
    expect(await step(9)).toEqual([])
    const claimed = await step(10)
    expect(claimed).toEqual([['9007199254740993', 'retired', hash]])
    expect(await step(10)).toEqual([])
    const stage = () =>
      q("select * from dist_stream(2,1,true,$1,'[]','[]',0)", [
        JSON.stringify([['retired', hash, 'text/plain']])
      ])
    await expect(stage()).rejects.toThrow('pending deletion')
    await q('update gc_task set lease_ts=0,next_ts=0')
    const [[current]] = await step(10)
    await expect(step(10, [claimed[0][0]])).rejects.toThrow('Stale GC')
    expect(await step(10, [current])).toEqual([])
    expect(await q('select count(*)::int from object')).toEqual([[3]])
    expect(await q('select count(*)::int from gc_task')).toEqual([[0]])
    expect(await stage()).toHaveLength(1)
  } finally {
    await pg.close()
  }
}, 20000)

test('GC verifies the bytes before deletion and confirms absence before retiring SQL rows', async () => {
  const pg = new PGlite(),
    db = sqlWrap(pg),
    hash = digest('text/plain; charset=utf-8', 'same'),
    key = Buffer.from(hash, 'base64').toString('base64url').slice(0, 12),
    files = new Map([
      [key, 'same'],
      [key + '.md', 'same'],
      ['wrong', 'same'],
      ['ok', 'same'],
      ['changed', 'different'],
      ['locked', 'same'],
      ['pending', 'same']
    ]),
    deletes = [],
    server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req) {
        const key = new URL(req.url).pathname.slice(1)
        if (!files.has(key)) return new Response(null, { status: 404 })
        if (req.method === 'DELETE') {
          deletes.push(key)
          if (key === 'locked') return new Response(null, { status: 403 })
          if (key !== 'pending') files.delete(key)
          return new Response(null, { status: 204 })
        }
        return new Response(req.method === 'HEAD' ? null : files.get(key), {
          headers: {
            'Content-Type': 'text/plain;charset=utf-8',
            'x-bz-info-dist-hash': key.endsWith('.md')
              ? ''
              : encodeURIComponent(hash)
          }
        })
      }
    }),
    endpoint = server.url.origin
  try {
    await pg.exec(await read('npm/site/pg.sql'))
    await pg.query('insert into bucket(endpoint) values ($1)', [endpoint])
    await pg.query(
      "insert into object(bucket_id,key,digest,unused_since_ts) select 1,k,decode($1,'base64'),2 from unnest(array['ok','absent','locked','changed','pending']) k",
      [hash]
    )
    await pg.query(
      "insert into object(bucket_id,key,unused_since_ts) values (1,$1,2),(1,$2,2),(1,'wrong',2)",
      [key, key + '.md']
    )
    expect(
      await run(
        db,
        endpoint,
        requestNew(endpoint, 'us-east-1', ['demo', 'test']),
        2
      )
    ).toEqual([3, 5])
    expect(deletes.sort()).toEqual([key, 'locked', 'ok', 'pending'].sort())
    expect(
      await db.unsafe('select key from object order by key').values()
    ).toEqual(
      [[key + '.md'], ['changed'], ['locked'], ['pending'], ['wrong']].sort()
    )
  } finally {
    server.stop(true)
    await pg.close()
  }
}, 20000)
