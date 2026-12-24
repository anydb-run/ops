import { expect, test } from 'bun:test'
import { compile, zonePlan } from '../tool/lib/site/cf/shared.js'
import { siteRules } from '../tool/lib/site/cf/rule_li.js'
import { rules } from '../tool/lib/site/eo/rule_li.js'
import { originHost } from '../tool/lib/site/edgeOne.js'
import { bucketName } from 'conf/site/_/base.js'

const site = (name, index = 'index.html') => [
    name,
    ['https://f003.backblazeb2.com/file/' + bucketName(name), index]
  ],
  sites = [
    site('one.example'),
    site('two.example'),
    site('0.assets.example', null)
  ],
  transform = 'http_request_transform',
  headers = 'http_response_headers_transform',
  fixture = async () => {
    const sets = new Map(),
      writes = []
    for (const [host, storage] of sites) {
      for (const [phase, items] of await siteRules(host, storage)) {
        if (!sets.has(phase))
          sets.set(phase, { id: phase, version: '1', rules: [] })
        const { rules } = sets.get(phase)
        for (const item of items)
          rules.push({ ...item, id: String(rules.length) })
      }
    }
    const zone = (path, method, data) => {
      if (!method) return structuredClone(sets.get(path.split('/')[2]))
      expect(method).toBe('PUT')
      const name = path.split('/')[1]
      writes.push(name)
      sets.set(name, {
        id: name,
        version: '2',
        rules: data.rules.map((row, i) => ({ ...row, id: row.id ?? String(i) }))
      })
    }
    return [zone, sets, writes]
  }

test('the shared origin normalizes slashes and reserves only the root for index.html', async () => {
  const phases = await compile(sites),
    [path] = phases.get(transform)
  expect([...phases.values()].map((rows) => rows.length)).toEqual([
    1, 1, 2, 5, 1, 1
  ])
  expect(path.expression).toBe(
    'http.host in {"0.assets.example" "one.example" "two.example"}'
  )
  expect(path.action_parameters.uri.path.expression).toBe(
    'concat("/file/site-", http.host, wildcard_replace(http.request.uri.path, "/", "/index.html"))'
  )
  const [slash] = phases.get('http_request_dynamic_redirect')
  expect(slash.expression).not.toContain('assets')
  expect(slash.expression).toContain('http.request.uri.path ne "/"')
  expect(slash.action_parameters.from_value).toMatchObject({
    status_code: 301,
    preserve_query_string: true
  })
  expect(phases).toEqual(await compile([...sites].reverse()))
})

test('merge in place, preserve unmanaged rules and skip every second write', async () => {
  const [zone, sets, writes] = await fixture(),
    custom = {
      id: 'foreign',
      ref: 'user',
      description: 'foreign',
      action: 'rewrite',
      enabled: true,
      expression: 'false'
    }
  sets.get(headers).rules.unshift(custom)
  const plans = await zonePlan(zone, sites)
  expect(writes).toHaveLength(0)
  for (const write of plans) await write()
  expect(writes).toHaveLength(6)
  expect(sets.get(headers).rules[0]).toEqual(custom)
  expect(await zonePlan(zone, sites)).toEqual([])
})
test('concurrent edits and interleaved external rules block replacement', async () => {
  const [zone, sets, writes] = await fixture(),
    [write] = await zonePlan(zone, sites)
  sets.get(transform).version = 'changed'
  await expect(write()).rejects.toThrow('changed')
  sets.get(headers).rules.splice(1, 0, { ref: 'unrelated' })
  await expect(zonePlan(zone, sites)).rejects.toThrow('Interleaved')
  expect(writes).toHaveLength(0)
})
test('chunk long host lists and isolate distinct origin parameters', async () => {
  const many = Array.from({ length: 240 }, (_, i) =>
      site('very-long-site-name-' + i + '.example')
    ),
    phases = await compile(many)
  expect(phases.get(headers).length).toBeGreaterThan(1)
  for (const rows of phases.values()) {
    expect(new Set(rows.map((r) => r.ref)).size).toBe(rows.length)
    for (const row of rows)
      expect(row.expression.length).toBeLessThanOrEqual(4096)
  }
  const groups = await compile([
    site('a.example'),
    site('b.example', 'start.html')
  ])
  expect(groups.get(transform)).toHaveLength(2)
})
test('EdgeOne uses path-style addressing for dotted site buckets', () => {
  for (const [host, [, index]] of sites) {
    const endpoint =
      'https://s3.eu-central-003.backblazeb2.com/' + bucketName(host)
    expect(originHost(endpoint, host)).toBe(new URL(endpoint).hostname)
    const config = rules(host, !index)
    expect(JSON.stringify(config)).toContain('/' + bucketName(host))
  }
})

test('EdgeOne trims a slash without guessing an extension', () => {
  const [main] = rules('one.example', false).Branches
  const tail = main.SubRules[0].Branches.find(
    (row) => row.Actions[0].Name === 'AccessURLRedirect'
  )
  const redirect = tail.Actions[0].AccessURLRedirectParameters
  expect(redirect.StatusCode).toBe(301)
  expect(redirect.QueryString.Action).toBe('full')
  const { Regex, Value } = redirect.URLPath
  for (const path of ['/zh', '/zh/doc/guide.hix'])
    expect((path + '//').replace(new RegExp(Regex), Value)).toBe(path)
})

test('EdgeOne uses the shared HTTPS entry without rewriting paths twice', () => {
  for (const [host, [, index]] of sites) {
    const [main] = rules(host, !index, 'entry.example.net').Branches
    expect(main.Actions.at(-2).ModifyOriginParameters).toEqual({
      OriginType: 'IPDomain',
      Origin: 'entry.example.net',
      OriginProtocol: 'https',
      HTTPSOriginPort: 443
    })
    expect(main.Actions.at(-1).HostHeaderParameters.ServerName).toBe(host)
    expect(JSON.stringify(main)).not.toContain('UpstreamURLRewrite')
    if (index) expect(JSON.stringify(main)).toContain('AccessURLRedirect')
  }
  expect(() => rules('one.example', false, 'one.example')).toThrow()
})
