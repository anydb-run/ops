import { isIP } from 'node:net'
import mapLimit from 'lib/async/mapLimit.js'
import { ipClean } from 'lib/dns/resolve.js'
import edgeReady from 'lib/dns/edgeReady.js'
import pathValid from './pathValid.js'

const MAX_ADDRESS = 16,
  WIDTH = 2

// Share only within a single tick. The same IP may serve several certificates.
export default (check = edgeReady) => {
  const seen = new Map()
  return async (domain, [v4, v6], signal, path_li = ['/']) => {
    if (
      !v4.length ||
      v4.length + v6.length > MAX_ADDRESS ||
      !pathValid(path_li)
    )
      return false
    const ip_li = [...v4, ...v6]
    ip_li.forEach((ip, i) => {
      const ipv6 = i >= v4.length
      if (isIP(ip) !== (ipv6 ? 6 : 4) || ipClean(ip, ipv6) !== ip)
        throw Error('Invalid address')
    })
    for (const path of path_li) {
      let healthy = true
      await mapLimit(ip_li, WIDTH, async (ip) => {
        if (!healthy || signal.aborted) return
        const key = JSON.stringify([domain, ip, path])
        if (!seen.has(key))
          seen.set(key, check(ip, domain, false, path, signal))
        if ((await seen.get(key)) !== true) healthy = false
      })
      if (!healthy || signal.aborted) return false
    }
    return true
  }
}
