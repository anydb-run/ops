import { isDeepStrictEqual } from 'node:util'
import { BOOT_PATH } from 'conf/site/_/cache.js'
import { BUCKET_PREFIX } from 'conf/site/_/base.js'
import sha256Hex from 'lib/crypto/sha256Hex.js'
import cache from 'lib/cloud/cloudflare/cdn/cache.js'
import cfHeader from 'lib/cloud/cloudflare/cdn/header.js'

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
  }

export { phaseRead }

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
      common = '/file/' + BUCKET_PREFIX,
      origin =
        prefix === common + domain
          ? JSON.stringify(common) + ', http.host'
          : JSON.stringify(prefix),
      // The homepage is the sole special key. Other objects use their URL path.
      uri = {
        path: {
          expression:
            index === null && prefix !== common + domain
              ? `concat(${origin}, http.request.uri.path)`
              : `concat(${origin}, wildcard_replace(http.request.uri.path, "/", "/${index ?? 'index.html'}"))`
        },
        query: {
          expression:
            'trim(substring(wildcard_replace(http.request.uri.path, "/", "1"), 0, 1), "/")'
        }
      }
    return [
      [
        'http_request_transform',
        [rule('path', 'B2 路径重写', 'rewrite', { uri })]
      ],
      [
        'http_response_headers_transform',
        [
          rule('headers', '清理源站响应头', 'rewrite', {
            headers: cfHeader()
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
          ),
          ...(index === null
            ? []
            : [
                rule(
                  'boot',
                  '启动脚本不缓存',
                  'set_cache_settings',
                  { cache: false },
                  'raw.http.request.uri.path eq ' + JSON.stringify(BOOT_PATH)
                )
              ])
        ]
      ],
      [
        'http_response_cache_settings',
        cache(rule, index === null, prefix.length)
      ],
      ...(index === null
        ? []
        : [
            [
              'http_request_dynamic_redirect',
              [
                rule(
                  'slash',
                  '去掉路径末尾斜杠',
                  'redirect',
                  {
                    from_value: {
                      status_code: 301,
                      target_url: {
                        expression:
                          'concat("https://", http.host, trim_end(http.request.uri.path, "/"))'
                      },
                      preserve_query_string: true
                    }
                  },
                  'http.request.uri.path ne "/" and ends_with(http.request.uri.path, "/")'
                )
              ]
            ]
          ]),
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
