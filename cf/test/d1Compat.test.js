import { describe, expect, test } from 'bun:test'
import { pgE, pgOne, pgOne0, pgQ, pgTag, pgTx } from 'lib/db/pg.js'
import {
  anydbBundleLoad,
  anydbManifestBuild,
  anydbWorkerDeploy
} from '_/lib/anydbDeploy.js'
import {
  BUNDLE_BYTES,
  BUNDLE_DIR,
  BUNDLE_ENTRY,
  BUNDLE_FILE_LI,
  workerBundle
} from '_/lib/bundle.js'
import { pgRunner } from '_/lib/db/pg.js'
import opsWrangler from '../ops/wrangler.js'

const mockD1Create = () => {
  const log_li = [],
    row_li = [
      { id: 1, name: 'example.com' },
      { id: 2, name: 'sub.example.com' }
    ],
    makeDb = (tx_tag = '') => ({
      prepare: (sql) => ({
        bind: (...param_li) => ({
          raw: async () => {
            log_li.push({ op: 'raw', tx_tag, sql, param_li })
            return row_li.map((r) => [r.id, r.name])
          },
          all: async () => {
            log_li.push({ op: 'all', tx_tag, sql, param_li })
            return { results: row_li }
          }
        }),
        raw: async () => {
          log_li.push({ op: 'raw', tx_tag, sql, param_li: [] })
          return row_li.map((r) => [r.id, r.name])
        },
        all: async () => {
          log_li.push({ op: 'all', tx_tag, sql, param_li: [] })
          return { results: row_li }
        }
      }),
      begin: async (fn) => {
        log_li.push({ op: 'begin' })
        return await fn(makeDb('tx'))
      }
    })
  return { db: makeDb(), log_li }
}

describe('ops/cf D1-style in-process SQL binding compatibility', () => {
  test('pgRunner adapts env.OPS D1 binding for pgQ/pgOne/pgOne0/pgE/pgTx/pgTag', async () => {
    const { db, log_li } = mockD1Create(),
      OPS = pgRunner(async () => ({ env: { OPS: db }, waitUntil: null }), 'OPS')

    const res = await OPS(async (sql) => {
      const all = await pgQ(
          sql,
          'SELECT id, name FROM cert.domain WHERE id > $1',
          [0]
        ),
        one = await pgOne(
          sql,
          'SELECT id, name FROM cert.domain WHERE id = $1',
          [1]
        ),
        id0 = await pgOne0(
          sql,
          'SELECT id, name FROM cert.domain WHERE id = $1',
          [1]
        ),
        tag_q = pgTag(sql),
        tagged =
          await tag_q`SELECT id, name FROM cert.domain WHERE name = ${'example.com'}`
      await pgE(sql, 'UPDATE cert.domain SET name = $1 WHERE id = $2', [
        'a.example.com',
        1
      ])
      await pgTx(sql, async (tx) => {
        await pgE(tx, 'DELETE FROM cert.cert_job WHERE domain_id = $1', [1])
      })
      return { all, one, id0, tagged }
    })

    expect(res.all).toEqual([
      [1, 'example.com'],
      [2, 'sub.example.com']
    ])
    expect(res.one).toEqual([1, 'example.com'])
    expect(res.id0).toBe(1)
    expect(res.tagged).toEqual([
      [1, 'example.com'],
      [2, 'sub.example.com']
    ])
    expect(log_li.some((e) => e.op === 'begin')).toBe(true)
    expect(log_li.some((e) => e.tx_tag === 'tx')).toBe(true)
    expect(
      log_li.find((e) => e.sql?.includes('WHERE name = $1'))?.param_li
    ).toEqual(['example.com'])
  })

  test('anydbManifestBuild converts wrangler.js into D1-style manifest without Hyperdrive', () => {
    const entry_bytes = new TextEncoder().encode('export default {}'),
      chunk_bytes = new TextEncoder().encode('export const x = 1'),
      chunk_map = new Map([
        ['index.js', entry_bytes],
        ['chunk-a.js', chunk_bytes]
      ]),
      bundled = []
    bundled[BUNDLE_ENTRY] = '.wrangler.dist/index.js'
    bundled[BUNDLE_DIR] = '.wrangler.dist'
    bundled[BUNDLE_FILE_LI] = ['index.js', 'chunk-a.js']

    const manifest = anydbManifestBuild(
      'ops',
      opsWrangler,
      bundled,
      chunk_map,
      7
    )
    expect(manifest.schema_ver).toBe(1)
    expect(manifest.tenant_id).toBe(7)
    expect(manifest.name).toBe('ops')
    expect(manifest.entry).toBe('index.js')
    expect(manifest.chunk_li.length).toBe(2)
    expect(manifest.chunk_li.every((chunk) => chunk.kind === 'esm')).toBe(true)
    expect(manifest.binding_li).toEqual([
      { binding: 'OPS', db_name: 'ops-pg', read_only: false }
    ])
    expect(manifest.bucket_li).toEqual([])
    expect(manifest.cron_li).toEqual(['* * * * *'])
    expect(manifest.compat_date).toBe('2026-12-21')
    expect(manifest.compat_flag_li).toEqual(['nodejs_compat'])
  })

  test('anydbWorkerDeploy posts manifest and base64 chunks to endpoint with bearer auth', async () => {
    let seen_url = '',
      seen_headers = null,
      seen_body = null
    const chunk_map = new Map([['index.js', new TextEncoder().encode('ok')]]),
      manifest = {
        schema_ver: 1,
        tenant_id: 7,
        name: 'ops',
        entry: 'index.js',
        chunk_li: [{ path: 'index.js', size: 2, crc32: '00000000' }],
        binding_li: [{ binding: 'OPS', db_name: 'ops', read_only: false }],
        cron_li: ['* * * * *'],
        etag: ''
      },
      out = await anydbWorkerDeploy({
        endpoint: 'https://deploy.example.test/',
        token: 'tok-test',
        manifest,
        chunk_map,
        fetchImpl: async (url, init) => {
          seen_url = url
          seen_headers = init.headers
          seen_body = JSON.parse(init.body)
          return new Response(JSON.stringify({ ok: true, etag: 'deadbeef' }), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          })
        }
      })

    expect(seen_url).toBe('https://deploy.example.test/api/v1/worker/deploy')
    expect(seen_headers.authorization).toBe('Bearer tok-test')
    expect(seen_body.chunk_li).toEqual([{ path: 'index.js', data_b64: 'b2s=' }])
    expect(out.etag).toBe('deadbeef')

    let called = false
    await expect(
      anydbWorkerDeploy({
        endpoint: 'https://deploy.example.test/',
        token: '',
        manifest,
        chunk_map,
        fetchImpl: async () => {
          called = true
          return new Response('{}')
        }
      })
    ).rejects.toThrow('anonymous deploy is disabled')
    expect(called).toBe(false)
  })

  test('wrangler-style worker bundle resolves @anydb.run/pg and emits chunks', async () => {
    const worker_dir = new URL('../ops', import.meta.url).pathname,
      bundled = await workerBundle(
        worker_dir,
        'src/index.js',
        '.wrangler.testdist'
      ),
      chunk_map = await anydbBundleLoad(worker_dir, bundled),
      manifest = anydbManifestBuild('ops', opsWrangler, bundled, chunk_map, 7)
    try {
      const code = [...chunk_map.values()]
        .map((bytes) => new TextDecoder().decode(bytes))
        .join('\n')
      expect(code).toContain('cloudflare:sockets')
      expect(code).not.toContain('node:net')
      expect(code).not.toContain('node:tls')
      expect(bundled[BUNDLE_BYTES]).toBeGreaterThan(0)
      expect(bundled[BUNDLE_FILE_LI].length).toBeGreaterThan(0)
      expect(manifest.chunk_li.length).toBe(bundled[BUNDLE_FILE_LI].length)
    } finally {
      await Bun.$`rm -rf ${worker_dir}/.wrangler.testdist`
    }
  })
})
