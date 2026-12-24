import { BOOT_PATH } from 'conf/site/_/cache.js'
import cachePlan from 'lib/cdn/cache.js'

const times = ([edge, browser]) => [
  {
    Name: 'Cache',
    CacheParameters: {
      CustomTime: { Switch: 'on', CacheTime: edge, IgnoreCacheControl: 'on' }
    }
  },
  {
    Name: 'MaxAge',
    MaxAgeParameters: { CacheTime: browser, FollowOrigin: 'off' }
  }
]

export default (asset) => {
  const [base, paths, status] = cachePlan(asset)
  return [
    [
      ...times(base),
      {
        Name: 'StatusCodeCache',
        StatusCodeCacheParameters: {
          StatusCodeCacheParams: status.map(([StatusCode, CacheTime]) => ({
            StatusCode,
            CacheTime
          }))
        }
      }
    ],
    asset
      ? []
      : [
          ...paths.map(([names, pair]) => [names, times(pair)]),
          [
            [BOOT_PATH],
            [
              { Name: 'Cache', CacheParameters: { NoCache: { Switch: 'on' } } },
              { Name: 'MaxAge', MaxAgeParameters: { FollowOrigin: 'on' } }
            ]
          ]
        ]
  ]
}
