import { basename } from 'node:path'
import { configLoad } from 'lib/conf.js'
import {
  SITE_CF,
  SITE_DNS,
  SITE_ESA,
  SITE_HOST,
  SITE_LEGACY,
  certSite
} from './load.js'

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
  for (const site of sites.filter(certSite)) {
    const domain = site[SITE_HOST],
      dns = site[SITE_DNS],
      esa = site[SITE_ESA],
      cf = site[SITE_CF],
      legacy = site[SITE_LEGACY],
      index = await account(dns)
    domains.push([domain, index, esa ? await account(esa) : null, legacy])
    if (cf) saas.push([domain, basename(cf, '.js')])
  }
  return [accounts, domains, saas]
}
