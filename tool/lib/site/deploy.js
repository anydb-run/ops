import { EDGE_ESA, EDGE_CF_SAAS } from 'conf/site/_.js'
import { dnsOpen, dnsSync } from '../esa/dns.js'
import esaDeploy from '../esa/deploy.js'
import b2 from './b2.js'
import edge, { cloudOpen } from './cf/edge.js'
import { hostnamePlan, hostnameCheck } from './cf/hostname.js'
import { configLoad } from './load.js'

export const lineRecords = (lines, records, entry) => {
  const targets = new Map(records.map(([name, , value]) => [name, value]))
  return lines.flatMap(([name, line, kind]) => {
    const target = kind === EDGE_ESA ? targets.get(name) : entry
    return target ? [[name, 'CNAME', target, line]] : []
  })
}

export default async (site_li, selected, apply, esa_only) => {
  const [domain, dns, esa, cf, lines, source] = selected,
    ctx = cf && !esa_only ? await cloudOpen(cf) : null,
    activate = ctx && (await hostnamePlan(ctx, domain))
  if (ctx && !activate) return

  const [storage, { default: dns_cred }] = await Promise.all([
      b2(source),
      configLoad(dns)
    ]),
    req = await dnsOpen(domain, dns_cred),
    names = [
      ...new Set(
        lines.filter(([, , kind]) => kind === EDGE_ESA).map(([name]) => name)
      )
    ],
    records = esa
      ? await esaDeploy(
          domain,
          (await configLoad(esa)).default,
          names,
          storage,
          req,
          apply
        )
      : []
  let entry, pending
  if (ctx) {
    const group = []
    for (const [name, , , file, , spec] of site_li)
      if (file === cf)
        group.push([name, name === domain ? storage : await b2(spec)])
    await edge(ctx, group, apply)
    ;[entry, pending] = await activate(apply)
  }
  const active_lines = esa_only
      ? lines.filter(([, , kind]) => kind !== EDGE_CF_SAAS)
      : lines,
    desired = lineRecords(active_lines, records, entry)
  if (desired.length) await dnsSync(req, desired, apply)
  if (apply && pending) await hostnameCheck(ctx[0], pending)
  if (desired.length !== active_lines.length) {
    console.log('Pending targets left unchanged')
    if (apply) throw new Error('Some DNS targets are pending')
  }
  return true
}
