import { expect, test } from 'bun:test'
import { digest, memoryInventory, upload } from '../npm/s3/index.js'
import { PGlite } from '@electric-sql/pglite'
import send from '../npm/site/send.js'
import signed from '../npm/site/page.js'
import report from '../npm/site/report.js'

test('resume interrupted asset, page and homepage batches without duplicate PUTs', async () => {
  const pg = new PGlite(),
    objects = new Map(),
    writes = [],
    reads = [],
    lines = [],
    server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const key = decodeURIComponent(new URL(req.url).pathname)
        if (req.method === 'PUT') {
          writes.push(key)
          const headers = new Headers({
            'content-type': req.headers.get('content-type')
          })
          if (key.startsWith('/pages/'))
            headers.set(
              key.endsWith('zh')
                ? 'x-bz-info-dist-hash'
                : 'x-amz-meta-dist-hash',
              encodeURIComponent(req.headers.get('x-amz-meta-dist-hash'))
            )
          objects.set(key, [await req.text(), headers])
          return new Response(null)
        }
        reads.push(req.method + ' ' + key)
        if (!objects.has(key)) return new Response(null, { status: 404 })
        const [body, headers] = objects.get(key)
        return new Response(req.method === 'HEAD' ? null : body, { headers })
      }
    }),
    q = async (sql, args) =>
      (await pg.query(sql, args, { rowMode: 'array' })).rows,
    db = { unsafe: (sql, args) => ({ values: () => q(sql, args) }) },
    html = [Buffer.from('page'), 'text/html'],
    asset = [Buffer.from('file'), 'text/plain'],
    output = [
      new Map([
        ['a', asset],
        ['b', asset]
      ]),
      new Map([
        ['index.html', html],
        ['zh', html],
        ['中文', html]
      ]),
      ['zh']
    ],
    connect = (name, asset) =>
      signed(
        server.url.origin + '/' + name,
        'us-east-1',
        ['local', 'test'],
        asset
      ),
    run = async (stop) => {
      const [uploaded, finish, observer, close] = report(
        'site.test',
        'cdn.test',
        (line) => lines.push(line)
      )
      try {
        const changed = await send(
          db,
          'site.test',
          output,
          ['assets', 'pages'],
          1,
          [],
          connect,
          (asset, key, ...args) => {
            // Simulate losing the process immediately after PUT and before its SQL receipt.
            if (key === stop) throw Error('interrupted')
            uploaded(asset, key, ...args)
          },
          observer
        )
        finish(changed)
      } finally {
        close()
      }
    }
  try {
    await pg.exec(await Bun.file('npm/site/pg.sql').text())
    await expect(run('a')).rejects.toThrow('interrupted')
    expect(reads).toEqual([])
    expect(writes).toEqual(['/assets/a'])
    await expect(run('zh')).rejects.toThrow('interrupted')
    expect(reads).toEqual(['GET /assets/a', 'GET /assets/b'])
    reads.length = 0
    await expect(run('index.html')).rejects.toThrow('interrupted')
    expect(reads).toEqual([
      'HEAD /pages/zh',
      'HEAD /pages/中文',
      'HEAD /pages/index.html'
    ])
    await run()
    expect(writes).toEqual([
      '/assets/a',
      '/assets/b',
      '/pages/zh',
      '/pages/中文',
      '/pages/index.html'
    ])
    expect(lines.at(-1)).toContain('上传 0 个文件，共 0.00 MB')
    expect(lines.some((l) => l.includes('续传跳过 site.test/index.html'))).toBe(
      true
    )
    reads.length = 0
    await run()
    expect(reads).toEqual([])
    expect(writes.length).toBe(5)
  } finally {
    server.stop(true)
    await pg.close()
  }
}, 20000)

test('resume validates object bodies, MIME and access errors before writing', async () => {
  const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req) {
        const key = new URL(req.url).pathname
        if (key === '/denied') return new Response(null, { status: 403 })
        return new Response(req.method === 'HEAD' ? null : 'file', {
          headers: {
            'Content-Type': key === '/type' ? 'text/html' : 'text/plain'
          }
        })
      }
    }),
    [, matches] = signed(
      server.url.origin,
      'us-east-1',
      ['local', 'test'],
      true
    ),
    [, pageMatches] = signed(server.url.origin, 'us-east-1', ['local', 'test']),
    hash = digest('text/plain', 'file')
  try {
    expect(await pageMatches('page', hash, 'text/plain')).toBe(false)
    expect(await matches('asset', hash, 'text/plain')).toBe(true)
    expect(await matches('type', hash, 'text/plain')).toBe(false)
    expect(
      await matches('asset', digest('text/plain', 'other'), 'text/plain')
    ).toBe(false)
    const files = new Map([['denied', [Buffer.from('file'), 'text/plain']]])
    let puts = 0
    await expect(
      upload(
        () => ++puts,
        files,
        memoryInventory(files),
        1,
        undefined,
        undefined,
        matches
      )
    ).rejects.toThrow('S3 check failed denied AccessDenied')
    expect(puts).toBe(0)
  } finally {
    server.stop(true)
  }
})

test('the signed bootstrap PUT disables browser and shared caches', async () => {
  let control
  const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req) {
        control = req.headers.get('cache-control')
        return new Response(null)
      }
    }),
    [put] = signed(server.url.origin, 'us-east-1', ['local', 'test'])
  try {
    await put('B.js', Buffer.from('start()'), 'text/javascript', 'test')
    expect(control).toBe('no-store')
    await put('other.js', Buffer.from('other()'), 'text/javascript', 'test')
    expect(control).toBeNull()
  } finally {
    server.stop(true)
  }
})
