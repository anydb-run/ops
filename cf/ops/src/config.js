import dnsHuawei from 'lib/cloud/huawei/dnsChallenge.js'
import esaAliyun from 'lib/cloud/aliyun/esa.js'
import cdnAliyun from 'lib/cloud/aliyun/cdn.js'

// Cache only a validated snapshot. A rotated secret must invalidate domain IDs.
let previous, snapshot
export default (raw) => {
  if (snapshot && raw === previous) return snapshot
  let data
  try {
    data = JSON.parse(raw)
  } catch {
    throw Error('Invalid OPS_CONFIG')
  }
  const [[accounts, sites, saas], acme, hosts] = data
  if (![accounts, sites, saas, acme, hosts].every(Array.isArray))
    throw Error('Invalid OPS_CONFIG')
  const bind = (provider, index) => {
    const [owner, keys] = accounts[index]
    return provider(keys, owner)
  }
  const parsed = [
    sites.map(([domain, dns, esa, legacy]) => {
      const bindings = []
      if (esa != null) {
        if (legacy) bindings.push(bind(cdnAliyun, esa))
        bindings.push(bind(esaAliyun, esa))
      }
      return [domain, bind(dnsHuawei, dns), bindings]
    }),
    saas,
    acme,
    hosts
  ]
  previous = raw
  snapshot = parsed
  return parsed
}
