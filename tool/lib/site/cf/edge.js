import api from '_/lib/api.js'
import { configLoad } from '../load.js'
import { basename } from 'node:path'
import { phasePlan, siteRules, zoneSettingsSync } from './rules.js'

export const siteRequest =
    ({ CF_TOKEN, CF_GLOBAL_KEY, CF_MAIL }, request = api) =>
    async (path, ...args) => {
      try {
        return await request(CF_TOKEN, path, ...args)
      } catch (e) {
        if (!e.accessDenied || !CF_GLOBAL_KEY || !CF_MAIL) throw e
        return request([CF_MAIL, CF_GLOBAL_KEY], path, ...args)
      }
    },
  cloudOpen = async (file) => {
    const { ACCOUNT, CNAME_LABEL, SMART_TIERED_CACHE } = await configLoad(file)
    const account = await configLoad(ACCOUNT),
      { CF_ID } = account,
      req = siteRequest(account),
      name = basename(file).slice(0, -3),
      rows = await req('/zones?name=' + name + '&account.id=' + CF_ID),
      [row] = rows
    if (
      rows.length !== 1 ||
      row.status !== 'active' ||
      row.name !== name ||
      row.account.id !== CF_ID
    )
      throw new Error('Cloudflare zone mismatch')
    const zone = (path, ...args) =>
      req('/zones/' + row.id + '/' + path, ...args)
    return [zone, name, CNAME_LABEL + '.' + name, SMART_TIERED_CACHE, row.id]
  }

export default async ([zone, , entry, smart], site_li, apply) => {
  const origins = new Set(site_li.map(([, [base]]) => new URL(base).hostname))
  if (origins.size !== 1)
    throw new Error('Use one B2 download region per Cloudflare zone')
  const [origin] = origins,
    records = await zone('dns_records?name=' + entry),
    [row] = records,
    ssl = await zone('settings/ssl')
  if (!['full', 'strict'].includes(ssl.value))
    throw new Error('Expected HTTPS origin mode')
  if (
    row &&
    (records.length !== 1 ||
      row.name !== entry ||
      row.type !== 'CNAME' ||
      !row.proxied ||
      row.comment !== 'ops-static')
  )
    throw new Error('Cloudflare entry is already in use')
  // The entry is shared by every hostname in the zone.
  if (row && row.content !== origin)
    throw Error('Preserving shared Cloudflare origin')
  const groups = new Map(),
    plans = []
  for (const [domain, storage] of site_li) {
    for (const [phase, rules] of await siteRules(domain, storage)) {
      if (!groups.has(phase)) groups.set(phase, [])
      groups.get(phase).push(...rules)
    }
  }
  for (const [phase, rules] of groups)
    plans.push(await phasePlan(zone, phase, rules))
  await zoneSettingsSync(zone, apply, smart)
  if (apply) for (const write of plans) if (write) await write()
  if (row) return
  console.log('Cloudflare sync proxied CNAME')
  if (apply)
    await zone('dns_records', 'POST', {
      type: 'CNAME',
      name: entry,
      content: origin,
      proxied: true,
      ttl: 1,
      comment: 'ops-static'
    })
}
