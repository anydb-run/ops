import { BOOT_PATH } from 'conf/site/_/cache.js'
import cachePlan from 'lib/cdn/cache.js'

const success = 'http.response.code in {200 206 304}',
  control = ([edge, browser]) => ({
    'max-age': { operation: 'set', value: browser, cloudflare_only: false },
    's-maxage': { operation: 'set', value: edge, cloudflare_only: true }
  })

export default (rule, asset, prefix_length) => {
  const [base, paths, status] = cachePlan(asset),
    ttl = (key, label, pair, when) =>
      rule('ttl_' + key, label, 'set_cache_control', control(pair), when),
    rows = []
  if (asset) rows.push(ttl('other', '哈希资源', base, success))
  else {
    // Response rules see the rewritten path. Only the root has a query marker.
    const [[, home], [names, metadata]] = paths,
      path = 'substring(http.request.uri.path, ' + prefix_length + ')',
      stable =
        path + ' in {' + names.map((v) => JSON.stringify(v)).join(' ') + '}',
      file = 'http.request.uri.query eq "" and '
    rows.push(
      ttl('home', '首页', home, 'http.request.uri.query eq "1" and ' + success),
      ttl(
        'stable',
        '站点图标与元数据',
        metadata,
        file + stable + ' and ' + success
      ),
      ttl(
        'file',
        '页面与可变文件',
        base,
        file +
          'not (' +
          stable +
          ') and ' +
          path +
          ' ne ' +
          JSON.stringify(BOOT_PATH) +
          ' and ' +
          success
      )
    )
  }
  for (const [code, seconds] of status)
    rows.push(
      ttl(
        String(code),
        '状态码 ' + code,
        [seconds, seconds],
        'http.response.code eq ' + code
      )
    )
  return rows
}
