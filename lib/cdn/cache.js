import {
  HOME,
  METADATA,
  METADATA_PATH_LI,
  PAGE,
  ASSET,
  NOT_FOUND
} from 'conf/site/_/cache.js'

const seconds = (value) => {
    if (!Number.isSafeInteger(value) || value < 0 || value > 31536000)
      throw Error('Invalid cache duration')
    return value
  },
  ttl = (value) => {
    const [edge, browser] = Array.isArray(value) ? value : [value, value]
    return [seconds(edge), seconds(browser)]
  }

// [default TTL, path overrides ([paths, TTL]), status overrides ([code, seconds])]
export default (asset) => [
  ttl(asset ? ASSET : PAGE),
  asset
    ? []
    : [
        [['/'], ttl(HOME)],
        [METADATA_PATH_LI, ttl(METADATA)]
      ],
  [[404, seconds(NOT_FOUND)]]
]
