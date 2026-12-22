import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import {
  ACTION_REDIRECT,
  ACTION_STATIC,
  EDGE_CF_SAAS,
  EDGE_ESA
} from 'conf/site/_.js'
import { LINE_CN, LINE_DEFAULT } from 'conf/cloud/huawei/dns.js'
import { siteConfig, siteFiles } from '../tool/lib/site/load.js'
import { lineRecords } from '../tool/lib/site/deploy.js'
import { downloadBase } from '../tool/lib/site/b2.js'
import { certSource } from '../tool/lib/site/cert.js'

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

test('certificate bindings retain CDN and deduplicate repeated account paths', () => {
  const code = certSource([site])
  expect(code.match(/from 'conf\/cloud\/aliyun\/demo\/_\.js'/g)).toHaveLength(1)
  expect(code).toContain(
    'cdnAliyun(ACCOUNT_1, MAIL_1), esaAliyun(ACCOUNT_1, MAIL_1)'
  )
  expect(code).not.toContain('backblaze')
  expect(code).not.toContain('cloudflare')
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
