import { CDN_CLEAN } from 'lib/cdn/provider.js'

// Reuse inventory within this run only. A failed account never blocks the next.
export default async (time, secret, sites, connect) => {
  const tasks = [],
    groups = new Map()
  for (const [domain, , bindings] of sites) {
    for (const [cloud, service, owner, keys, open] of bindings) {
      const key = JSON.stringify([cloud, service, owner])
      if (!groups.has(key)) groups.set(key, [open, keys, new Set()])
      groups.get(key)[2].add(domain)
    }
  }
  for (const [open, keys, domains] of groups.values())
    tasks.push(() => open(...keys)[CDN_CLEAN](time, domains))
  if (secret)
    tasks.push(async () => {
      const { default: clean } = await import('lib/cloud/tencent/ssl/clean.js')
      await clean(time, JSON.parse(secret), connect)
    })
  for (const task of tasks) {
    try {
      await task()
    } catch {
      console.warn('Certificate cleanup request failed')
    }
  }
}
