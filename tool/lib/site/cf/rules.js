import { isDeepStrictEqual } from 'node:util'
import sha256Hex from 'lib/crypto/sha256Hex.js'
import { REMOVE_RESPONSE_HEADER_LI } from '../b2.js'

const equal = (row, desired) =>
    Object.keys(desired).every((key) =>
      isDeepStrictEqual(row[key], desired[key])
    ),
  phaseRead = async (zone, phase) => {
    try {
      return await zone('rulesets/phases/' + phase + '/entrypoint')
    } catch (err) {
      if (err.status !== 404 || err.apiCode !== 10003) throw err
    }
  },
  remove = (names) =>
    Object.fromEntries(names.map((name) => [name, { operation: 'remove' }]))

export const phasePlan = async (zone, phase, desired) => {
    const current = await phaseRead(zone, phase),
      rows = current?.rules ?? [],
      planned = []
    for (const item of desired) {
      const [row, duplicate] = rows.filter((r) => r.ref === item.ref)
      if (
        duplicate ||
        (row &&
          (!row.id ||
            (row.description !== item.description &&
              row.description !== 'Managed site: ' + item.ref)))
      )
        throw new Error('Cloudflare rule conflict')
      if (!row || !equal(row, item)) planned.push([row?.id, item])
    }
    if (!planned.length) return
    console.log('Cloudflare ' + phase + ' changes: ' + planned.length)
    return async () => {
      if (!current) {
        await zone('rulesets', 'POST', {
          name: 'Site ' + phase,
          kind: 'zone',
          phase,
          rules: desired
        })
        return
      }
      const prefix = 'rulesets/' + current.id + '/rules'
      for (const [id, item] of planned)
        await zone(id ? prefix + '/' + id : prefix, id ? 'PATCH' : 'POST', item)
    }
  },
  siteRules = async (domain, [base, index]) => {
    const tag = 'ops_' + (await sha256Hex(domain)).slice(0, 16),
      host = 'http.host eq "' + domain + '"',
      prefix = new URL(base).pathname,
      rule = (key, label, action, action_parameters, when = '') => ({
        ref: tag + '_' + key,
        description: domain + ' · ' + label,
        expression: when ? host + ' and ' + when : host,
        action,
        action_parameters,
        enabled: true
      }),
      // Only the root gets a cache-key marker. Other paths start with "/" and trim to "".
      uri = {
        path: {
          expression:
            index === null
              ? `concat("${prefix}", http.request.uri.path)`
              : `concat("${prefix}", wildcard_replace(http.request.uri.path, "/", "/${index}"))`
        },
        query: {
          expression:
            'trim(substring(wildcard_replace(http.request.uri.path, "/", "1"), 0, 1), "/")'
        }
      },
      // Cache response rules see the rewritten path, including the bucket name.
      path = `substring(http.request.uri.path, ${prefix.length})`,
      stable =
        path +
        ' in {"/favicon.ico" "/favicon.svg" "/robots.txt" "/apple-touch-icon.png" "/site.webmanifest" "/manifest.webmanifest"}',
      dotted = path + ' contains "."',
      file = 'http.request.uri.query eq "" and ',
      ttl = (key, label, value, when) =>
        rule(
          'ttl_' + key,
          label,
          'set_cache_control',
          {
            'max-age': { operation: 'set', value, cloudflare_only: false },
            's-maxage': { operation: 'set', value, cloudflare_only: true }
          },
          when + ' and http.response.code in {200 206 304}'
        ),
      headers = REMOVE_RESPONSE_HEADER_LI.filter(
        (key) => key !== 'server' && !key.startsWith('x-amz-')
      )
    return [
      [
        'http_request_transform',
        [rule('path', 'B2 路径重写', 'rewrite', { uri })]
      ],
      [
        'http_response_headers_transform',
        [
          rule('headers', '清理源站响应头', 'rewrite', {
            headers: remove([...headers, 'speculation-rules'])
          })
        ]
      ],
      [
        'http_request_cache_settings',
        [
          rule(
            'cache',
            '静态文件缓存',
            'set_cache_settings',
            { cache: true, browser_ttl: { mode: 'respect_origin' } },
            'http.request.method in {"GET" "HEAD"}'
          )
        ]
      ],
      [
        'http_response_cache_settings',
        [
          ttl('home', '首页 1 分钟', 60, 'http.request.uri.query eq "1"'),
          ttl('stable', '站点图标与元数据 1 天', 86400, file + stable),
          ttl(
            'file',
            '带点路径 5 分钟',
            300,
            file + dotted + ' and not (' + stable + ')'
          ),
          ttl('other', '无点路径 1 年', 31536000, file + 'not (' + dotted + ')')
        ]
      ],
      [
        'http_config_settings',
        [
          rule('config', 'HTTPS 重写与浏览器检查', 'set_config', {
            bic: false,
            email_obfuscation: false,
            automatic_https_rewrites: true
          })
        ]
      ]
    ]
  },
  zoneSettingsSync = async (zone, apply, smart) => {
    const settings = [
      ['settings/shared_dictionary_mode', 'disabled', 'passthrough']
    ]
    if (smart)
      settings.push(
        ['argo/tiered_caching', 'off', 'on'],
        ['cache/tiered_cache_smart_topology_enable', 'off', 'on']
      )
    for (const [path, disabled, enabled] of settings) {
      const { value } = await zone(path)
      if (value === enabled) continue
      if (value !== disabled)
        throw new Error('Unknown Cloudflare setting ' + path)
      console.log('Cloudflare enable ' + path)
      if (!apply) continue
      await zone(path, 'PATCH', { value: enabled })
      if ((await zone(path)).value !== enabled)
        throw new Error('Cloudflare update pending ' + path)
    }
  }
