import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import {
  ACTION_ASSET,
  ACTION_REDIRECT,
  ACTION_STATIC,
  EDGE_CF_SAAS,
  EDGE_ESA,
  EDGE_ONE
} from 'conf/site/_.js'
import { LINE_CN, LINE_DEFAULT } from 'conf/cloud/huawei/dns.js'
import { siteConfig, siteFiles } from '../tool/lib/site/load.js'
import { lineRecords } from '../tool/lib/site/deploy.js'
import { downloadBase } from 'lib/cloud/backblaze/b2/bucket.js'
import makeConfig from '../tool/lib/site/cert.js'

const domain = 'example.org',
  dns = 'cloud/huawei/global/demo.js',
  esa = [EDGE_ESA, 'cloud/aliyun/demo/_.js'],
  cf = [EDGE_CF_SAAS, 'cdn/cloudflare/zone/provider.org.js'],
  endpoint = 'https://s3.eu-example-001.backblazeb2.com/demo',
  action = [ACTION_STATIC, 's3/backblaze/demo.js', endpoint, 'index.html'],
  apex = [
    '@',
    [
      [LINE_CN, esa],
      [LINE_DEFAULT, cf]
    ],
    action
  ],
  wild = ['*', [[LINE_DEFAULT, esa]], [ACTION_REDIRECT, 301, '@']],
  site = siteConfig(domain, [dns, [apex, wild]], true)

test('only site files are scanned and the schema is excluded', async () => {
  const dir = await mkdtemp(tmpdir() + '/ops-scan-')
  try {
    for (const f of [
      '_.js',
      'example.org.js',
      'README.md',
      'a.example.js',
      'nested/old.js'
    ])
      await Bun.write(dir + '/' + f, '')
    expect(siteFiles(dir)).toEqual(['a.example.js', 'example.org.js'])
    await Bun.write(dir + '/helper.js', '')
    expect(() => siteFiles(dir)).toThrow('filename')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('invalid host topology and duplicate lines fail before deployment', () => {
  for (const routes of [
    [apex, apex],
    [wild],
    [['@', [[LINE_CN, esa]], action]],
    [
      [
        '@',
        [
          [LINE_DEFAULT, cf],
          [LINE_DEFAULT, esa]
        ],
        action
      ]
    ],
    [apex, ['*', [[LINE_DEFAULT, cf]], wild[2]]]
  ])
    expect(() => siteConfig(domain, [dns, routes])).toThrow()
  expect(() =>
    siteConfig(domain, ['cloud/huawei/global/../secret.js', [apex]])
  ).toThrow()
  expect(() =>
    siteConfig(domain, [
      dns,
      [
        [
          '@',
          [
            [LINE_CN, esa],
            [LINE_DEFAULT, cf]
          ],
          [...action, 'cdn/static.js']
        ]
      ]
    ])
  ).toThrow('Invalid B2 site')
})

test('DNS plans isolate the two apex lines and skip unready providers', () => {
  const records = [
    [domain, 'CNAME', 'esa.test'],
    ['*.' + domain, 'CNAME', 'wild.test']
  ]
  expect(lineRecords(site[4], records, 'cf.test')).toEqual([
    [domain, 'CNAME', 'esa.test', LINE_CN],
    [domain, 'CNAME', 'cf.test', LINE_DEFAULT],
    ['*.' + domain, 'CNAME', 'wild.test', LINE_DEFAULT]
  ])
  expect(lineRecords(site[4], records)).toHaveLength(2)
  expect(lineRecords(site[4], [])).toHaveLength(0)
})

const certSource = (sites) =>
  makeConfig(sites, async () => ({ ACCOUNT: 'sample', default: ['id', 'key'] }))

test('certificate bindings retain both providers and share one account', async () => {
  const [accounts, bindings, saas] = await certSource([site])
  expect(accounts).toHaveLength(2)
  expect(bindings).toEqual([[domain, 0, 1, true]])
  expect(saas).toEqual([[domain, 'provider.org']])
  expect(JSON.stringify(accounts)).not.toMatch(/backblaze|cloudflare/)
})

test('B2 uses the native download endpoint with a fixed bucket prefix', () => {
  const storage = {
    s3ApiUrl: new URL(endpoint).origin,
    downloadUrl: 'https://f005.backblazeb2.com'
  }
  expect(downloadBase(storage, endpoint)).toBe(
    storage.downloadUrl + '/file/demo'
  )
  expect(() => downloadBase(storage, endpoint.replace('001', '002'))).toThrow()
})

test('flattening only accepts apex lines with an explicit mainland subnet', async () => {
  const lines = [
      [LINE_CN, 'cn.example.net', '219.141.136.0/24'],
      [LINE_DEFAULT, 'fallback.example.net', '']
    ],
    make = (flat) => siteConfig(domain, [dns, [apex, wild]], false, flat)
  expect(await certSource([make(lines)])).toHaveLength(3)
  const { default: flatConfig } = await import('../soft/flat/config.js')
  expect(
    await flatConfig([make(lines)], async () => ({ default: ['id', 'key'] }))
  ).toEqual([
    [
      domain,
      ['id', 'key'],
      [
        [...lines[0], EDGE_ESA],
        [...lines[1], EDGE_CF_SAAS]
      ],
      ['/']
    ]
  ])
  for (const invalid of [
    [lines[0], lines[0]],
    [[LINE_CN, domain, '']],
    [[LINE_CN, 'edge.test', '256.0.0.0/24']],
    [['unknown', 'edge.test', '']]
  ])
    expect(() => make(invalid)).toThrow()
})

test('asset domains use the parent DNS zone and never issue apex certificates', async () => {
  const account = 'cloud/tencent/demo.js',
    route = (name, cname) => [
      name,
      [
        [LINE_DEFAULT, cf],
        [LINE_CN, [EDGE_ONE, account, cname]]
      ],
      [ACTION_ASSET, demoAccount, endpoint, null]
    ],
    demoAccount = 's3/backblaze/demo.js',
    asset = siteConfig(domain, [dns, [route('0', null)]])
  expect(asset[0]).toBe('0.' + domain)
  expect(asset[8]).toBe(domain)
  expect(asset[5]).toEqual([demoAccount, endpoint, null])
  expect(lineRecords(asset[4], [], 'edge.example.net')).toEqual([
    ['0.' + domain, 'CNAME', 'edge.example.net', LINE_DEFAULT]
  ])
  expect(await certSource([site, asset])).toEqual(await certSource([site]))
  const ready = siteConfig(domain, [dns, [route('0', 'cdn.example.net')]])
  expect(lineRecords(ready[4], [], 'edge.example.net')[1]).toEqual([
    '0.' + domain,
    'CNAME',
    'cdn.example.net',
    LINE_CN
  ])
  for (const host of ['@', '*', '0.example', '../x'])
    expect(() => siteConfig(domain, [dns, [route(host, null)]])).toThrow()
  expect(() => siteConfig(domain, [dns, [route('0', '0.' + domain)]])).toThrow()
  expect(() =>
    siteConfig(domain, [dns, [route('0', null)]], false, [
      [LINE_CN, 'edge.example.net', '123.1.2.0/24']
    ])
  ).toThrow()
})

test('a rotated Worker secret resolves a new snapshot and malformed input never falls back', async () => {
  const { default: decode } = await import('../cf/ops/src/config.js')
  const raw = JSON.stringify([await certSource([site]), [], []]),
    first = decode(raw)
  expect(decode(raw)).toBe(first)
  expect(first[0][0][2].map(([, service]) => service)).toEqual(['cdn', 'esa'])
  expect(() => decode('private-invalid-json')).toThrow('Invalid OPS_CONFIG')
  expect(decode(raw.replace('sample', 'rotated'))).not.toBe(first)
})
