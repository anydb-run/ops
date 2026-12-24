import pgConnUrl from 'lib/db/pgConnUrl.js'
import { CF_GLOBAL_KEY, CF_TOKEN } from 'conf/cloud/cloudflare/i18n.site.js'
import { describe, expect, test } from 'bun:test'
import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import {
  BUNDLE_BYTES,
  BUNDLE_DIR,
  BUNDLE_ENTRY,
  BUNDLE_FILE_LI,
  BUNDLE_GZIP,
  workerBundle
} from '_/lib/bundle.js'
import { workerSqlConfResolve } from '_/lib/sqlInit.js'
import { SQL_FILE, SQL_STMT_LI, sqlDirScan, sqlSplit } from 'lib/db/sqlScan.js'

describe('sqlSplit', () => {
  test('splits statements while respecting comments, quotes, and dollar-quoted bodies', () => {
    const raw = [
        '-- leading comment; ignored',
        '/* block; comment */',
        "CREATE TABLE t (note TEXT DEFAULT 'a;b''c');",
        'CREATE OR REPLACE FUNCTION f() RETURNS trigger AS $$',
        'BEGIN',
        '  INSERT INTO log VALUES (1);',
        '  RETURN NEW;',
        'END;',
        '$$ LANGUAGE plpgsql;',
        'CREATE OR REPLACE FUNCTION g() RETURNS void AS $fn$',
        'BEGIN PERFORM 1; END;',
        '$fn$ LANGUAGE plpgsql;'
      ].join('\n'),
      stmt_li = sqlSplit(raw)
    expect(stmt_li.length).toBe(3)
    expect(stmt_li[0]).toStartWith('CREATE TABLE t')
    expect(stmt_li[1]).toContain('INSERT INTO log VALUES (1);')
    expect(stmt_li[2]).toContain('$fn$')
  })
})

describe('sqlDirScan', () => {
  test('scans colocated pg.sql files parent-before-child', async () => {
    const file_li = await sqlDirScan(join(import.meta.dirname, '../cf/ops/src'))
    expect(file_li.map((item) => item[SQL_FILE])).toEqual([
      'cert/pg.sql',
      'monitor/pg.sql',
      'cert/cdn/pg.sql',
      'cert/cf/pg.sql'
    ])
    const cdn_sql = file_li
      .find((item) => item[SQL_FILE] === 'cert/cdn/pg.sql')
      [SQL_STMT_LI].join('\n')
    expect(cdn_sql).toContain('trg_cert_cdn_enqueue')
    expect(cdn_sql).toContain('trg_cdn_bind_enqueue')
  })
})

describe('sqlInit helpers', () => {
  test('builds encoded PG URL and resolves hyperdrive conf path', () => {
    expect(
      pgConnUrl({
        host: 'db.example.com',
        port: 5432,
        database: 'ops',
        user: 'u@1',
        password: 'p:w/d'
      })
    ).toBe(
      'postgresql://u%401:p%3Aw%2Fd@db.example.com:5432/ops?sslmode=require'
    )
    expect(workerSqlConfResolve({ hyperdrive: 'cloud/tidb/pg/ops.js' })).toBe(
      'cloud/tidb/pg/ops.js'
    )
    expect(
      workerSqlConfResolve(
        {
          hyperdrive: [
            { binding: 'A', conf: 'cloud/tidb/pg/a.js' },
            { binding: 'OPS', conf: 'cloud/tidb/pg/ops.js' }
          ]
        },
        'OPS'
      )
    ).toBe('cloud/tidb/pg/ops.js')
  })
})

describe('workerBundle', () => {
  test('splits ops worker into lazy minified chunks with tiny entry and node: externals', async () => {
    const worker_dir = join(import.meta.dirname, '../cf/ops'),
      out_dir = '.wrangler.test-dist',
      dist_path = join(worker_dir, out_dir)
    try {
      const res = await workerBundle(worker_dir, 'src/index.js', out_dir),
        file_li = res[BUNDLE_FILE_LI],
        entry_code = await readFile(join(worker_dir, res[BUNDLE_ENTRY]), 'utf8')
      expect(res[BUNDLE_DIR]).toBe(out_dir)
      expect(file_li.length).toBeGreaterThanOrEqual(4)
      expect(Buffer.byteLength(entry_code, 'utf8')).toBeLessThan(1024)
      expect(res[BUNDLE_BYTES]).toBeLessThan(85 * 1024)
      // Account for the lazy certificate inventory and cleanup chunks separately.
      const cleanup =
        /DeleteCertificate|ListCertificates|ListUserCertificateOrder|Certificate cleanup request failed|Incomplete certificate list/
      expect(entry_code).not.toMatch(cleanup)
      let cleanup_bytes = 0
      for (const rel of file_li) {
        const code = await readFile(join(dist_path, rel), 'utf8'),
          ext_li = [...code.matchAll(/from\s*["']([^"']+)["']/g)].map(
            (m) => m[1]
          )
        if (cleanup.test(code)) cleanup_bytes += Bun.gzipSync(code).length
        ext_li.forEach((spec) => {
          expect(
            spec.startsWith('./') ||
              spec.startsWith('node:') ||
              spec.startsWith('cloudflare:')
          ).toBe(true)
        })
        for (const secret of [CF_GLOBAL_KEY, CF_TOKEN])
          if (secret) expect(code.includes(secret)).toBe(false)
        expect(code.includes('CREATE TABLE')).toBe(false)
        expect(code.includes('CREATE TRIGGER')).toBe(false)
      }
      expect(cleanup_bytes).toBeGreaterThan(0)
      expect(cleanup_bytes).toBeLessThan(6 * 1024)
      expect(res[BUNDLE_GZIP] - cleanup_bytes).toBeLessThan(36 * 1024)
    } finally {
      await rm(dist_path, { recursive: true, force: true })
    }
  })
})
