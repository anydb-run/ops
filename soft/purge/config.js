import { configLoad } from 'lib/conf.js'
import { EDGE_CF_SAAS, EDGE_ESA, EDGE_ONE } from 'conf/site/_.js'
import cloudflare from './cloudflare.js'
import { zoneOpen as eoZone } from 'lib/cloud/tencent/edgeone/open.js'
import esaSite from 'lib/cloud/aliyun/esaSite.js'
import esaApi from 'lib/cloud/aliyun/esaApi.js'
import site_li from 'conf/s3dist/site.js'
import load from '../../tool/lib/site/load.js'

// Only the deployment machine resolves account references. B2 reads are public.
const credentialLoad = async (kind, file, zone) => {
    if (kind === EDGE_CF_SAAS) return cloudflare(file)
    const {
      default: [id, secret]
    } = await configLoad(file)
    if (!id || !secret) throw Error('Incomplete CDN credentials')
    if (kind === EDGE_ONE) {
      const [, zone_id] = await eoZone(file, zone)
      return [zone_id, id, secret]
    }
    if (kind === EDGE_ESA) {
      const { SiteId } = await esaSite(esaApi(id, secret), zone)
      return [SiteId, id, secret]
    }
    throw Error('Unsupported purge provider')
  },
  siteConfig = async (
    cache,
    [host, , , , line_li, [, base], , route_li, zone]
  ) => {
    const binding_li = [],
      kind_set = new Set()
    for (const [name, line, kind, , file] of line_li) {
      if (name !== host) continue
      if (kind_set.has(kind)) throw Error('Ambiguous CDN binding')
      kind_set.add(kind)
      const route = route_li.find(([key]) => line === key)
      if (!route) throw Error('Missing verification route')
      // Cloudflare SaaS hosts share a zone. Other providers resolve per domain.
      const [, target, subnet] = route,
        key = JSON.stringify([kind, file, kind === EDGE_CF_SAAS ? null : zone])
      if (!cache.has(key))
        cache.set(key, await credentialLoad(kind, file, zone))
      binding_li.push([kind, target, subnet, cache.get(key)])
    }
    if (!binding_li.length) throw Error('Missing purge routes')
    return [host, base, binding_li]
  }

export default async () => {
  const site_map = new Map((await load()).map((row) => [row[0], row])),
    cache = new Map(),
    result_li = []
  for (const [host, cdn] of site_li) {
    const site = site_map.get(host)
    if (!site) throw Error('Unknown purge site')
    result_li.push([...(await siteConfig(cache, site)), cdn])
  }
  return result_li
}
