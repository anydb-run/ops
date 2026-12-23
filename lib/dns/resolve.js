import domainClean from './domainClean.js'

const A = 1,
  CNAME = 5,
  SOA = 6,
  AAAA = 28,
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
        Status,
        TC,
        Question: question,
        Answer: rows = [],
        Authority: auth = [],
        edns_client_subnet: ecs
      } = data,
      Question = Array.isArray(question) ? question : [question]
    if (
      Status !== 0 ||
      TC !== false ||
      Question?.length !== 1 ||
      Question[0]?.type !== type ||
      domainClean(Question[0].name) !== target ||
      (subnet && ecs?.split('/')[0] !== subnet.split('/')[0])
    )
      throw Error('Incomplete DNS answer')
    let owner = target
    const seen = new Set()
    for (;;) {
      if (seen.has(owner)) throw Error('CNAME loop')
      seen.add(owner)
      const alias = rows.filter(
        (r) => r.type === CNAME && domainClean(r.name) === owner
      )
      if (!alias.length) break
      if (alias.length !== 1 || !alias[0].data) throw Error('Ambiguous CNAME')
      owner = domainClean(alias[0].data)
    }
    const ip_li = [
      ...new Set(
        rows
          .filter((r) => r.type === type && domainClean(r.name) === owner)
          .map((r) => ipClean(r.data, type === AAAA))
      )
    ].sort()
    if (
      !ip_li.length &&
      !(
        type === AAAA &&
        auth.some(
          (r) =>
            r.type === SOA &&
            (owner === domainClean(r.name) ||
              owner.endsWith('.' + domainClean(r.name)))
        )
      )
    )
      throw Error('Missing edge address')
    return ip_li
  }

const query = async (host, target, subnet, type, signal) => {
    const url = new URL('https://' + host + '/resolve')
    url.searchParams.set('name', target)
    url.searchParams.set('type', type)
    if (subnet) url.searchParams.set('edns_client_subnet', subnet)
    const res = await fetch(url.href, {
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
  pair = (host, target, subnet, signal) =>
    Promise.all([
      query(host, target, subnet, A, signal),
      query(host, target, subnet, AAAA, signal)
    ])

export default async (target, subnet, signal) => {
  try {
    return await pair('dns.google', target, subnet, signal)
  } catch (err) {
    if (signal?.aborted) throw err
    console.warn(
      'flat resolver retry',
      err.message.startsWith('DNS HTTP ') ? err.message : err.name
    )
    return pair('dns.alidns.com', target, subnet, signal)
  }
}
