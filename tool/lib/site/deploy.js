import { EDGE_ESA, EDGE_CF_SAAS, EDGE_ONE } from 'conf/site/_.js'
import { dnsLineEmpty, dnsOpen, dnsSync } from 'lib/cloud/huawei/dns/record.js'
import b2 from './b2.js'
import {
  SITE_CF,
  SITE_DNS,
  SITE_ESA,
  SITE_FLAT,
  SITE_HOST,
  SITE_LINE_LI,
  SITE_SOURCE,
  SITE_ZONE
} from './load.js'
import { configLoad } from 'lib/conf.js'

const DEPLOY_OK = 0

export const DEPLOY_PENDING = 1,
  DEPLOY_SKIP = 2,
  lineRecords = (lines, records, entry) => {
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
  },
  cnameFilter = (domain, flat, desired) =>
    desired.filter(([name, , target, line]) => {
      if (name !== domain) return true
      const match = flat.find(([key]) => key === line)
      if (!match) return true
      if (match[1] !== target)
        throw Error('Update FLATTEN target before switching DNS')
      return false
    })

export default async (site_li, selected, apply, esa_only, wait) => {
  const domain = selected[SITE_HOST],
    dns = selected[SITE_DNS],
    esa = selected[SITE_ESA],
    cf = selected[SITE_CF],
    lines = selected[SITE_LINE_LI],
    source = selected[SITE_SOURCE],
    flat = selected[SITE_FLAT] ?? [],
    zone = selected[SITE_ZONE] ?? domain
  if (
    cf &&
    !esa_only &&
    site_li.some(
      (site) =>
        site[SITE_CF] === cf &&
        new URL(site[SITE_SOURCE][1]).origin !== new URL(source[1]).origin
    )
  )
    throw Error('Use one B2 region per Cloudflare zone')
  const useCf = cf && !esa_only,
    cfApi = useCf && (await import('./cf/edge.js')),
    namesApi = useCf && (await import('lib/cloud/cloudflare/saas/hostname.js')),
    ctx = useCf ? await cfApi.cloudOpen(cf) : null,
    activate = ctx && (await namesApi.hostnamePlan(ctx, domain))
  if (ctx && !activate) return DEPLOY_SKIP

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
      ? await (
          await import('../esa/deploy.js')
        ).default(domain, esa, names, storage, req, apply)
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
    await cfApi.default(ctx, [[domain, storage]], apply)
    ;[entry, pending] = await activate(apply)
  }
  const active_lines = lines.filter(([, , kind, cname]) => {
      if (esa_only) return kind === EDGE_ESA
      return kind !== EDGE_ONE || typeof cname === 'string'
    }),
    desired = lineRecords(active_lines, records, entry),
    cname = cnameFilter(domain, flat, desired)
  if (cname.length) await dnsSync(req, cname, apply)
  if (apply && pending) await namesApi.hostnameCheck(ctx[0], pending, wait)
  if (desired.length !== active_lines.length) {
    console.log('Pending targets left unchanged')
    if (apply) throw new Error('Some DNS targets are pending')
  }
  const targets = new Map()
  for (const [name, line, kind, auto, file] of lines) {
    if (esa_only || kind !== EDGE_ONE || auto !== true) continue
    const wildcard = name === '*.' + zone,
      key = file + '/' + name
    if (!targets.has(key)) {
      const { default: setup } = wildcard
        ? await import('./eo/wildcard.js')
        : await import('./edgeOne.js')
      targets.set(
        key,
        wildcard
          ? await setup(file, zone, req, apply)
          : await setup(
              file,
              zone,
              name,
              source[1],
              apply,
              req,
              wait,
              ctx?.[2] ?? '',
              flat.find(([id]) => id === line)?.[2] ?? ''
            )
      )
    }
    const target = targets.get(key)
    if (target) {
      const direct = cnameFilter(domain, flat, [[name, 'CNAME', target, line]])
      if (direct.length)
        await dnsSync(req, direct, apply, wildcard ? target : undefined)
    } else {
      if (!flat.some(([id]) => id === line)) await dnsLineEmpty(req, name, line)
      if (apply) {
        console.warn(
          'Default route active. Mainland route pending, rerun after verification.'
        )
        return DEPLOY_PENDING
      }
    }
  }
  return DEPLOY_OK
}
