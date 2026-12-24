import { ruleSync } from './config.js'

export default async (call, id, domain, [base, index], apply) => {
  const { hostname, pathname } = new URL(base),
    site = [['SiteId', id]],
    sync = ruleSync.bind(null, call, site, apply),
    apex = '(http.host eq "' + domain + '")',
    rewrite = (type, uri) => [
      ['RewriteUriType', type],
      ['Uri', uri],
      ['RewriteQueryStringType', 'static']
    ]
  await sync('HttpRequestHeaderModificationRule', [
    [
      [
        'RequestHeaderModification',
        [
          'authorization',
          'cookie',
          'x-bz-content-sha1',
          'x-amz-content-sha256'
        ].map((Name) => ({ Name, Operation: 'del' }))
      ]
    ],
    'ops-b2-request',
    apex
  ])
  await sync(
    'RewriteUrlRule',
    [
      rewrite('static', pathname + '/' + index),
      'ops-b2-home',
      apex + ' and (http.request.uri.path eq "/")'
    ],
    [
      rewrite('dynamic', 'concat("' + pathname + '", http.request.uri.path)'),
      'ops-b2-path',
      apex + ' and (http.request.uri.path ne "/")'
    ]
  )
  await sync(
    'OriginRule',
    [
      [
        ['Range', 'on'],
        ['OriginScheme', 'https'],
        ['OriginVerify', 'on']
      ]
    ],
    [
      [
        ['OriginHost', hostname],
        ['OriginSni', hostname]
      ],
      'ops-b2-origin',
      apex
    ]
  )
}
