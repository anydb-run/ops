import { BOOT_PATH } from 'conf/site/_/cache.js'
import cachePlan from 'lib/cdn/cache.js'

export default (apex, prefix = '', index = 'index.html') => {
  const [base, paths, status] = cachePlan(false),
    codes = status.map(([code, value]) => code + '=' + value).join(','),
    guard = apex + ' and (http.request.method in {"GET" "HEAD"}) and ',
    match = (names) => {
      // Match either side of the B2 rewrite without widening the host scope.
      const values = prefix
        ? [
            ...names,
            ...names.map((name) => prefix + (name === '/' ? '/' + index : name))
          ]
        : names
      return (
        '(http.request.uri.path in {' +
        values.map((v) => JSON.stringify(v)).join(' ') +
        '})'
      )
    },
    row = (name, [edge, browser], condition) => [
      [
        ['BypassCache', 'cache_all'],
        ['EdgeCacheMode', 'override_origin'],
        ['EdgeCacheTtl', String(edge)],
        ['BrowserCacheMode', 'override_origin'],
        ['BrowserCacheTtl', String(browser)],
        ['EdgeStatusCodeCacheTtl', codes],
        ['ServeStale', 'on'],
        ['CacheDeceptionArmor', 'on']
      ],
      name,
      guard + condition
    ],
    [[root, home], [names, metadata]] = paths,
    root_match = match(root),
    metadata_match = match(names),
    boot = match([BOOT_PATH])
  return [
    [
      [
        ['SortQueryStringForCache', 'on'],
        ['QueryStringMode', 'reserve_all']
      ]
    ],
    row(
      'ops-static',
      base,
      'not (' + root_match + ' or ' + metadata_match + ' or ' + boot + ')'
    ),
    row('ops-home', home, root_match),
    row('ops-metadata', metadata, metadata_match),
    [[['BypassCache', 'bypass_all']], 'ops-boot', guard + boot]
  ]
}
