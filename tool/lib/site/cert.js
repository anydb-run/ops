import { basename } from 'node:path'
import { configLoad } from 'lib/conf.js'
import { certSite } from './load.js'

// Only the deploy process reads private files. Reuse an account across all sites.
export default async (sites, read = configLoad) => {
  const accounts = [],
    indices = new Map(),
    domains = [],
    saas = [],
    account = async (file) => {
      if (!indices.has(file)) {
        const { ACCOUNT, default: keys } = await read(file)
        if (!ACCOUNT || !Array.isArray(keys) || !keys[0] || !keys[1])
          throw Error('Missing site credentials')
        indices.set(file, accounts.length)
        accounts.push([ACCOUNT, keys])
      }
      return indices.get(file)
    }
  for (const [domain, dns, esa, cf, , , legacy] of sites.filter(certSite)) {
    const index = await account(dns)
    domains.push([domain, index, esa ? await account(esa) : null, legacy])
    if (cf) saas.push([domain, basename(cf, '.js')])
  }
  return [accounts, domains, saas]
}
