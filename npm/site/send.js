import { createHash } from 'node:crypto'
import { pgOne, pgQ } from 'lib/db/pg.js'
import { BOOT_KEY } from 'conf/site/_/cache.js'
import { EDGE_CF_SAAS, EDGE_ESA, EDGE_ONE } from 'conf/site/_.js'
import { concurrency, upload } from '../s3/index.js'
import { landingJson } from './file_li.js'
import { diff, manifest } from './batch.js'
import streamNew from './stream.js'
import { BUILD, DB, S3 } from './report.js'

const PROVIDER_SET = new Set([EDGE_CF_SAAS, EDGE_ESA, EDGE_ONE]),
  OPEN = 'select * from dist_open($1,$2,$3,$4,$5)'

export const releaseHash = (endpoints, hash) =>
  createHash('sha3-256')
    .update(JSON.stringify([endpoints, hash]))
    .digest('hex')

const sender = (
  asset,
  root,
  endpoint,
  parallel,
  connect,
  uploaded,
  observer
) => {
  const [phase, , retry, recovered] = observer,
    report = uploaded?.bind(null, asset)
  let put, matches
  return async (row_li, resume, signal) => {
    const reuse = async (key, digest, mime, retrying) => {
      if (!retrying && !resume.has(key)) return false
      if (!(await matches(key, digest, mime))) return false
      recovered?.(asset, key)
      return true
    }
    if (!put) [put, matches] = await connect(endpoint, asset)
    signal.throwIfAborted()
    phase?.(
      S3,
      (resume.size ? '核对并续传' : '上传') +
        (asset ? '资源' : '页面') +
        ' · ' +
        row_li.length +
        ' 个'
    )
    await upload(put, root, row_li, parallel, report, retry, reuse, signal)
    phase?.(S3)
  }
}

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
  if (provider_li.length > 16) throw Error('Too many CDN providers')
  if (provider_li.some((provider) => !PROVIDER_SET.has(provider)))
    throw Error('Unknown CDN')
  const [phase, advance] = observer,
    [asset_map, page_map, lang_li] = output,
    total = asset_map.size + page_map.size
  phase?.(BUILD, '计算清单 · ' + total + ' 个对象')
  const [asset_delta, page_delta, hash, parts] = manifest(output),
    release = releaseHash(endpoints, hash),
    paths = landingJson(lang_li)
  phase?.(BUILD)
  phase?.(DB, '比对版本')
  const state = await pgOne(db, OPEN, [host, release, ...endpoints, BOOT_KEY])
  phase?.(DB)
  if (!state) return 0
  const [draft, asset_id, page_id, live, token, bootstrap, previous] = state
  if (!draft) return null
  try {
    phase?.(DB, '读取线上清单并比对')
    const [asset_rm, page_rm] = await diff(
        db,
        live,
        asset_delta,
        page_delta,
        parts,
        previous
      ),
      [transfer, finish] = streamNew(db, draft, token, phase, advance),
      [cdn, site] = endpoints
    phase?.(DB)
    advance?.(total - asset_delta.size - page_delta.size, undefined, total)
    for (const [asset, root, delta, removed, bucket, endpoint] of [
      [true, asset_map, asset_delta, asset_rm, asset_id, cdn],
      [false, page_map, page_delta, page_rm, page_id, site]
    ]) {
      const write = sender(
          asset,
          root,
          endpoint,
          parallel,
          connect,
          uploaded,
          observer
        ),
        first = !asset && bootstrap && delta.has(BOOT_KEY)
      await transfer(asset, delta, removed, bucket, first, write)
    }
    return await finish(total, provider_li, paths, parts)
  } catch (error) {
    // Only this attempt may release the lease. A lost connection expires on its own.
    await Promise.allSettled([
      pgQ(
        db,
        'update release set lease_ts=0 where id=$1 and ticket=$2 and not active',
        [draft, token]
      )
    ])
    throw error
  }
}
