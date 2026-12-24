import domainClean from './domainClean.js'

const A = 1,
  CNAME = 5,
  SOA = 6,
  AAAA = 28,
  RESOLVER_MS = 3500,
  ipv4 = (ip) => {
    const part = ip.split('.').map(Number)
    if (
      part.length !== 4 ||
      part.join('.') !== ip ||
      !part.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)
    )
      return
    const [a, b, c] = part
    if (
      !a ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 100 && b >= 64 && b < 128) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b < 32) ||
      (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)))) ||
      (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
      (a === 203 && b === 0 && c === 113)
    )
      return
    return ip
  },
  ipv6 = (ip) => {
    if (!/^[23][0-9a-f]{3}:[0-9a-f:]+$/i.test(ip)) return
    const value = new URL('https://[' + ip + ']/').hostname.slice(1, -1)
    if (!value.startsWith('2001:db8:')) return value
  }

export const ipClean = (ip, v6) => {
    const value = v6 ? ipv6(ip) : ipv4(ip)
    if (!value) throw Error('Invalid edge address')
    return value
  },
  answerRead = (data, target, type, subnet) => {
    const {
        Status: status,
        TC: truncated,
        Question: question,
        Answer: answer_li = [],
        Authority: authority_li = [],
        edns_client_subnet: ecs
      } = data,
      question_li = Array.isArray(question) ? question : [question],
      [asked] = question_li
    if (
      status !== 0 ||
      truncated !== false ||
      question_li.length !== 1 ||
      asked?.type !== type ||
      domainClean(asked.name) !== target ||
      (subnet && ecs?.split('/')[0] !== subnet.split('/')[0])
    )
      throw Error('Incomplete DNS answer')
    const by_owner = Map.groupBy(answer_li, (row) => domainClean(row.name)),
      seen = new Set()
    let owner = target
    for (;;) {
      if (!owner || seen.has(owner)) throw Error('Invalid CNAME chain')
      seen.add(owner)
      const row_li = by_owner.get(owner) ?? [],
        alias_li = row_li.filter((row) => row.type === CNAME)
      if (!alias_li.length) break
      if (
        alias_li.length !== 1 ||
        row_li.some((row) => row.type === A || row.type === AAAA)
      )
        throw Error('Ambiguous CNAME')
      const [alias] = alias_li
      owner = domainClean(alias.data)
    }
    const ip_set = new Set()
    for (const row of by_owner.get(owner) ?? [])
      if (row.type === type) ip_set.add(ipClean(row.data, type === AAAA))
    if (ip_set.size) return [...ip_set].sort()
    // Only an SOA covering the final owner can confirm an empty IPv6 answer.
    if (
      type === AAAA &&
      authority_li.some((row) => {
        if (row.type !== SOA) return false
        const zone = domainClean(row.name)
        return zone && (owner === zone || owner.endsWith('.' + zone))
      })
    )
      return []
    throw Error('Missing edge address')
  }

const query = async (host, target, subnet, type, signal, request) => {
    const url = new URL('https://' + host + '/resolve')
    url.searchParams.set('name', target)
    url.searchParams.set('type', type)
    if (subnet) url.searchParams.set('edns_client_subnet', subnet)
    const res = await request(url.href, {
      signal,
      redirect: 'manual',
      headers: { Accept: 'application/dns-json' }
    })
    if (!res.ok) {
      await res.body?.cancel()
      throw Error('DNS HTTP ' + res.status)
    }
    return answerRead(await res.json(), target, type, subnet)
  },
  // Never mix families from different resolvers or leave a losing lookup running.
  pair = async (host, target, subnet, parent, request) => {
    parent?.throwIfAborted()
    const stop = new AbortController(),
      signal_li = [stop.signal, AbortSignal.timeout(RESOLVER_MS)],
      signal = AbortSignal.any(parent ? [...signal_li, parent] : signal_li),
      pending_li = [A, AAAA].map((type) =>
        query(host, target, subnet, type, signal, request)
      )
    try {
      return await Promise.all(pending_li)
    } catch (error) {
      stop.abort()
      await Promise.allSettled(pending_li)
      throw error
    }
  }

export default async (target, subnet, signal, request = fetch) => {
  try {
    return await pair('dns.google', target, subnet, signal, request)
  } catch (error) {
    if (signal?.aborted) throw error
    const message = error?.message
    console.warn(
      'flat resolver retry',
      typeof message === 'string' && /^DNS HTTP [0-9]{3}$/.test(message)
        ? message
        : 'DNS lookup failed'
    )
    return pair('dns.alidns.com', target, subnet, signal, request)
  }
}
