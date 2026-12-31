import { expect, test } from 'bun:test'
import { derToPem } from 'lib/acme/b64.js'
import { certFingerprint } from 'lib/acme/x509.js'
import certSync from 'lib/cloud/aliyun/esa/sync.js'
import { dnsSync } from 'lib/cloud/huawei/dns/record.js'
import optimize from 'lib/cloud/aliyun/esa/optimize.js'

const DOMAIN = 'example.org',
  WILD = '*.' + DOMAIN,
  TXT = '_esaauth.' + DOMAIN,
  TARGET = 'edge.example.net',
  CNAME_LI = [
    [DOMAIN, 'CNAME', TARGET],
    [WILD, 'CNAME', TARGET]
  ],
  dnsMock = (row_li, write_li) => async (method, path, body) => {
    if (method === 'GET') return { recordsets: row_li }
    const row = {
      ...body,
      id: path.slice(1) || String(row_li.length + 1),
      status: 'ACTIVE'
    }
    write_li.push([method, row])
    if (method === 'POST') row_li.push(row)
    else row_li[row_li.findIndex((item) => item.id === row.id)] = row
  }

test('DNS previews both names, merges verification TXT, and reuses managed record IDs', async () => {
  const row_li = [
      {
        id: 'a',
        name: DOMAIN + '.',
        type: 'CNAME',
        records: ['old.example.net.'],
        ttl: 600,
        description: 'ops-esa',
        status: 'ACTIVE'
      },
      {
        id: 'b',
        name: TXT + '.',
        type: 'TXT',
        records: ['"keep"'],
        ttl: 120,
        status: 'ACTIVE'
      },
      { name: DOMAIN + '.', type: 'NS', default: true }
    ],
    write_li = [],
    req = dnsMock(row_li, write_li),
    desired_li = [[TXT, 'TXT', 'verify_test'], ...CNAME_LI]
  expect(await dnsSync(req, desired_li, false)).toBe(3)
  expect(write_li).toHaveLength(0)
  await dnsSync(req, desired_li, true)
  expect(row_li[1].records).toEqual(['"keep"', '"verify_test"'])
  expect(row_li[0].ttl).toBe(600)
  expect(row_li[0].id).toBe('a')
  expect(await dnsSync(req, desired_li, true)).toBe(0)
  expect(write_li).toHaveLength(3)
})

test('DNS rejects conflicts on the second name before writing the first', async () => {
  for (const type of ['A', 'CNAME']) {
    const write_li = [],
      req = dnsMock(
        [
          {
            name: WILD + '.',
            id: '1',
            type,
            status: 'ACTIVE',
            records: ['existing.example.net.']
          }
        ],
        write_li
      )
    await expect(dnsSync(req, CNAME_LI, true)).rejects.toThrow()
    expect(write_li).toHaveLength(0)
  }
})

test('ESA certificate renewal skips identical fingerprints and reuses the managed ID', async () => {
  const crt = derToPem(Uint8Array.of(1, 2, 3), 'CERTIFICATE'),
    row_li = [{ Name: 'manual', Id: 'unrelated', Type: 'upload' }],
    write_li = [],
    call = async (action, param_li, method) => {
      if (action === 'ListSites')
        return {
          TotalCount: 1,
          Sites: [
            {
              SiteId: 1,
              SiteName: DOMAIN,
              AccessType: 'CNAME',
              Status: 'active'
            }
          ]
        }
      if (action === 'ListCertificates')
        return { TotalCount: row_li.length, Result: row_li }
      expect(method).toBe('FORM')
      const p = Object.fromEntries(param_li)
      write_li.push([action, p.Id])
      row_li[1] = {
        Name: p.Name,
        Type: p.Type,
        Id: 'managed',
        Status: 'OK',
        FingerprintSha256: (await certFingerprint(p.Certificate)).toUpperCase()
      }
    }
  await certSync(call, DOMAIN, crt, 'dummy')
  await certSync(call, DOMAIN, crt, 'dummy')
  await certSync(
    call,
    DOMAIN,
    derToPem(Uint8Array.of(4), 'CERTIFICATE'),
    'dummy'
  )
  expect(write_li).toEqual([
    ['SetCertificate', undefined],
    ['SetCertificate', 'managed']
  ])
})

test('optimization keeps HTTP/3 and skips all writes on replay', async () => {
  const basic = { ConfigType: 'global', ConfigId: 42, Http3: 'on' },
    config = new Map([['ListHttpsBasicConfigurations', [basic]]]),
    read_li = [],
    write_li = [],
    call = async (action, param_li, method) => {
      if (action === 'GetIPv6') return { Enable: 'on' }
      if (action === 'GetTieredCache')
        return { CacheArchitectureMode: 'edge_smart' }
      if (action.startsWith('List')) {
        read_li.push(action)
        const list = config.get(action) ?? []
        return { TotalCount: list.length, Configs: list }
      }
      expect(method).toBe('POST')
      const p = Object.fromEntries(param_li),
        key =
          action === 'CreateRoutineRoute'
            ? 'ListSiteRoutes'
            : 'List' + action.slice(6) + 's'
      write_li.push(action)
      if (p.ResponseHeaderModification)
        p.ResponseHeaderModification = JSON.parse(p.ResponseHeaderModification)
      if (action === 'UpdateHttpResponseHeaderModificationRule') {
        Object.assign(
          config.get(key).find((row) => row.ConfigId === p.ConfigId),
          p
        )
      } else if (action === 'UpdateHttpsBasicConfiguration') {
        expect(p.Http3).toBeUndefined()
        Object.assign(basic, p)
      } else {
        const list = config.get(key) ?? []
        list.push({
          ...p,
          ConfigId: write_li.length,
          ConfigType: p.RuleName ? 'rule' : 'global'
        })
        config.set(key, list)
      }
    },
    sync = (apply) =>
      optimize(call, 1, DOMAIN, 'redirect', apply, 'entranceplan')
  await sync(false)
  expect(write_li).toHaveLength(0)
  await sync(true)
  expect(basic.Http2).toBe('on')
  expect(config.get('ListSiteRoutes')).toMatchObject([
    {
      RouteEnable: 'on',
      RoutineName: 'redirect',
      Rule: '(ends_with(http.host, ".' + DOMAIN + '"))'
    }
  ])
  const first = write_li.length,
    [global, rule] = config.get('ListCacheRules'),
    [image] = config.get('ListImageTransforms'),
    [headers] = config.get('ListHttpResponseHeaderModificationRules'),
    remove_li = headers.ResponseHeaderModification
  expect(headers).toMatchObject({
    RuleName: 'ops-response-clean',
    RuleEnable: 'on',
    Rule: 'true'
  })
  expect(remove_li.every(({ Operation }) => Operation === 'del')).toBe(true)
  const name_li = remove_li.map(({ Name }) => Name)
  expect(name_li).toContain('x-oss-request-id')
  expect(name_li).toContain('server')
  for (const name of [
    'alt-svc',
    'cache-control',
    'etag',
    'vary',
    'location',
    'set-cookie',
    'content-encoding'
  ])
    expect(name_li).not.toContain(name)
  remove_li.reverse()
  remove_li[0].Name = remove_li[0].Name.toUpperCase()
  expect(global).toMatchObject({
    ConfigType: 'global',
    SortQueryStringForCache: 'on',
    QueryStringMode: 'reserve_all'
  })
  expect(rule).toMatchObject({
    RuleName: 'ops-static',
    CacheDeceptionArmor: 'on',
    ServeStale: 'on',
    EdgeCacheMode: 'override_origin',
    BrowserCacheMode: 'override_origin',
    EdgeCacheTtl: '300',
    BrowserCacheTtl: '300',
    EdgeStatusCodeCacheTtl: '404=60'
  })
  expect(image).toMatchObject({ Enable: 'on', AutoAvif: 'on', AutoWebp: 'on' })
  expect(write_li).not.toContain('UpdateTieredCache')
  read_li.length = 0
  await sync(true)
  expect(new Set(read_li).size).toBe(read_li.length)
  expect(write_li).toHaveLength(first)
  remove_li[0].Operation = 'set'
  await sync(true)
  await sync(true)
  expect(write_li.slice(first)).toEqual([
    'UpdateHttpResponseHeaderModificationRule'
  ])
})
