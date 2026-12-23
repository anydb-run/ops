import { EDGE_ESA, EDGE_CF_SAAS, EDGE_ONE } from 'conf/site/_.js'
import { dnsLineEmpty, dnsOpen, dnsSync } from '../esa/dns.js'
import esaDeploy from '../esa/deploy.js'
import b2 from './b2.js'
import edge, { cloudOpen } from './cf/edge.js'
import { hostnamePlan, hostnameCheck } from './cf/hostname.js'
import { configLoad } from './load.js'

export const lineRecords = (lines, records, entry) => {
  const targets = new Map(records.map(([name, , value]) => [name, value]))
  return lines.flatMap(([name, line, kind, cname]) => {
    const target =
      kind === EDGE_ESA
        ? targets.get(name)
        : kind === EDGE_ONE
          ? cname
          : kind === EDGE_CF_SAAS
            ? entry
            : undefined
    return target ? [[name, 'CNAME', target, line]] : []
  })
}

export const cnameFilter = (domain, flat, desired) =>
  desired.filter(([name, , target, line]) => {
    if (name !== domain) return true
    const match = flat.find(([key]) => key === line)
    if (!match) return true
    if (match[1] !== target)
      throw Error('Update FLATTEN target before switching DNS')
    return false
  })

export default async (site_li, selected, apply, esa_only) => {
  const [domain, dns, esa, cf, lines, source, , flat = [], zone = domain] =
      selected,
    ctx = cf && !esa_only ? await cloudOpen(cf) : null,
    activate = ctx && (await hostnamePlan(ctx, domain))
  if (ctx && !activate) return

  const [storage, { default: dns_cred }] = await Promise.all([
      b2(source),
      configLoad(dns)
    ]),
    req = await dnsOpen(zone, dns_cred),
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
  for (const [name, line, kind, cname] of lines) {
    if (kind === EDGE_ONE && cname === null) {
      await dnsLineEmpty(req, name, line)
      console.warn('EdgeOne disabled, keeping default routing')
    }
  }
  let entry, pending
  if (ctx) {
    const group = []
    for (const [name, , , file, , spec] of site_li)
      if (file === cf)
        group.push([name, name === domain ? storage : await b2(spec)])
    await edge(ctx, group, apply)
    ;[entry, pending] = await activate(apply)
  }
  const active_lines = lines.filter(([, , kind, cname]) => {
      if (esa_only) return kind === EDGE_ESA
      return kind !== EDGE_ONE || cname !== null
    }),
    desired = lineRecords(active_lines, records, entry),
    cname = cnameFilter(domain, flat, desired)
  if (cname.length) await dnsSync(req, cname, apply)
  if (apply && pending) await hostnameCheck(ctx[0], pending)
  if (desired.length !== active_lines.length) {
    console.log('Pending targets left unchanged')
    if (apply) throw new Error('Some DNS targets are pending')
  }
  return true
}
