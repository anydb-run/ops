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
    /^ops_(shared|[0-9a-f]{16})_(path|slash|dir|html|headers|cache|boot|ttl_home|ttl_stable|ttl_file|ttl_other|ttl_404|config)(?:_\d+)?$/,
  publicRule = ({ version: _version, last_updated: _updated, ...rule }) => rule,
  predicate = (groups) => {
    const parts = Array.from(
      groups,
      ([condition, hosts]) =>
        'http.host in {' +
        hosts.map((host) => JSON.stringify(host)).join(' ') +
        '}' +
        condition
    )
    return parts.length === 1 ? parts[0] : '(' + parts.join(') or (') + ')'
  },
  pack = (entries) => {
    const output = []
    let groups = new Map(),
      last
    for (const [domain, condition] of entries) {
      const hosts = groups.get(condition) ?? []
      hosts.push(domain)
      groups.set(condition, hosts)
      const expression = predicate(groups)
      if (expression.length <= LIMIT) {
        last = expression
        continue
      }
      if (!last) throw Error('Cloudflare expression too long')
      output.push(last)
      groups = new Map([[condition, [domain]]])
      last = predicate(groups)
      if (last.length > LIMIT) throw Error('Cloudflare expression too long')
    }
    if (last) output.push(last)
    return output
  }

// Use the exact host guard as a set. Keep all provider-specific predicates intact.
export const compile = async (sites, legacy = new Map()) => {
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
      if (!legacy.has(phase)) legacy.set(phase, new Set())
      const slots = phases.get(phase)
      for (const item of items) {
        legacy.get(phase).add(item.ref)
        const [, , key] = managed.exec(item.ref),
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

const replace = (rows, desired, allow, hosts) => {
  const output = [],
    known = new Set()
  let start = -1,
    end = -1
  for (const row of rows) {
    const match = managed.exec(row.ref)
    if (!match) {
      output.push(publicRule(row))
      continue
    }
    const shared = match[1] === 'shared',
      valid = shared
        ? row.description?.startsWith('Site · ') ||
          row.description === 'Site TTL ' + match[2].slice(4)
        : allow.has(row.ref)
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
      const existing = rows.find((r) => r.ref === item.ref)
      return existing ? { ...item, id: existing.id } : item
    })
  )
  return output
}

export const zonePlan = async (zone, sites) => {
  const legacy = new Map(),
    phases = await compile(sites, legacy),
    hosts = new Set(sites.map(([name]) => name)),
    plans = []
  for (const [phase, desired] of phases) {
    const current = await phaseRead(zone, phase),
      old = current?.rules ?? [],
      rules = replace(old, desired, legacy.get(phase), hosts),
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
  origin = new URL(selected[0][1][0]).origin
) => {
  const { default: load } = await import('../load.js'),
    rows = await phaseRead(zone, 'http_request_transform'),
    active = new Set(selected.map(([host]) => host)),
    sites = [],
    regions = new Set()
  for (const r of rows?.rules ?? []) {
    if (managed.exec(r.ref)?.[2] !== 'path') continue
    if (
      !/^http\.host (?:eq "[a-z0-9.-]+"|in \{"[a-z0-9.-]+"(?: "[a-z0-9.-]+")*\})$/.test(
        r.expression
      )
    )
      throw Error('Unknown managed origin predicate')
    for (const [, host] of r.expression.matchAll(/"([a-z0-9.-]+)"/g))
      active.add(host)
  }
  for (const [host, , , cf, , source] of await load()) {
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
