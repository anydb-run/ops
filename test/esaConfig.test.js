import { expect, test } from 'bun:test'
import { ruleSync, settingSync } from 'lib/cloud/aliyun/esa/config.js'

const SITE = [['SiteId', 1]],
  cacheSync = (call) =>
    ruleSync(
      call,
      SITE,
      true,
      'CacheRule',
      [
        [
          ['SortQueryStringForCache', 'on'],
          ['QueryStringMode', 'reserve_all']
        ]
      ],
      [[['CacheDeceptionArmor', 'on']], 'static', 'true']
    )

test('one cache listing covers both scopes and only a changed global field is written', async () => {
  const global_row = {
      ConfigId: 3,
      ConfigType: 'global',
      SortQueryStringForCache: 'off',
      QueryStringMode: 'reserve_all'
    },
    named = {
      ConfigId: 7,
      RuleName: 'static',
      RuleEnable: 'on',
      Rule: 'true',
      CacheDeceptionArmor: 'on'
    },
    action_li = [],
    call = (action, param_li) => {
      action_li.push(action)
      if (action === 'ListCacheRules')
        return { TotalCount: 2, Configs: [named, global_row] }
      expect(param_li).toEqual([
        ...SITE,
        ['ConfigId', 3],
        ['SortQueryStringForCache', 'on']
      ])
      Object.assign(global_row, Object.fromEntries(param_li))
    }
  await cacheSync(call)
  await cacheSync(call)
  expect(action_li).toEqual([
    'ListCacheRules',
    'UpdateCacheRule',
    'ListCacheRules'
  ])
})

test('incomplete listings and ambiguous named rules stop the whole cache batch before creation', async () => {
  const row = { ConfigId: 5, RuleName: 'static' }
  for (const [count, row_li] of [
    [2, [row]],
    [2, [row, { ...row, ConfigId: 6 }]],
    [1, [{ RuleName: 'static' }]]
  ]) {
    const action_li = [],
      call = (action) => {
        action_li.push(action)
        return { TotalCount: count, Configs: row_li }
      }
    await expect(cacheSync(call)).rejects.toThrow('CacheRule')
    expect(action_li).toEqual(['ListCacheRules'])
  }
})

test('tiered cache promotion honors preview, leaves regional mode alone and runs once', async () => {
  let mode = 'edge_regional'
  const write_li = [],
    call = (action, param_li) => {
      if (action === 'GetTieredCache') return { CacheArchitectureMode: mode }
      write_li.push(action)
      mode = new Map(param_li).get('CacheArchitectureMode')
    },
    sync = (apply) =>
      settingSync(
        call,
        SITE,
        apply,
        'TieredCache',
        'CacheArchitectureMode',
        'edge_smart',
        'edge'
      )
  await sync(true)
  mode = 'edge'
  await sync(false)
  expect(write_li).toHaveLength(0)
  await sync(true)
  await sync(true)
  expect(write_li).toEqual(['UpdateTieredCache'])
  expect(mode).toBe('edge_smart')
})

test('duplicate targets fail before a batch can create the same rule twice', async () => {
  const action_li = [],
    call = (action) => {
      action_li.push(action)
      return { TotalCount: 0 }
    },
    target = [[['Range', 'on']]]
  await expect(
    ruleSync(call, SITE, true, 'OriginRule', target, target)
  ).rejects.toThrow('Duplicate')
  expect(action_li).toEqual(['ListOriginRules'])
})
