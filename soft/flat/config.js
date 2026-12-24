import { configLoad } from 'lib/conf.js'
import pathValid from './pathValid.js'
import probe_li from 'conf/site/_/probe.js'

export default async (site_li, read = configLoad) => {
  const row_li = [],
    account_map = new Map(),
    probe_map = new Map(probe_li)
  for (const [domain, dns, , , edge_li, , , route_li] of site_li) {
    if (!route_li?.length) continue
    if (!account_map.has(dns)) account_map.set(dns, (await read(dns)).default)
    const provider_map = new Map(
        edge_li
          .filter(([host]) => host === domain)
          .map(([, line, kind]) => [line, kind])
      ),
      line_li = route_li.map(([line, target, subnet]) => [
        line,
        target,
        subnet,
        provider_map.get(line)
      ]),
      path_li = probe_map.get(domain) ?? ['/'],
      credential = account_map.get(dns)
    if (
      !credential?.[0] ||
      !credential[1] ||
      !pathValid(path_li) ||
      line_li.some(([, , , provider]) => !provider)
    )
      throw Error('Invalid flatten settings')
    row_li.push([domain, credential, line_li, path_li])
  }
  return row_li
}
