import { REMOVE_RESPONSE_HEADER_LI } from '../site/b2.js'
import { ruleSync, settingSync } from './config.js'

const REMOVE_LI = [
    'x-oss-request-id',
    'x-oss-cdn-auth',
    'x-oss-object-type',
    'x-oss-hash-crc64ecma',
    'x-oss-storage-class',
    'x-oss-server-time',
    'content-md5',
    'er-gateway-network-time',
    'timing-allow-origin',
    'eagleid',
    'via',
    'server'
  ],
  remove = (names) =>
    [...new Set(names)].map((Name) => ({ Name, Operation: 'del' })),
  on = (...key_li) => key_li.map((key) => [key, 'on'])

export const routeSync = (call, site, apply, routine, domain) =>
  ruleSync(call, site, apply, 'RoutineRoute', [
    [
      ['RoutineName', routine],
      ['Bypass', 'off'],
      ['Fallback', 'off']
    ],
    'ops-redirect',
    '(ends_with(http.host, ".' + domain + '"))'
  ])

export default async (call, id, domain, routine, apply, plan) => {
  const site = [['SiteId', id]],
    sync = ruleSync.bind(null, call, site, apply),
    setting = settingSync.bind(null, call, site, apply),
    apex = '(http.host eq "' + domain + '")'

  if (routine) await routeSync(call, site, apply, routine, domain)
  await setting('IPv6', 'Enable', 'on')
  if (plan === 'entranceplan')
    await setting('TieredCache', 'CacheArchitectureMode', 'edge_smart', 'edge')

  await sync('HttpsBasicConfiguration', [
    on('Https', 'Tls13', 'Http2', 'Http3', 'OcspStapling')
  ])
  await sync(
    'HttpsApplicationConfiguration',
    [on('AltSvc')],
    [
      [
        ['HttpsForce', 'on'],
        ['HttpsForceCode', '301']
      ],
      'ops-https',
      apex
    ]
  )
  await sync('CompressionRule', [on('Gzip', 'Brotli', 'Zstd')])
  await sync('HttpResponseHeaderModificationRule', [
    [
      [
        'ResponseHeaderModification',
        remove([...REMOVE_LI, ...REMOVE_RESPONSE_HEADER_LI])
      ]
    ],
    'ops-response-clean',
    'true'
  ])
  await sync(
    'CacheRule',
    [
      [
        ['SortQueryStringForCache', 'on'],
        ['QueryStringMode', 'reserve_all']
      ]
    ],
    [
      [
        ['BypassCache', 'cache_all'],
        ['EdgeCacheMode', 'follow_origin'],
        ['BrowserCacheMode', 'follow_origin'],
        ...on('ServeStale', 'CacheDeceptionArmor')
      ],
      'ops-static',
      apex + ' and (http.request.method in {"GET" "HEAD"})'
    ]
  )
  await sync('ImageTransform', [on('Enable', 'AutoWebp', 'AutoAvif')])
}
