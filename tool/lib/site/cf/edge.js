import { zoneOpen } from 'lib/cloud/cloudflare/zone.js'
import { configLoad } from 'lib/conf.js'
import { zonePlan, zoneSites } from './shared.js'
import { zoneSettingsSync } from './rule_li.js'

export const cloudOpen = async (file) => {
  const { CNAME_LABEL, SMART_TIERED_CACHE } = await configLoad(file),
    [zone, name, id] = await zoneOpen(file)
  return [zone, name, CNAME_LABEL + '.' + name, SMART_TIERED_CACHE, id]
}

export default async ([zone, name, entry, smart], site_li, apply) => {
  const origins = new Set(site_li.map(([, [base]]) => new URL(base).hostname))
  if (origins.size !== 1)
    throw new Error('Use one B2 download region per Cloudflare zone')
  const [origin] = origins,
    [records, ssl] = await Promise.all([
      zone('dns_records?name=' + entry),
      zone('settings/ssl')
    ]),
    [row] = records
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
  const targets = await zoneSites(zone, name, site_li),
    plans = await zonePlan(zone, targets)
  await zoneSettingsSync(zone, apply, smart)
  if (apply) await Promise.all(plans.map((write) => write()))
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
