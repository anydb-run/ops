#!/usr/bin/env bun
import { parseArgs } from 'node:util'
import { storageOpen } from 'lib/cloud/backblaze/b2/bucket.js'
import { cloudOpen } from '../lib/site/cf/edge.js'
import { zonePlan, zoneSites } from '../lib/site/cf/shared.js'
import load, { SITE_CF, SITE_HOST, SITE_SOURCE } from '../lib/site/load.js'

const {
  positionals,
  values: { apply }
} = parseArgs({
  options: { apply: { type: 'boolean', default: false } },
  allowPositionals: true
})
if (positionals.length !== 1)
  throw Error('Expected one configured site hostname')

try {
  const loaded = await load(),
    found = loaded.find((site) => site[SITE_HOST] === positionals[0]),
    host = found?.[SITE_HOST],
    file = found?.[SITE_CF],
    source = found?.[SITE_SOURCE]
  if (!file) throw Error('Missing Cloudflare site')
  const [zone, name, entry] = await cloudOpen(file),
    [, , base] = await storageOpen(source),
    records = await zone('dns_records?name=' + entry),
    [record] = records
  if (
    records.length !== 1 ||
    record.type !== 'CNAME' ||
    !record.proxied ||
    record.comment !== 'ops-static' ||
    record.content !== new URL(base).hostname
  )
    throw Error('Unexpected shared origin')
  const sites = await zoneSites(zone, name, [], new URL(base).origin, loaded)
  if (!sites.some(([domain]) => host === domain))
    throw Error('Site has no active Cloudflare route')
  const plans = await zonePlan(zone, sites)
  if (apply) await Promise.all(plans.map((write) => write()))
  console.log(
    'Cloudflare',
    sites.length,
    'hosts,',
    plans.length,
    apply ? 'phases updated' : 'phases pending'
  )
} catch (error) {
  console.error(
    error.apiCode
      ? 'Cloudflare API ' + error.apiCode
      : (error.code ?? error.message)
  )
  process.exitCode = 1
}
