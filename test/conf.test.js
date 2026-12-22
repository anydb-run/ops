import { describe, expect, test } from 'bun:test'
import {
  CONF_REL_PATH,
  CONF_VAL_LI,
  confDefaultLoad,
  confLoad,
  confRelPath
} from 'lib/conf.js'

describe('confRelPath', () => {
  test('normalizes shorthand, prefixed, and .js paths', () => {
    for (const name of [
      'demo',
      'demo/',
      'demo/_',
      'cloud/aliyun/demo',
      'conf/cloud/aliyun/demo/_.js',
      './conf/cloud/aliyun/demo'
    ])
      expect(confRelPath('cloud/aliyun', name)).toBe('cloud/aliyun/demo/_.js')
    for (const name of [
      'pg/ops',
      'cloud/tidb/pg/ops',
      'conf/cloud/tidb/pg/ops.js',
      './pg/ops'
    ])
      expect(confRelPath('cloud/tidb', name)).toBe('cloud/tidb/pg/ops.js')
    expect(confRelPath('site', 'example.org')).toBe('site/example.org.js')
    expect(confRelPath('cloud/huawei', 'global/i18n')).toBe(
      'cloud/huawei/global/i18n.js'
    )
    expect(confRelPath('cloud/huawei', 'cloud/huawei/global/i18n.js')).toBe(
      'cloud/huawei/global/i18n.js'
    )
  })
})

describe('confDefaultLoad and confLoad', () => {
  test('loads credential-only account arrays', async () => {
    const hw = await confDefaultLoad('cloud/huawei', 'global/i18n'),
      hw_acct = hw[CONF_VAL_LI],
      [file] = new Bun.Glob('*/_.js').scanSync({
        cwd: import.meta.dirname + '/../conf/cloud/aliyun'
      }),
      ali = await confDefaultLoad('cloud/aliyun', file.split('/')[0]),
      ali_acct = ali[CONF_VAL_LI]
    expect(hw[CONF_REL_PATH]).toBe('cloud/huawei/global/i18n.js')
    expect(hw_acct.length).toBe(2)
    expect(hw_acct[0].length).toBeGreaterThan(0)
    expect(hw_acct[1].length).toBeGreaterThan(0)
    expect(ali[CONF_REL_PATH]).toBe('cloud/aliyun/' + file)
    expect(ali_acct.length).toBe(2)
    expect(ali_acct[0].length).toBeGreaterThan(0)
    expect(ali_acct[1].length).toBeGreaterThan(0)
  })

  test('throws on missing required export', async () => {
    await expect(
      confLoad('cloud/huawei', 'global/i18n', ['MISSING_KEY'])
    ).rejects.toThrow(
      'Missing required config export: cloud/huawei/global/i18n.js:MISSING_KEY'
    )
  })
})
