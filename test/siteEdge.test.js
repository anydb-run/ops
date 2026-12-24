import { siteRequest } from 'lib/cloud/cloudflare/zone.js'
import { expect, test } from 'bun:test'
import {
  phasePlan,
  siteRules,
  zoneSettingsSync
} from '../tool/lib/site/cf/rule_li.js'
import {
  hostnamePlan,
  hostnameCheck
} from 'lib/cloud/cloudflare/saas/hostname.js'
import { challengeChange } from 'lib/cloud/huawei/dnsFetch.js'

const domain = 'example.org',
  entry = 'edge.example.net',
  base = 'https://f003.backblazeb2.com/file/demo',
  fail = () => {
    throw Error('unexpected write')
  }

test('exact host rules isolate the homepage and object cache keys', async () => {
  const rules = new Map(await siteRules(domain, [base, 'start.html']))
  for (const items of rules.values())
    for (const item of items)
      expect(item.expression.split(' and ')[0]).toBe(
        'http.host eq "example.org"'
      )
  const [path] = rules.get('http_request_transform'),
    [out] = rules.get('http_response_headers_transform'),
    [config] = rules.get('http_config_settings')
  expect(path.action_parameters.uri).toEqual({
    path: {
      expression:
        'concat("/file/demo", wildcard_replace(http.request.uri.path, "/", "/start.html"))'
    },
    query: {
      expression:
        'trim(substring(wildcard_replace(http.request.uri.path, "/", "1"), 0, 1), "/")'
    }
  })
  const { headers } = out.action_parameters
  expect(headers['x-bz-file-name']).toEqual({ operation: 'remove' })
  expect(headers['speculation-rules']).toEqual({ operation: 'remove' })
  expect(Object.keys(headers)).not.toContain('server')
  expect(Object.keys(headers).some((key) => key.startsWith('x-amz-'))).toBe(
    false
  )
  expect(config.action_parameters.bic).toBe(false)
  expect(config.expression).toBe('http.host eq "example.org"')
  expect(config.action_parameters.email_obfuscation).toBe(false)
})

test('edge and browser TTLs match and ignore dots in the bucket name', async () => {
  const rules = new Map(await siteRules(domain, [base + '.run', 'index.html'])),
    [cache] = rules.get('http_request_cache_settings'),
    ttl = rules.get('http_response_cache_settings')
  expect(rules.has('http_request_late_transform')).toBe(false)
  expect(rules.get('http_request_transform')).toHaveLength(1)
  expect(cache.action_parameters.browser_ttl.mode).toBe('respect_origin')
  expect(ttl.map((r) => r.action_parameters['max-age'].value)).toEqual([
    60, 86400, 300, 60
  ])
  for (const row of ttl) {
    const params = row.action_parameters
    expect(params['s-maxage']).toEqual({
      ...params['max-age'],
      cloudflare_only: true
    })
    expect(row.expression).toEndWith(
      row.ref.endsWith('_ttl_404')
        ? 'http.response.code eq 404'
        : 'http.response.code in {200 206 304}'
    )
  }
  const [home, stable, page] = ttl.map((r) => r.expression)
  expect(home).toContain('http.request.uri.query eq "1"')
  expect(stable).toContain('"/favicon.ico"')
  expect(stable).toContain('"/robots.txt"')
  expect(page).toContain('not (substring')
  expect(page).toContain(') ne "/B.js"')
  expect(page).not.toContain('raw.http.request.uri.path')
  expect(page).not.toContain('contains "."')
  const assets = new Map(await siteRules(domain, [base, null])).get(
    'http_response_cache_settings'
  )
  expect(assets.map((r) => r.action_parameters['max-age'].value)).toEqual([
    31536000, 60
  ])
  const rows = ttl.map((row, i) => ({ ...row, id: String(i) }))
  expect(
    await phasePlan(
      () => ({ rules: rows }),
      'http_response_cache_settings',
      ttl
    )
  ).toBeUndefined()
})

test('display names describe the site and migrate once without changing rule references', async () => {
  const groups = await siteRules(domain, [base, 'index.html']),
    names = new Set()
  for (const [phase, [item]] of groups) {
    const row = {
        ...item,
        id: 'original',
        description: 'Managed site: ' + item.ref
      },
      zone = (path, method, data) => {
        if (!method) return { id: 'set', rules: [row] }
        expect(method).toBe('PATCH')
        expect(path).toBe('rulesets/set/rules/original')
        expect(data.ref).toBe(row.ref)
        Object.assign(row, data)
      },
      write = await phasePlan(zone, phase, [item])
    await write()
    expect(row.description).toStartWith(domain + ' · ')
    expect(row.description).not.toContain(item.ref)
    names.add(row.description)
    expect(await phasePlan(zone, phase, [item])).toBeUndefined()
  }
  expect(names.size).toBe(groups.length)
})

test('native rule updates leave existing rules and their order intact', async () => {
  const [[phase, [rule]]] = await siteRules(domain, [base, 'index.html']),
    other = { id: '1', description: 'unrelated' },
    rules = [other, { ...rule, expression: 'old', id: '2' }],
    writes = [],
    zone = (path, method, data) => {
      if (!method) return { id: 'group', rules }
      writes.push([path, method])
      Object.assign(rules[1], data)
    }
  const write = await phasePlan(zone, phase, [rule])
  expect(writes).toHaveLength(0)
  await write()
  expect(await phasePlan(zone, phase, [rule])).toBeUndefined()
  expect(writes).toEqual([['rulesets/group/rules/2', 'PATCH']])
  expect(rules[0]).toBe(other)
})

test('shared dictionary passthrough defaults on independently of tiered cache', async () => {
  let value = 'disabled'
  const writes = [],
    zone = (path, method, body) => {
      expect(path).toBe('settings/shared_dictionary_mode')
      if (method) {
        writes.push([method, body])
        value = body.value
      }
      return { value }
    }
  await zoneSettingsSync(zone, false)
  expect(writes).toHaveLength(0)
  await zoneSettingsSync(zone, true)
  await zoneSettingsSync(zone, true)
  expect(writes).toEqual([['PATCH', { value: 'passthrough' }]])
})

test('checks both tiered cache switches and only enables missing settings once', async () => {
  const state = new Map([
      ['settings/shared_dictionary_mode', 'passthrough'],
      ['argo/tiered_caching', 'on'],
      ['cache/tiered_cache_smart_topology_enable', 'off']
    ]),
    writes = [],
    zone = (path, method, data) => {
      if (method) {
        writes.push([method, path])
        state.set(path, data.value)
      }
      return { value: state.get(path) }
    }
  await zoneSettingsSync(zone, false, true)
  expect(writes).toHaveLength(0)
  await zoneSettingsSync(zone, true, true)
  await zoneSettingsSync(zone, true, true)
  expect(writes).toEqual([
    ['PATCH', 'cache/tiered_cache_smart_topology_enable']
  ])
})

test('managed certificates use HTTP and never write Cloudflare ACME TXT records', async () => {
  const rows = [],
    writes = [],
    zone = (path, method, body) => {
      if (path.endsWith('fallback_origin'))
        return { origin: entry, status: 'active' }
      if (method === 'POST') {
        writes.push(body)
        rows.push({
          id: 'host',
          hostname: domain,
          status: 'pending',
          ssl: {
            ...body.ssl,
            status: 'pending_validation',
            validation_records: [
              { txt_name: '_acme-challenge.' + domain, txt_value: 'skip' }
            ]
          }
        })
        return rows[0]
      }
      if (method) fail()
      return path.endsWith('/host') ? rows[0] : rows
    },
    run = async () =>
      (await hostnamePlan([zone, 'example.net', entry], domain))(true)
  expect(await run()).toEqual([entry, 'host'])
  expect(await run()).toEqual([entry, 'host'])
  expect(writes).toEqual([
    { hostname: domain, ssl: { type: 'dv', method: 'http' } }
  ])
  rows[0].status = 'active'
  rows[0].ssl.status = 'active'
  expect(await run()).toEqual([entry])
  await hostnameCheck(zone, 'host')
})

test('Huawei ACME cleanup only removes current order values', () => {
  const initial = { type: 'TXT', records: ['"someone-else"'] },
    values = ['ours', 'ours'],
    [, records] = challengeChange([initial], values, false),
    row = { ...initial, records }
  expect(records).toEqual(['"someone-else"', '"ours"'])
  expect(challengeChange([row], values, false)).toBeUndefined()
  expect(challengeChange([row], values, true)[1]).toEqual(initial.records)
  expect(challengeChange([row], [], true)).toBeUndefined()
  expect(() => challengeChange([{ type: 'CNAME' }], values, false)).toThrow(
    'Ambiguous'
  )
})

test('only explicit access denial retries with the account key', async () => {
  const account = {
      CF_TOKEN: 'scoped',
      CF_MAIL: 'admin@example.org',
      CF_GLOBAL_KEY: 'fake'
    },
    calls = [],
    denied = { accessDenied: true },
    run = siteRequest(account, (auth, ...args) => {
      calls.push([auth, ...args])
      if (auth === account.CF_TOKEN) throw denied
      return 'ok'
    })
  expect(await run('/zones', 'GET')).toBe('ok')
  expect(calls).toEqual([
    ['scoped', '/zones', 'GET'],
    [['admin@example.org', 'fake'], '/zones', 'GET']
  ])
  const quota = { status: 403, apiCode: 1404 },
    noRetry = siteRequest(account, (auth) => {
      if (auth !== account.CF_TOKEN) fail()
      throw quota
    })
  await expect(noRetry('/zones')).rejects.toBe(quota)
})

test('a conflicting fallback origin stops the preflight without writes', async () => {
  const zone = (path, method) => {
    if (method) fail()
    return path.endsWith('fallback_origin')
      ? { origin: 'other.example.net' }
      : []
  }
  await expect(
    hostnamePlan([zone, 'example.net', entry], domain)
  ).rejects.toThrow('Preserving another')
})

test('inactive SaaS stops before provisioning and unrelated errors propagate', async () => {
  for (const apiCode of [1404, 1456, 10000]) {
    const calls = [],
      err = Object.assign(new Error('denied'), { apiCode }),
      zone = (path, method) => {
        calls.push([path, method])
        throw err
      },
      run = hostnamePlan([zone, 'example.net', entry], domain)
    if (apiCode === 10000) await expect(run).rejects.toBe(err)
    else expect(await run).toBeUndefined()
    expect(calls).toEqual([['custom_hostnames?hostname=' + domain, undefined]])
  }
})

test('asset-only origins preserve the object path without a homepage', async () => {
  const rules = new Map(await siteRules('0.' + domain, [base, null])),
    [rule] = rules.get('http_request_transform')
  expect(rule.expression).toBe('http.host eq "0.example.org"')
  expect(rule.action_parameters.uri.path.expression).toBe(
    'concat("/file/demo", http.request.uri.path)'
  )
})
