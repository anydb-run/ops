import { createHash } from 'node:crypto'
import { pgOne, pgQ } from 'lib/db/pg.js'
import { BOOT_KEY } from 'conf/site/_/cache.js'
import { EDGE_CF_SAAS } from 'conf/site/_.js'
import { concurrency, memoryInventory, upload } from '../s3/index.js'
import { landingJson } from './file_li.js'
import { BUILD, DB, S3 } from './report.js'
import { entryHash, keyHash, snapDecode, snapEncode, snapKey } from './snap.js'

const OPEN = 'select * from dist_open($1,$2)',
  DONE =
    'select dist_done($1,$2,$3::text::jsonb,$4::text::jsonb,$5::text::smallint[],$6::text::jsonb)'

export const manifest = ([asset_map, page_map]) => {
    if (!page_map.has('index.html') || !asset_map.size)
      throw Error('Incomplete build')
    const asset_li = memoryInventory(asset_map),
      page_li = memoryInventory(page_map),
      hash = createHash('sha3-256')
        .update(JSON.stringify([asset_li, page_li]))
        .digest('hex')
    return [asset_li, page_li, hash]
  },
  releaseHash = (endpoints, hash) =>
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
  concurrency(parallel)
  const [phase, advance, retry] = observer,
    [asset_map, page_map, lang_li] = output,
    total = asset_map.size + page_map.size
  phase?.(BUILD, '计算清单 · ' + total + ' 个对象')
  const [asset_li, page_li, hash] = manifest(output),
    release = releaseHash(endpoints, hash),
    paths = landingJson(lang_li),
    lang_set = new Set(lang_li.map((lang) => '/' + lang)),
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
  const [site_id, initial, pending_paths] = state
  if (!site_id) return null
  const [cdn, site] = endpoints,
    [asset_put, asset_get] = await connect(cdn, true)
  phase?.(S3, '读取线上快照')
  const prev_buf = await asset_get(snapKey(host))
  phase?.(S3)
  const asset_upload_li = [],
    page_upload_li = [],
    purge_li = [],
    new_entry_li = [],
    new_key_li = [],
    [entry_set, key_set] = snapDecode(prev_buf)
  let bootstrap = true,
    prev_keys = 0,
    kept_keys = 0
  try {
    prev_keys = key_set.size
    for (const row of asset_li) {
      const [key, digest] = row,
        eh = entryHash(cdn, key, digest),
        kh = keyHash(cdn, key)
      new_entry_li.push(eh)
      new_key_li.push(kh)
      if (key_set.has(kh)) ++kept_keys
      if (!entry_set.has(eh)) asset_upload_li.push(row)
    }
    for (const row of page_li) {
      const [key, digest] = row,
        eh = entryHash(site, key, digest),
        kh = keyHash(site, key)
      new_entry_li.push(eh)
      new_key_li.push(kh)
      if (key_set.has(kh)) ++kept_keys
      if (!entry_set.has(eh)) {
        page_upload_li.push(row)
        if (!initial && (key_set.has(kh) || lang_set.has('/' + key)))
          purge_li.push(row)
      }
    }
    bootstrap = !key_set.has(keyHash(site, BOOT_KEY))
  } finally {
    entry_set.free()
    key_set.free()
  }
  const snap_bytes = snapEncode(new_entry_li, new_key_li),
    planned = asset_upload_li.length + page_upload_li.length,
    removed_count = Math.max(0, prev_keys - kept_keys)
  advance?.(total, planned, total)
  if (asset_upload_li.length) {
    phase?.(S3, '上传资源 · ' + asset_upload_li.length + ' 个')
    await upload(
      asset_put,
      asset_map,
      asset_upload_li,
      parallel,
      uploaded?.bind(null, true),
      retry
    )
    phase?.(S3)
  }
  if (page_upload_li.length) {
    const [page_put] = await connect(site, false),
      boot = page_upload_li.find(([key]) => key === BOOT_KEY),
      home = page_upload_li.find(([key]) => key === 'index.html'),
      normal_li = page_upload_li.filter((row) => row !== boot && row !== home),
      group_li = (
        bootstrap
          ? [boot && [boot], normal_li, home && [home]]
          : [normal_li, home && [home], boot && [boot]]
      ).filter((group) => group?.length)
    for (const group of group_li) {
      phase?.(S3, '上传页面 · ' + group.length + ' 个')
      await upload(
        page_put,
        page_map,
        group,
        parallel,
        uploaded?.bind(null, false),
        retry
      )
      phase?.(S3)
    }
  }
  phase?.(S3, '写入站点快照')
  await asset_put(snapKey(host), snap_bytes, 'application/octet-stream')
  phase?.(S3)
  const pending = Array.isArray(pending_paths)
      ? pending_paths
      : JSON.parse(pending_paths ?? '[]'),
    removed_paths = pending.filter(
      (path) => !page_map.has(path === '/' ? 'index.html' : path.slice(1))
    )
  phase?.(DB, '更新站点摘要与刷新任务')
  await pgQ(db, DONE, [
    site_id,
    release,
    JSON.stringify(purge_li),
    JSON.stringify(removed_paths),
    chain,
    paths
  ])
  phase?.(DB)
  return planned + removed_count
}
