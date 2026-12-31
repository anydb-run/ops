import { BOOT_KEY } from './const.js'
import { upload } from './index.js'
import { S3 } from './report.js'
import { entryHash, keyHash, snapDecode, snapEncode, snapKey } from './snap.js'

export default async (
  host,
  output,
  inventory,
  endpoints,
  parallel,
  connect,
  uploaded,
  observer = [],
  state
) => {
  const [phase, advance, retry] = observer,
    [asset_map, page_map, lang_li] = output,
    [asset_li, page_li] = inventory,
    total = asset_map.size + page_map.size,
    lang_set = new Set(lang_li.map((lang) => '/' + lang)),
    [cdn, site] = endpoints,
    [asset_put, asset_get] = await connect(cdn, true)
  phase?.(S3, '读取线上快照')
  const snapshot = snapKey(host),
    prev_buf = await asset_get(snapshot),
    pending = '.dist/pending/' + host,
    [initial, recover] = state ?? [
      true,
      Boolean((await asset_get(pending))?.length)
    ]
  phase?.(S3)
  const asset_upload_li = [],
    page_upload_li = [],
    purge_li = [],
    direct_li = [],
    new_entry_li = [],
    new_key_li = [],
    [entry_set, key_set] = snapDecode(prev_buf)
  let bootstrap = true,
    prev_keys = 0,
    kept_keys = 0
  try {
    prev_keys = key_set.size
    const refresh_all = recover || !key_set.has(keyHash(site, 'index.html')),
      plan = (endpoint, row_li, upload_li, page) => {
        for (const row of row_li) {
          const [key, digest] = row,
            eh = entryHash(endpoint, key, digest),
            kh = keyHash(endpoint, key),
            kept = key_set.has(kh)
          new_entry_li.push(eh)
          new_key_li.push(kh)
          if (kept) ++kept_keys
          if (!(page && recover) && entry_set.has(eh)) continue
          upload_li.push(row)
          if (!page || !state) continue
          if (!initial && (refresh_all || kept || lang_set.has('/' + key)))
            purge_li.push(row)
          else direct_li.push(row)
        }
      }
    plan(cdn, asset_li, asset_upload_li, false)
    plan(site, page_li, page_upload_li, true)
    bootstrap = !key_set.has(keyHash(site, BOOT_KEY))
  } finally {
    entry_set.free()
    key_set.free()
  }
  const planned = asset_upload_li.length + page_upload_li.length,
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
  // Mark mutable writes so that a rollback cannot trust a stale snapshot.
  const type = 'application/octet-stream'
  if (page_upload_li.length) {
    if (!state && !recover) await asset_put(pending, Uint8Array.of(1), type)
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
  if (planned || removed_count || recover) {
    phase?.(S3, '写入站点快照')
    await asset_put(snapshot, snapEncode(new_entry_li, new_key_li), type)
    if (!state && (page_upload_li.length || recover))
      await asset_put(pending, new Uint8Array(), type)
    phase?.(S3)
  }
  // A snapshot may already include assets whose database commit failed.
  return [
    planned + removed_count,
    purge_li,
    [recover ? asset_li : asset_upload_li, direct_li]
  ]
}
