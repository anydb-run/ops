import cache from './cache.js'
import esaHeader from './header.js'
import { ruleSync, settingSync } from './config.js'

const on = (...key_li) => key_li.map((key) => [key, 'on'])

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

export default async (call, id, domain, routine, apply, plan, source) => {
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
    [['ResponseHeaderModification', esaHeader()]],
    'ops-response-clean',
    'true'
  ])
  await sync(
    'CacheRule',
    ...cache(apex, source ? new URL(source[0]).pathname : '', source?.[1])
  )
  await sync('ImageTransform', [on('Enable', 'AutoWebp', 'AutoAvif')])
}
