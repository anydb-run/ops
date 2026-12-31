import clientOpen from 'lib/cloud/aliyun/esa/open.js'
import certList, { usable } from 'lib/cloud/aliyun/esa/list.js'
import esaSite from 'lib/cloud/aliyun/esaSite.js'
import domainClean from 'lib/dns/domainClean.js'
import { dnsSync } from 'lib/cloud/huawei/dns/record.js'
import b2Rules from 'lib/cloud/aliyun/esa/b2.js'
import optimize, { routeSync } from 'lib/cloud/aliyun/esa/optimize.js'
import record from 'lib/cloud/aliyun/esa/record.js'
import routine from 'lib/cloud/aliyun/esa/redirect.js'
import until from 'lib/retry/until.js'

const siteReady = async (call, req, domain, apply) => {
    const site = await esaSite(call, domain),
      token = site.VerifyCode
    if (
      !token ||
      !site.CnameZone ||
      !['active', 'pending'].includes(site.Status)
    )
      throw new Error('Check ESA site status and verification code')
    await dnsSync(req, [['_esaauth.' + domain, 'TXT', token]], apply)
    if (site.Status === 'active') return site
    if (!apply) throw new Error('Site verification pending')
    return until(
      async () => {
        const { Passed: passed } = await call(
          'VerifySite',
          [['SiteId', site.SiteId]],
          'POST'
        )
        if (passed) return esaSite(call, domain)
      },
      (row) => row?.Status === 'active' && row.SiteId === site.SiteId,
      'Site verification pending'
    )
  },
  certCheck = async (call, site_id, name_li) => {
    const missing = new Set(name_li)
    for await (const page of certList(call, site_id)) {
      for (const row of page) {
        const [, , , status, names] = row
        if (!usable(status)) continue
        for (const name of names) missing.delete(name)
      }
      if (!missing.size) return
    }
    if (missing.size) throw new Error('Waiting for Worker certificate sync')
  }

export default async (domain, file, name_li, source, req, apply) => {
  const call = await clientOpen(file),
    {
      SiteId: id,
      PlanName: plan,
      CnameZone: zone
    } = await siteReady(call, req, domain, apply),
    [base] = source,
    origin = new URL(base).hostname
  await certCheck(call, id, name_li)
  const route = name_li.includes('*.' + domain)
    ? await routine(call, domain, apply)
    : undefined
  if (name_li.includes(domain)) {
    await optimize(call, id, domain, route, apply, plan, source)
    await b2Rules(call, id, domain, source, apply)
  } else if (route)
    await routeSync(call, [['SiteId', id]], apply, route, domain)
  return record(call, id, domainClean(zone), name_li, origin, apply)
}
