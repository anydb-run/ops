import { expect, test } from 'bun:test'
import { rules } from '../tool/lib/site/eo/rule_li.js'
import { siteRules } from '../tool/lib/site/cf/rule_li.js'
import esaHeader from 'lib/cloud/aliyun/esa/header.js'

const eoActions = (asset) => {
    const {
        Branches: [{ Actions }]
      } = rules('example.org', asset),
      header_li = Actions.filter(({ Name }) => Name === 'ModifyResponseHeader')
    expect(header_li).toHaveLength(1)
    return header_li[0].ModifyResponseHeaderParameters.HeaderActions
  },
  removed = (list) =>
    list.filter(({ Action }) => Action === 'del').map(({ Name }) => Name)

test('EdgeOne cleans both host types without duplicating the asset CORS action', () => {
  const page = eoActions(false),
    asset = eoActions(true)
  expect(asset.length).toBeLessThanOrEqual(30)
  expect(removed(page)).toEqual(removed(asset))
  expect(page.every(({ Action }) => Action === 'del')).toBe(true)
  expect(asset.filter(({ Action }) => Action !== 'del')).toEqual([
    { Action: 'set', Name: 'Access-Control-Allow-Origin', Value: '*' }
  ])
  for (const { Name, Value } of page) {
    expect(Name).toMatch(/^[a-z0-9-]{1,100}$/)
    expect(Value).toBeUndefined()
    expect(Name).not.toStartWith('eo-')
  }
})

test('shared cleanup keeps provider additions and origin types separate', async () => {
  const phases = new Map(
      await siteRules('example.org', [
        'https://example.net/file/site-example.org',
        'index.html'
      ])
    ),
    [rule] = phases.get('http_response_headers_transform'),
    cf = Object.keys(rule.action_parameters.headers),
    eo = removed(eoActions(false)),
    esa = esaHeader().map(({ Name }) => Name)
  for (const list of [cf, eo, esa]) {
    expect(new Set(list).size).toBe(list.length)
    expect(list).toContain('x-bz-file-id')
    expect(list).toContain('nel')
    for (const key of [
      'content-type',
      'cache-control',
      'etag',
      'vary',
      'content-encoding'
    ])
      expect(list).not.toContain(key)
  }
  for (const list of [eo, esa]) {
    expect(list).toContain('x-amz-version-id')
    expect(list).not.toContain('speculation-rules')
  }
  expect(cf).toContain('speculation-rules')
  expect(cf).not.toContain('server')
  expect(cf).not.toContain('x-amz-version-id')
  expect(esa).toContain('x-oss-request-id')
  expect(eo).not.toContain('x-oss-request-id')
})
