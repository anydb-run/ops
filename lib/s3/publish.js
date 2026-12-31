import { concurrency } from './index.js'
import manifest from './manifest.js'
import signed from './page.js'
import report, { BUILD } from './report.js'
import transfer from './transfer.js'

const bucket = ([endpoint, region, ...pair]) => {
  const url = URL.parse(endpoint)
  if (
    url?.protocol !== 'https:' ||
    endpoint !== url.origin + url.pathname ||
    endpoint.endsWith('/') ||
    typeof region !== 'string' ||
    !/^[a-z0-9-]+$/.test(region)
  )
    throw Error('Invalid S3 endpoint or region')
  return [endpoint, signed(endpoint, region, pair)]
}

export default async (host, cdn, build, asset, page) => {
  if (!Array.isArray(asset) || !Array.isArray(page))
    throw Error('Configure asset and page buckets in .webc-dist.js')
  const [asset_url, asset_io] = bucket(asset),
    [page_url, page_io] = bucket(page),
    parallel = concurrency(Number(process.env.S3_CONCURRENCY ?? 48))
  if (asset_url === page_url) throw Error('Use separate buckets')
  const [uploaded, finish, observer, close] = report(
      host,
      cdn,
      console.log,
      parallel
    ),
    [phase] = observer
  try {
    const output = await build((label, n) =>
      phase(BUILD, n ? label + ' · ' + n : label)
    )
    phase(BUILD)
    const [changes] = await transfer(
      host,
      output,
      manifest(output),
      [asset_url, page_url],
      parallel,
      (_, is_asset) => (is_asset ? asset_io : page_io),
      uploaded,
      observer
    )
    finish(changes)
  } finally {
    close()
  }
}
