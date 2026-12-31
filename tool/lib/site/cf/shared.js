import { isDeepStrictEqual } from 'node:util'
import { phaseRead, siteRules } from './rule_li.js'

const LIMIT = 4096,
  ORDER = [
    'path',
    'slash',
    'headers',
    'cache',
    'boot',
    'ttl_home',
    'ttl_stable',
    'ttl_file',
    'ttl_other',
    'ttl_404',
    'config'
  ],
  managed =
    /^ops_shared_(path|slash|headers|cache|boot|ttl_home|ttl_stable|ttl_file|ttl_other|ttl_404|config)(?:_\d+)?$/,
  siteRuleRef =
    /^ops_[0-9a-f]{16}_(path|slash|headers|cache|boot|ttl_home|ttl_stable|ttl_file|ttl_other|ttl_404|config)(?:_\d+)?$/,
  publicRule = ({ version: _version, last_updated: _updated, ...rule }) => rule,
  pack = (entries) => {
    const output = []
    let groups = new Map(),
      len = 0
    for (const [domain, condition] of entries) {
      const token = JSON.stringify(domain),
        hosts = groups.get(condition)
      let delta
      if (hosts) {
        delta = 1 + token.length
      } else {
        const part_len =
          'http.host in {}'.length + token.length + condition.length
        if (groups.size === 0) delta = part_len
        else if (groups.size === 1) delta = 2 + '() or ()'.length - 2 + part_len
        else delta = ' or ()'.length + part_len
      }
      if (len + delta <= LIMIT) {
        if (hosts) hosts.push(domain)
        else groups.set(condition, [domain])
        len += delta
        continue
      }
      if (!groups.size) throw Error('Cloudflare expression too long')
      const parts = Array.from(
        groups,
        ([cond, list]) =>
          'http.host in {' +
          list.map((host) => JSON.stringify(host)).join(' ') +
          '}' +
          cond
      )
      output.push(
        parts.length === 1 ? parts[0] : '(' + parts.join(') or (') + ')'
      )
      groups = new Map([[condition, [domain]]])
      len = 'http.host in {}'.length + token.length + condition.length
      if (len > LIMIT) throw Error('Cloudflare expression too long')
    }
    if (groups.size) {
      const parts = Array.from(
        groups,
        ([cond, list]) =>
          'http.host in {' +
          list.map((host) => JSON.stringify(host)).join(' ') +
          '}' +
          cond
      )
      output.push(
        parts.length === 1 ? parts[0] : '(' + parts.join(') or (') + ')'
      )
    }
    return output
  }

// Use the exact host guard as a set. Keep all provider-specific predicates intact.
export const compile = async (sites) => {
  if (!sites.length) throw Error('Missing Cloudflare hosts')
  const phases = new Map(),
    seen = new Set()
  for (const [domain, storage] of [...sites].sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0
  )) {
    if (seen.has(domain) || !/^[a-z0-9.-]+$/.test(domain))
      throw Error('Unexpected Cloudflare host')
    seen.add(domain)
    for (const [phase, items] of await siteRules(domain, storage)) {
      if (!phases.has(phase)) phases.set(phase, new Map())
      const slots = phases.get(phase)
      for (const item of items) {
        const [, key] = siteRuleRef.exec(item.ref),
          guard = 'http.host eq ' + JSON.stringify(domain)
        if (!item.expression.startsWith(guard))
          throw Error('Missing Cloudflare host guard')
        if (!slots.has(key)) slots.set(key, [])
        const groups = slots.get(key)
        let group = groups.find(
          ([r]) =>
            r.action === item.action &&
            isDeepStrictEqual(r.action_parameters, item.action_parameters)
        )
        if (!group) {
          group = [item, []]
          groups.push(group)
        }
        group[1].push([domain, item.expression.slice(guard.length)])
      }
    }
  }
  const result = new Map()
  for (const [phase, slots] of phases) {
    const rules = []
    for (const key of ORDER) {
      let n = 0
      for (const [item, entries] of slots.get(key) ?? []) {
        for (const expression of pack(entries)) {
          const suffix = ++n === 1 ? '' : '_' + n
          rules.push({
            ...item,
            ref: 'ops_shared_' + key + suffix,
            description: 'Site · ' + item.description.split(' · ')[1] + suffix,
            expression
          })
        }
      }
    }
    result.set(phase, rules)
  }
  return result
}

const replace = (rows, desired, hosts) => {
  const output = [],
    known = new Set(),
    id_map = new Map()
  let start = -1,
    end = -1
  for (const row of rows) {
    id_map.set(row.ref, row.id)
    const match = managed.exec(row.ref)
    if (!match) {
      output.push(publicRule(row))
      continue
    }
    const valid = row.description?.startsWith('Site · ')
    const members = [
      ...row.expression.matchAll(
        /http\.host (?:eq "([a-z0-9.-]+)"|in \{([^}]+)\})/g
      )
    ]
    if (
      !members.length ||
      members.some(([, one, many]) =>
        (one ? [one] : many.split(' ').map((x) => x.slice(1, -1))).some(
          (name) => !hosts.has(name)
        )
      )
    )
      throw Error('Unconfigured host in Cloudflare rule')
    if (!row.enabled || known.has(row.ref) || !valid)
      throw Error('Unknown or disabled managed Cloudflare rule')
    if (start < 0) start = output.length
    if (end >= 0 && end !== output.length)
      throw Error('Interleaved Cloudflare rules')
    end = output.length
    known.add(row.ref)
  }
  output.splice(
    start < 0 ? output.length : start,
    0,
    ...desired.map((item) => {
      const id = id_map.get(item.ref)
      return id ? { ...item, id } : item
    })
  )
  return output
}

export const zonePlan = async (zone, sites) => {
  const phases = await compile(sites),
    hosts = new Set(sites.map(([name]) => name)),
    entries = await Promise.all(
      [...phases].map(async ([phase, desired]) => [
        phase,
        desired,
        await phaseRead(zone, phase)
      ])
    ),
    plans = []
  for (const [phase, desired, current] of entries) {
    const old = current?.rules ?? [],
      rules = replace(old, desired, hosts),
      equal = (rows) =>
        isDeepStrictEqual(
          rows.map(publicRule).map(({ id: _id, ...rule }) => rule),
          rules.map(({ id: _id, ...rule }) => rule)
        )
    if (equal(old)) continue
    if (current && (!current.version || !current.id))
      throw Error('Missing Cloudflare ruleset version')
    console.log('Cloudflare', phase, old.length, '->', rules.length)
    plans.push(async () => {
      const before = await phaseRead(zone, phase)
      if (
        before?.id !== current?.id ||
        before?.version !== current?.version ||
        !isDeepStrictEqual(before?.rules, current?.rules)
      )
        throw Error('Cloudflare rules changed during deployment')
      if (current) await zone('rulesets/' + current.id, 'PUT', { rules })
      else
        await zone('rulesets', 'POST', {
          name: 'Site ' + phase,
          kind: 'zone',
          phase,
          rules
        })
      const after = await phaseRead(zone, phase)
      if (!after || !equal(after.rules))
        throw Error('Cloudflare verification failed: ' + phase)
    })
  }
  return plans
}

// Include already-routed siblings, never initialize unrelated hosts on a single-site deploy.
export const zoneSites = async (
  zone,
  name,
  selected,
  origin = new URL(selected[0][1][0]).origin,
  loaded
) => {
  const {
      default: load,
      SITE_CF,
      SITE_HOST,
      SITE_SOURCE
    } = await import('../load.js'),
    rows = await phaseRead(zone, 'http_request_transform'),
    active = new Set(selected.map(([host]) => host)),
    sites = [],
    regions = new Set()
  for (const r of rows?.rules ?? []) {
    if (managed.exec(r.ref)?.[1] !== 'path') continue
    if (
      !/^http\.host (?:eq "[a-z0-9.-]+"|in \{"[a-z0-9.-]+"(?: "[a-z0-9.-]+")*\})$/.test(
        r.expression
      )
    )
      throw Error('Unknown managed origin predicate')
    for (const [, host] of r.expression.matchAll(/"([a-z0-9.-]+)"/g))
      active.add(host)
  }
  for (const site of loaded ?? (await load())) {
    const host = site[SITE_HOST],
      cf = site[SITE_CF],
      source = site[SITE_SOURCE]
    if (!cf || cf.split('/').at(-1) !== name + '.js' || !active.has(host))
      continue
    const [, endpoint, index] = source,
      base = origin + '/file' + new URL(endpoint).pathname,
      chosen = selected.find(([domain]) => domain === host)
    if (chosen && (chosen[1][0] !== base || chosen[1][1] !== index))
      throw Error('Conflicting Cloudflare site config')
    regions.add(new URL(endpoint).origin)
    sites.push([host, [base, index]])
    active.delete(host)
  }
  if (regions.size > 1) throw Error('Multiple storage regions in shared zone')
  if (active.size) throw Error('Unconfigured host in shared Cloudflare zone')
  return sites
}
