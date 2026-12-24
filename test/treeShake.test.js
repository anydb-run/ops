import { describe, expect, test } from 'bun:test'
import { workerBuild } from '_/lib/bundle.js'

describe('tree-shaking ops worker split bundle', () => {
  test('excludes unused cloud DNS, record migration, DDL, dbInfo, and DB helpers across all chunks', async () => {
    const res = await workerBuild('cf/ops/src/index.js', undefined, false),
      chunk_text_li = await Promise.all(res.outputs.map((out) => out.text())),
      code = chunk_text_li.join('\n'),
      inputs = Object.keys(res.metafile.inputs),
      shaken_li = [
        'node:net',
        'node:tls',
        'aliyunDnsChallenge',
        'aliDnsRecordLi',
        'aliyunRecordGroup',
        'valueFormat',
        'nsLiSame',
        'pgOne0',
        'pgTag',
        'hostCacheReset',
        'domainCacheReset',
        'SELECT * FROM cert.domain_sync(',
        'SELECT * FROM cert.cf_bind(',
        'SELECT cert.acme_claim(',
        'SELECT cert.dns_batch(',
        'FROM cert.cdn_claim(',
        'SELECT cert.challenge_enqueue(',
        'SELECT * FROM monitor.host_sync(',
        'CREATE TABLE',
        'CREATE TRIGGER',
        'dbInfo'
      ]
    expect(res.success).toBe(true)
    expect(
      inputs.filter(
        (path) =>
          /(^|\/)conf\//.test(path) &&
          !path.endsWith('conf/cloud/huawei/dns.js')
      )
    ).toEqual([])
    expect(inputs.some((path) => path.endsWith('/envWorkerd.js'))).toBe(true)
    expect(inputs.some((path) => path.endsWith('/sockCf.js'))).toBe(true)
    expect(inputs.some((path) => /\/(envLocal|sockNode)\.js$/.test(path))).toBe(
      false
    )
    expect(res.outputs.length).toBeGreaterThanOrEqual(4)
    shaken_li.forEach((sym) => {
      expect(code.includes(sym)).toBe(false)
    })
  })
})
