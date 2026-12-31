import { expect, test } from 'bun:test'
import { redirectCode } from 'lib/cloud/aliyun/esa/redirect.js'
import deploy from 'lib/cloud/tencent/edgeone/redirect.js'
import esaCache from 'lib/cloud/aliyun/esa/cache.js'
import { rules } from '../tool/lib/site/eo/rule_li.js'
import { compile } from '../tool/lib/site/cf/shared.js'
import { bucketName } from 'conf/site/_/base.js'
import { provider } from 'lib/cdn/purge.js'
import { EDGE_ONE, EDGE_CF_SAAS, EDGE_ESA } from 'conf/site/_.js'

test('both edge bundles redirect to the apex and EdgeOne preserves explicit hosts', async () => {
  const Functions = [],
    FunctionRules = [],
    host = 'example.org',
    client = {
      DescribeFunctions: () => ({ Functions, TotalCount: Functions.length }),
      DescribeFunctionRules: () => ({ FunctionRules }),
      CreateFunction: (row) => {
        const created = { ...row, FunctionId: 'demo' }
        Functions.push(created)
        return created
      },
      CreateFunctionRule: (rule) => FunctionRules.push(rule)
    },
    sync = deploy.bind(null, [client, 'zone'], host)
  await sync(false)
  expect(Functions).toHaveLength(0)
  await sync(true, ['www.example.org', 'api.example.org'])
  await sync(true, ['api.example.org', 'www.example.org', 'api.example.org'])
  expect(Functions).toHaveLength(1)
  expect(FunctionRules).toHaveLength(1)
  const { default: esa } = await import(
    'data:text/javascript;base64,' + btoa(await redirectCode(host))
  )
  let handle
  const listen = (type, callback) => {
      expect(type).toBe('fetch')
      handle = callback
    },
    run = new Function('addEventListener', 'fetch', Functions[0].Content),
    edge = (request) =>
      new Promise((respondWith) => handle({ request, respondWith }))
  run(listen, (request) => new Response(request.url))
  for (const suffix of ['/', '//x.test/a%2Fb?q=a%20b&q=2', '/zh/?n=1']) {
    const request = new Request('http://test.sub.example.org:8080' + suffix)
    for (const response of [await esa.fetch(request), await edge(request)]) {
      expect(response.status).toBe(301)
      expect(response.headers.get('location')).toBe(
        'https://example.org' + suffix
      )
    }
  }
  for (const name of ['example.org', 'api.example.org', 'otherexample.org']) {
    const request = new Request('https://' + name + '/foo')
    expect(await (await edge(request)).text()).toBe(request.url)
  }
})

test('404 has its own minute on every CDN, including immutable asset hosts', async () => {
  const site = (name, index) => [
      name,
      ['https://origin.test/file/' + bucketName(name), index]
    ],
    phases = await compile([
      site('example.org', 'index.html'),
      site('cdn.example.org', null)
    ]),
    misses = phases
      .get('http_response_cache_settings')
      .filter(({ expression }) =>
        expression.includes('http.response.code eq 404')
      )
  expect(misses).toHaveLength(1)
  expect(misses[0].expression).toContain('cdn.example.org')
  expect(misses[0].expression).toContain('"example.org"')
  for (const key of ['max-age', 's-maxage'])
    expect(misses[0].action_parameters[key].value).toBe(60)
  for (const asset of [false, true]) {
    const [main] = rules('example.org', asset).Branches
    expect(
      main.Actions.find((r) => r.Name === 'StatusCodeCache')
        .StatusCodeCacheParameters.StatusCodeCacheParams
    ).toEqual([{ StatusCode: 404, CacheTime: 60 }])
    expect(
      main.Actions.find((r) => r.Name === 'MaxAge').MaxAgeParameters.CacheTime
    ).toBe(asset ? 31536000 : 300)
  }
  const [, ...rows] = esaCache('(http.host eq "example.org")', '/file/demo')
  const [bypass, name, match] = rows.pop()
  expect(name).toBe('ops-boot')
  expect(new Map(bypass).get('BypassCache')).toBe('bypass_all')
  expect(match).toContain('"/B.js" "/file/demo/B.js"')
  expect(rows[0][2]).toContain(
    match.slice(match.lastIndexOf('(http.request.uri.path'))
  )
  const [, boot] = phases.get('http_request_cache_settings')
  expect(boot.action_parameters).toEqual({ cache: false })
  expect(boot.expression).toContain('raw.http.request.uri.path eq "/B.js"')
  expect(boot.expression).not.toContain('cdn.example.org')
  const [site_rule] = rules('example.org', false).Branches,
    branch = site_rule.SubRules[0].Branches.find((row) =>
      row.Condition.includes('/B.js')
    )
  expect(branch.Actions[0].CacheParameters.NoCache.Switch).toBe('on')
  expect(branch.Actions[1].MaxAgeParameters.FollowOrigin).toBe('on')
  expect(rows.map(([fields]) => new Map(fields).get('EdgeCacheTtl'))).toEqual([
    '300',
    '60',
    '86400'
  ])
  for (const [fields] of rows)
    expect(new Map(fields).get('EdgeStatusCodeCacheTtl')).toBe('404=60')
})

test('purge adapters translate exact URLs without host-wide purges', async () => {
  const list = ['https://example.org/zh', 'https://example.org/zh/%E4%B8%AD'],
    cf = await provider(EDGE_CF_SAAS),
    eo = await provider(EDGE_ONE),
    esa = await provider(EDGE_ESA)
  const original = globalThis.fetch
  try {
    globalThis.fetch = async (url, init) => {
      expect(url).toEndWith('/zones/zone/purge_cache')
      expect(init.method).toBe('POST')
      return Response.json({ success: true, result: JSON.parse(init.body) })
    }
    const client = cf.open(['zone', 'test'])
    expect(await cf.purge(client, list)).toEqual({ files: list })
    expect(await cf.purgeAll(client)).toEqual({ purge_everything: true })
    expect(cf.quota({ status: 429 })).toBeTrue()
    expect(cf.quota({ status: 403 })).toBeFalse()
    let payload
    globalThis.fetch = async (_, init) => {
      payload = JSON.parse(init.body)
      return Response.json({ Response: { JobId: 'ok' } })
    }
    const edge = eo.open(['zone', 'id', 'key'])
    await eo.purge(edge, list)
    expect(payload).toEqual({
      ZoneId: 'zone',
      Type: 'purge_url',
      Targets: list
    })
    await eo.purgeAll(edge)
    expect(payload).toEqual({
      ZoneId: 'zone',
      Type: 'purge_all',
      Method: 'delete'
    })
    globalThis.fetch = async (url) => {
      const params = new URL(url).searchParams
      payload = [
        params.get('SiteId'),
        params.get('Type'),
        JSON.parse(params.get('Content'))
      ]
      return Response.json({ TaskId: 'ok' })
    }
    const site = esa.open(['site', 'id', 'key'])
    await esa.purge(site, list)
    expect(payload).toEqual(['site', 'file', { Files: list }])
    await esa.purgeAll(site)
    expect(payload).toEqual(['site', 'purgeall', { PurgeAll: true }])
    expect(esa.quota({ code: 'QuotaExceeded' })).toBeTrue()
    expect(esa.quota({ code: 'InvalidParameter' })).toBeFalse()
  } finally {
    globalThis.fetch = original
  }
})

test('EdgeOne only falls back to configured hosts on daily zone quota and rejects partial success', async () => {
  const eo = await provider(EDGE_ONE),
    original = globalThis.fetch,
    calls = [],
    hosts = ['www.test', 'docs.test']
  let code = 'LimitExceeded.DailyQuota',
    partial = false
  try {
    globalThis.fetch = async (_, init) => {
      const body = JSON.parse(init.body)
      calls.push(body)
      return Response.json({
        Response:
          body.Type === 'purge_all'
            ? { Error: { Code: code } }
            : { JobId: 'ok', FailedList: partial ? [hosts[0]] : [] }
      })
    }
    const client = eo.open(['zone', 'id', 'key'])
    expect(await eo.purgeAll(client, hosts)).toBe('purge_host')
    expect(calls).toEqual([
      { ZoneId: 'zone', Type: 'purge_all', Method: 'delete' },
      { ZoneId: 'zone', Type: 'purge_host', Targets: hosts, Method: 'delete' }
    ])
    partial = true
    await expect(eo.purgeAll(client, hosts)).rejects.toThrow(
      'Incomplete EdgeOne'
    )
    code = 'UnauthorizedOperation.NoPermission'
    await expect(eo.purgeAll(client, hosts)).rejects.toMatchObject({ code })
    expect(calls.at(-1).Type).toBe('purge_all')
    expect(calls).toHaveLength(5)
  } finally {
    globalThis.fetch = original
  }
})
