import { describe, expect, test } from 'bun:test'

describe('tree-shaking ops worker split bundle', () => {
  test('excludes unused cloud DNS, record migration, DDL, dbInfo, and DB helpers across all chunks', async () => {
    const res = await Bun.build({
        entrypoints: ['cf/ops/src/index.js'],
        target: 'browser',
        splitting: true,
        external: [
          'cloudflare:workers',
          'cloudflare:sockets',
          'node:*',
          'postgres'
        ],
        minify: false
      }),
      chunk_text_li = await Promise.all(res.outputs.map((out) => out.text())),
      code = chunk_text_li.join('\n'),
      shaken_li = [
        'aliyunDnsChallenge',
        'aliDnsRecordLi',
        'aliyunRecordGroup',
        'valueFormat',
        'nsLiSame',
        'pgOne0',
        'pgTag',
        'hostCacheReset',
        'domainCacheReset',
        'CREATE TABLE',
        'CREATE TRIGGER',
        'dbInfo'
      ]
    expect(res.success).toBe(true)
    expect(res.outputs.length).toBeGreaterThanOrEqual(4)
    shaken_li.forEach((sym) => {
      expect(code.includes(sym)).toBe(false)
    })
  })
})
