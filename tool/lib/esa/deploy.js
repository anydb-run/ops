import api from 'lib/cloud/aliyun/esaApi.js'
import { certList } from 'lib/cloud/aliyun/esaCert.js'
import esaSite from 'lib/cloud/aliyun/esaSite.js'
import domainClean from 'lib/dns/domainClean.js'
import { dnsSync } from './dns.js'
import b2Rules from './b2.js'
import optimize, { routeSync } from './optimize.js'
import record from './record.js'
import routine from './routine.js'
import until from './until.js'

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
    const row_li = await certList(call, site_id)
    if (
      !name_li.every((name) =>
        row_li.some(
          (row) =>
            ['OK', 'Expiring', 'Issued'].includes(row.Status) &&
            [row.CommonName, ...(row.SAN ?? '').split(',')]
              .map(domainClean)
              .includes(name)
        )
      )
    )
      throw new Error('Waiting for Worker certificate sync')
  }

export default async (domain, acct, name_li, source, req, apply) => {
  const call = api(acct[0], acct[1]),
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
    await optimize(call, id, domain, route, apply, plan)
    await b2Rules(call, id, domain, source, apply)
  } else if (route)
    await routeSync(call, [['SiteId', id]], apply, route, domain)
  return record(call, id, domainClean(zone), name_li, origin, apply)
}
