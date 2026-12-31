import { createHash } from 'node:crypto'
import { pgOne, pgQ } from 'lib/db/pg.js'
import { EDGE_CF_SAAS } from 'conf/site/_.js'
import transfer from '@webc.site/s3/transfer.js'
import manifest from '@webc.site/s3/manifest.js'
import { BUILD, DB } from '@webc.site/s3/report.js'

const OPEN =
    'select site_id,initial,pending_paths,recover,pending_reads from dist_open($1,$2)',
  DONE =
    'select dist_done($1,$2,$3::text::jsonb,$4::text::jsonb,$5::text::smallint[],$6::text::jsonb,$7::text::jsonb,$8::text::bigint[])',
  list = (items) => (Array.isArray(items) ? items : JSON.parse(items))

export const releaseHash = (endpoints, hash) =>
  createHash('sha3-256')
    .update(JSON.stringify([endpoints, hash]))
    .digest('hex')

export default async (
  db,
  host,
  output,
  endpoints,
  parallel,
  provider_li,
  connect,
  uploaded,
  observer = []
) => {
  const [phase] = observer,
    [asset_map, page_map, lang_li] = output,
    total = asset_map.size + page_map.size
  phase?.(BUILD, '计算清单 · ' + total + ' 个对象')
  const inventory = manifest(output),
    [, , hash] = inventory,
    release = releaseHash(endpoints, hash),
    path_li = lang_li.map((lang) => '/' + lang),
    // Cloudflare is the upstream for EdgeOne. Keep independent URL progress.
    chain =
      '{' +
      [...new Set(provider_li)]
        .sort((a, b) => (b === EDGE_CF_SAAS) - (a === EDGE_CF_SAAS) || b - a)
        .join(',') +
      '}'
  phase?.(BUILD)
  phase?.(DB, '比对版本')
  const state = await pgOne(db, OPEN, [host, release])
  phase?.(DB)
  if (!state) return 0
  const [site_id, initial, pending_paths, recover, pending_reads] = state
  if (!site_id) return null
  const [changes, purge_li, reads] = await transfer(
    host,
    output,
    inventory,
    endpoints,
    parallel,
    connect,
    uploaded,
    observer,
    [initial || !provider_li.length, recover]
  )
  const keyOf = (path) => (path === '/' ? 'index.html' : path.slice(1)),
    removed_paths = list(pending_paths).filter(
      (path) => !page_map.has(keyOf(path))
    ),
    cancel = list(pending_reads)
      .filter(([, asset, path]) => {
        const key = keyOf(path)
        return !(asset ? asset_map : page_map).has(key)
      })
      .map(([id]) => id)
  phase?.(DB, '登记刷新和公网回读任务')
  await pgQ(db, DONE, [
    site_id,
    release,
    JSON.stringify(purge_li),
    JSON.stringify(removed_paths),
    chain,
    JSON.stringify(path_li),
    JSON.stringify(reads),
    '{' + cancel.join(',') + '}'
  ])
  phase?.(DB)
  return changes
}
