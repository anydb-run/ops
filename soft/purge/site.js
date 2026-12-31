import resolve from 'lib/dns/resolve.js'
import submitNew from './submit.js'

const DNS_TIMEOUT_MS = 8000,
  MAX_ADDRESS = 16,
  // Share a single DNS lookup within a run. Re-resolve on the next attempt.
  addressLookup = (target, subnet) => {
    let lookup
    const addresses = async () => {
      const [v4, v6] = await resolve(
        target,
        subnet,
        AbortSignal.timeout(DNS_TIMEOUT_MS)
      )
      if (!v4.length || v4.length + v6.length > MAX_ADDRESS)
        throw Error('Missing edge address')
      // Some regional IPv4 routes time out from the verifier's network.
      return v6.length ? [v6[0], v4[0]] : v4.slice(0, 2)
    }
    return () => (lookup ??= addresses())
  },
  edgeOpen = async (binding_li, host, submit) => {
    const client_li = []
    for (const [kind, target, subnet, credential] of binding_li)
      client_li.push([
        kind,
        target,
        subnet,
        await submit(host, kind, credential)
      ])
    return () =>
      new Map(
        client_li.map(([kind, target, subnet, sender]) => [
          kind,
          [addressLookup(target, subnet), sender]
        ])
      )
  }

// Reuse authenticated clients for the life of this process, independently of DNS.
export default async (site_li, db) => {
  const site_map = new Map(),
    submit = submitNew(db)
  for (const [host, base, binding_li, cdn] of site_li) {
    const origin = new URL(base),
      kind_set = new Set(binding_li.map(([kind]) => kind))
    if (
      !cdn ||
      new URL('https://' + cdn).hostname !== cdn ||
      cdn === host ||
      origin.protocol !== 'https:' ||
      !origin.hostname.endsWith('.backblazeb2.com') ||
      origin.username ||
      origin.password ||
      origin.search ||
      origin.hash ||
      origin.port ||
      !/^\/[a-z0-9.-]+$/.test(origin.pathname) ||
      !kind_set.size ||
      kind_set.size !== binding_li.length ||
      site_map.has(host)
    )
      throw Error('Invalid purge site')
    site_map.set(host, [origin, await edgeOpen(binding_li, host, submit), cdn])
  }
  return site_map
}
