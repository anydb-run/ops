import { isDeepStrictEqual } from 'node:util'
import { bucketName } from 'conf/site/_/base.js'
import cache from 'lib/cloud/tencent/edgeone/cache.js'
import eoHeader from 'lib/cloud/tencent/edgeone/header.js'

const quote = (s) => "'" + s + "'",
  path = '${http.request.uri.path}',
  rewrite = (Value) => ({
    Name: 'UpstreamURLRewrite',
    UpstreamURLRewriteParameters: { Type: 'Path', Action: 'replace', Value }
  }),
  branch = (Condition, Actions) => ({ Condition, Actions }),
  list = async (client, ZoneId) => {
    const { Rules = [], TotalCount } = await client.DescribeL7AccRules({
      ZoneId
    })
    if (Rules.length !== TotalCount) throw Error('Incomplete EdgeOne rule list')
    return Rules
  }

export const rules = (host, asset, entry) => {
  if (
    entry &&
    (entry === host || !/^[a-z0-9-]+(?:[.][a-z0-9-]+)+$/.test(entry))
  )
    throw Error('Invalid EdgeOne upstream entry')
  const [defaults, paths] = cache(asset),
    prefix = '/' + bucketName(host),
    prepend = {
      Name: 'UpstreamURLRewrite',
      UpstreamURLRewriteParameters: {
        Type: 'Path',
        Action: 'addPrefix',
        Value: prefix
      }
    },
    Actions = [
      {
        Name: 'CacheKey',
        CacheKeyParameters: {
          FullURLCache: 'off',
          QueryString: { Switch: 'off' },
          IgnoreCase: 'off'
        }
      },
      ...defaults,
      eoHeader(asset)
    ],
    main = branch('${http.request.host} in [' + quote(host) + ']', Actions)
  // Keep the public Host and URI. Only the inner CDN maps paths to B2 keys.
  if (entry)
    Actions.push(
      {
        Name: 'ModifyOrigin',
        ModifyOriginParameters: {
          OriginType: 'IPDomain',
          Origin: entry,
          OriginProtocol: 'https',
          HTTPSOriginPort: 443
        }
      },
      {
        Name: 'HostHeader',
        HostHeaderParameters: { Action: 'custom', ServerName: host }
      }
    )
  if (asset && !entry) Actions.push(prepend)
  if (!asset)
    main.SubRules = [
      {
        Branches: [
          ...paths.map(([names, actions]) =>
            branch(path + ' in [' + names.map(quote).join(', ') + ']', [
              ...actions,
              ...(entry
                ? []
                : [
                    names.includes('/')
                      ? rewrite(prefix + '/index.html')
                      : prepend
                  ])
            ])
          ),
          branch(path + " in ['*/']", [
            {
              Name: 'AccessURLRedirect',
              AccessURLRedirectParameters: {
                StatusCode: 301,
                Protocol: 'https',
                HostName: { Action: 'follow' },
                URLPath: {
                  Action: 'regex',
                  Regex: '^/(.*[^/])/+$',
                  Value: '/$1'
                },
                QueryString: { Action: 'full' }
              }
            }
          ]),
          ...(entry ? [] : [branch(path + " in ['/*']", [prepend])])
        ]
      }
    ]
  return { RuleName: 'ops-static-' + host, Status: 'enable', Branches: [main] }
}

export default async (c, ZoneId, host, asset, apply, entry) => {
  const existing = await list(c, ZoneId),
    Rule = rules(host, asset, entry),
    old = existing.find((r) => r.RuleName === Rule.RuleName)
  if (
    old?.Status === Rule.Status &&
    isDeepStrictEqual(old.Branches, Rule.Branches)
  )
    return
  if (!apply) return
  if (old)
    await c.ModifyL7AccRule({ ZoneId, Rule: { ...Rule, RuleId: old.RuleId } })
  else await c.CreateL7AccRules({ ZoneId, Rules: [Rule] })
}
