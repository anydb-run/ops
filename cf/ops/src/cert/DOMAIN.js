export const DOM_ID = 0,
  DOM_NAME = 1,
  DOM_ACCOUNT = 2,
  DOM_CRED = 3,
  DOM_FN = 4,
  DOM_CDN_LI = 5,
  CDN_ID = 0,
  CDN_CRED = 1,
  CDN_FN = 2,
  domainConfig = (conf) => {
    // Send only unique identity triples. Keys and provider factories stay local.
    const account = new Map(),
      accountIndex = ([cloud, service, owner]) => {
        const key = JSON.stringify([cloud, service, owner])
        if (!account.has(key)) account.set(key, account.size + 1)
        return account.get(key)
      },
      result = [],
      site_li = conf.map(([name, dns, binding_li = []]) => {
        const dns_idx = accountIndex(dns),
          cdn_li = [],
          seen = new Set()
        for (const binding of binding_li) {
          const idx = accountIndex(binding)
          if (seen.has(idx)) continue
          seen.add(idx)
          const [, , , cred, open] = binding
          cdn_li.push([null, cred, open])
        }
        const [, , , cred, open] = dns
        result.push([null, name, null, cred, open, cdn_li])
        return [name, dns_idx, [...seen]]
      })
    return [
      ['[' + [...account.keys()].join(',') + ']', JSON.stringify(site_li)],
      (rows) => {
        rows.forEach(([id, dns_id, cdn_id_li], i) => {
          const domain = result[i]
          domain[DOM_ID] = id
          domain[DOM_ACCOUNT] = dns_id
          cdn_id_li.forEach((cdn_id, j) => {
            domain[DOM_CDN_LI][j][CDN_ID] = cdn_id
          })
        })
        return result
      }
    ]
  }
