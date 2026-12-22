import domainClean from 'lib/dns/domainClean.js'
import txtFormat from 'lib/dns/txtFormat.js'
import { LINE_DEFAULT } from 'conf/cloud/huawei/dns.js'
import { hwSignHeaders } from './sign.js'

const HUAWEI_DNS_BASE = 'https://dns.myhuaweicloud.com'

export const hwDnsReq = async (
    ak,
    sk,
    method,
    path,
    body,
    base = HUAWEI_DNS_BASE,
    signal
  ) => {
    const url = base + path,
      body_str = body === undefined ? '' : JSON.stringify(body),
      headers = await hwSignHeaders(ak, sk, method, url, body_str),
      init = { method, headers, signal }
    if (body_str) init.body = body_str
    const res = await fetch(url, init),
      text = await res.text()
    if (!res.ok) {
      throw new Error(
        'Huawei DNS ' +
          method +
          ' ' +
          path +
          ' failed (' +
          res.status +
          '): ' +
          text
      )
    }
    return text ? JSON.parse(text) : null
  },
  hwZoneId = async (ak, sk, domain, base = HUAWEI_DNS_BASE, signal) => {
    const fqdn = domainClean(domain) + '.',
      path =
        '/v2/zones?name=' + encodeURIComponent(fqdn) + '&search_mode=equal',
      res = await hwDnsReq(ak, sk, 'GET', path, undefined, base, signal),
      found = (res?.zones ?? []).find(
        (zone) => String(zone.name ?? '').toLowerCase() === fqdn
      )
    if (!found?.id) throw new Error('Huawei DNS zone not found: ' + fqdn)
    return found.id
  }

// A hostname can have simultaneous ACME and CDN ownership challenges.
export const challengeChange = (rows, values, remove) => {
    const [row, extra] = rows.filter((r) => r.type === 'TXT')
    if (extra || rows.some((r) => r.type === 'CNAME') || row?.weight > 1)
      throw new Error('Ambiguous DNS challenge record')
    const existing = (row?.records ?? []).map(txtFormat),
      desired = new Set(values.map(txtFormat)),
      next = remove
        ? existing.filter((value) => !desired.has(value))
        : [...new Set([...existing, ...desired])]
    if (
      next.length === existing.length &&
      next.every((value, i) => value === existing[i])
    )
      return
    return [row, next]
  },
  huaweiDnsChallenge =
    (ak, sk, base = HUAWEI_DNS_BASE) =>
    async (domain, rr, signal) => {
      const name = rr + '.' + domainClean(domain) + '.',
        zone = await hwZoneId(ak, sk, domain, base, signal),
        path = '/v2/zones/' + zone + '/recordsets',
        request = (method, suffix, body) =>
          hwDnsReq(ak, sk, method, path + suffix, body, base, signal),
        data = await request(
          'GET',
          '?name=' + encodeURIComponent(name) + '&search_mode=equal'
        ),
        rows = data.recordsets.filter((row) => row.name.toLowerCase() === name)
      if (
        data.metadata?.total_count > data.recordsets.length ||
        rows.some(
          (r) => r.status !== 'ACTIVE' || (r.line && r.line !== LINE_DEFAULT)
        )
      )
        throw new Error('Incomplete or pending DNS response')
      challengeChange(rows, [], false)
      const row = rows.find((r) => r.type === 'TXT'),
        existing = (row?.records ?? []).map(txtFormat)
      return [
        existing,
        async (add, drop) => {
          const keep = existing.filter((v) => !drop.includes(v)),
            records = [...new Set([...keep, ...add])]
          if (
            records.length === existing.length &&
            records.every((v, i) => v === existing[i])
          )
            return
          if (!records.length) await request('DELETE', '/' + row.id)
          else
            await request(row ? 'PUT' : 'POST', row ? '/' + row.id : '', {
              name,
              type: 'TXT',
              records,
              ttl: row?.ttl ?? 60,
              description: row?.description
            })
          return true
        }
      ]
    }
