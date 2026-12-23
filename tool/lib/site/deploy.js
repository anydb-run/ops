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
    return typeof target === 'string' && target
      ? [[name, 'CNAME', target, line]]
      : []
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

export default async (site_li, selected, apply, esa_only, wait) => {
  const [domain, dns, esa, cf, lines, source, , flat = [], zone = domain] =
    selected
  if (
    cf &&
    !esa_only &&
    site_li.some(
      ([, , , file, , spec]) =>
        file === cf && new URL(spec[1]).origin !== new URL(source[1]).origin
    )
  )
    throw Error('Use one B2 region per Cloudflare zone')
  const ctx = cf && !esa_only ? await cloudOpen(cf) : null,
    activate = ctx && (await hostnamePlan(ctx, domain))
  if (ctx && !activate) return

  const [storage, { default: dns_cred }] = await Promise.all([
      b2(source, apply),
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
    // Phase updates are additive. Do not initialize or rewrite sibling hosts.
    await edge(ctx, [[domain, storage]], apply)
    ;[entry, pending] = await activate(apply)
  }
  const active_lines = lines.filter(([, , kind, cname]) => {
      if (esa_only) return kind === EDGE_ESA
      return kind !== EDGE_ONE || typeof cname === 'string'
    }),
    desired = lineRecords(active_lines, records, entry),
    cname = cnameFilter(domain, flat, desired)
  if (cname.length) await dnsSync(req, cname, apply)
  if (apply && pending) await hostnameCheck(ctx[0], pending, wait)
  if (desired.length !== active_lines.length) {
    console.log('Pending targets left unchanged')
    if (apply) throw new Error('Some DNS targets are pending')
  }
  for (const [name, line, kind, auto, file] of lines) {
    if (esa_only || kind !== EDGE_ONE || auto !== true) continue
    const { default: edgeOne } = await import('./edgeOne.js'),
      target = await edgeOne(file, zone, name, source[1], apply, req, wait)
    if (target) await dnsSync(req, [[name, 'CNAME', target, line]], apply)
    else {
      await dnsLineEmpty(req, name, line)
      if (apply) {
        console.warn(
          'Default route active. Mainland route pending, rerun after verification.'
        )
        return false
      }
    }
  }
  return true
}
