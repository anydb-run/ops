import { B2_HISTORY_DAYS } from 'conf/site/_/base.js'
import load from '../../tool/lib/site/load.js'
import signed from '@webc.site/s3/page.js'
import { bucketAccess, keyPath, keySave } from './key.js'
import { bucketEnsure, storageOpen } from 'lib/cloud/backblaze/b2/bucket.js'
import { corsEnsure, uploadKey } from 'lib/cloud/backblaze/b2/publish.js'

const prepare = async (source, asset, phase, session_map) => {
  const [account, endpoint] = source,
    { origin, pathname } = new URL(endpoint),
    scope = account + '\n' + origin,
    name = pathname.slice(1),
    file = keyPath(name)
  // Reuse account authorization only within this release and validated region.
  if (!session_map.has(scope)) {
    phase('B2 账号授权')
    const [request] = await storageOpen(source)
    session_map.set(scope, request)
  }
  phase('检查' + (asset ? '资源桶' : '页面桶'))
  const request = session_map.get(scope),
    bucket = await bucketEnsure(request, name, B2_HISTORY_DAYS, true)
  if (asset) {
    phase('检查跨域配置')
    await corsEnsure(request, bucket)
  }
  if (await Bun.file(file).exists()) return
  phase('初始化上传凭据')
  await keySave(file, await uploadKey(request, bucket))
}

export default async (host, cdn, phase) => {
  const site_li = await load(),
    site = site_li.find(([name]) => name === host),
    asset = site_li.find(([name]) => name === cdn)
  if (!site || !asset) throw Error('缺少主站或资源域名配置')
  const [, , , , route_li, site_source] = site,
    [, , , , , asset_source] = asset
  if (!site_source || !asset_source) throw Error('缺少主站或资源桶配置')
  const endpoint_li = [asset_source, site_source].map(
      ([, endpoint]) => endpoint
    ),
    session_map = new Map(),
    provider_set = new Set(),
    connect = async (endpoint, is_asset) => {
      await prepare(
        is_asset ? asset_source : site_source,
        is_asset,
        phase,
        session_map
      )
      phase('加载上传凭据')
      const [region, pair] = await bucketAccess(endpoint)
      return signed(endpoint, region, pair)
    }
  for (const [name, , kind] of route_li)
    if (name === host) provider_set.add(kind)
  return [endpoint_li, [...provider_set], connect]
}
