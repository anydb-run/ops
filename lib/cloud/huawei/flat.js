import domainClean from 'lib/dns/domainClean.js'
import { ipClean } from 'lib/dns/resolve.js'
import { LINE_DEFAULT } from 'conf/cloud/huawei/dns.js'
import { hwZoneId, hwDnsReq } from './dnsFetch.js'

const OWNER = 'ops-flat',
  CNAME = 'CNAME',
  A = 'A',
  AAAA = 'AAAA',
  TTL = 120,
  MAX_ROW = 500,
  owned = (row, target) =>
    row.type === CNAME
      ? ['ops-site', 'ops-esa'].includes(row.description) &&
        row.records.length === 1 &&
        domainClean(row.records[0]) === target
      : row.description === OWNER,
  rowCheck = (row, target) => {
    if (
      !row.id ||
      row.default ||
      row.status !== 'ACTIVE' ||
      row.alias_target ||
      row.tags?.length ||
      row.health_check_id ||
      (row.weight != null && row.weight !== 1) ||
      !row.records?.length ||
      !owned(row, target)
    )
      throw Error('DNS record not safe to replace')
  },
  lineSelect = (rows, name, line, target) => {
    const found = rows.filter(
      (row) =>
        row.name.toLowerCase() === name &&
        (row.line ?? LINE_DEFAULT) === line &&
        [A, AAAA, CNAME].includes(row.type)
    )
    for (const row of found) rowCheck(row, target)
    return found.sort((a, b) => a.id.localeCompare(b.id))
  },
  same = (row, type, ips) =>
    row?.type === type &&
    row.ttl === TTL &&
    row.records.length === ips.length &&
    row.records
      .map((ip) => ipClean(ip, type === AAAA))
      .sort()
      .every((ip, i) => ip === ips[i]),
  change = (row, name, line, type, ips) => [
    row ? 'PUT' : 'POST',
    row ? '/' + row.id : '',
    { name, line, type, records: ips, ttl: TTL, description: OWNER }
  ]

// Only the exact apex and line may be changed. Replace a CNAME in place.
export const flatOpen = async ([ak, sk], domain, signal) => {
    const zone = await hwZoneId(ak, sk, domain, undefined, signal),
      base = '/v2.1/zones/' + zone + '/recordsets'
    return (method, path, body) =>
      hwDnsReq(ak, sk, method, base + path, body, undefined, signal)
  },
  flatRead = async (req, domain) => {
    const { recordsets: rows, metadata } = await req(
      'GET',
      '?search_mode=equal&name=' +
        encodeURIComponent(domain + '.') +
        '&limit=' +
        MAX_ROW
    )
    if (
      !Array.isArray(rows) ||
      metadata?.total_count > rows.length ||
      rows.length >= MAX_ROW
    )
      throw Error('Incomplete record list')
    return rows
  },
  flatSync = async (
    req,
    domain,
    line,
    target,
    [v4, v6],
    missing6,
    apply,
    snapshot,
    settle = 1200
  ) => {
    if (!v4.length) throw Error('Missing IPv4')
    const name = domain + '.',
      select = (rows) => lineSelect(rows, name, line, target),
      rows = select(snapshot ?? (await flatRead(req, domain))),
      alias = rows.filter((r) => r.type === CNAME),
      a = rows.find((r) => r.type === A) ?? alias[0],
      aaaa = rows.find((r) => r.type === AAAA),
      writes = [],
      keep6 = v6.length || !missing6,
      extra = rows.filter((r) => r !== a && !(keep6 && r === aaaa))
    if (alias.length > 1) throw Error('Multiple CNAME records')
    if (!same(a, A, v4)) writes.push(change(a, name, line, A, v4))
    if (v6.length && !same(aaaa, AAAA, v6))
      writes.push(change(aaaa, name, line, AAAA, v6))
    if (apply) {
      for (const args of writes) await req(...args)
      if (writes.length || extra.length) {
        // The provider accepts changes asynchronously.
        if (writes.length && settle)
          await new Promise((resolve) => setTimeout(resolve, settle))
        const check = select(await flatRead(req, domain))
        if (
          !check.some((r) => (!a || r.id === a.id) && same(r, A, v4)) ||
          (v6.length &&
            !check.some(
              (r) => (!aaaa || r.id === aaaa.id) && same(r, AAAA, v6)
            ))
        )
          throw Error('DNS update pending')
        for (const row of extra) {
          const found = check.find((r) => r.id === row.id)
          if (!found) continue
          if (
            found.type !== row.type ||
            found.description !== row.description ||
            found.ttl !== row.ttl ||
            found.records.join() !== row.records.join()
          )
            throw Error('DNS changed during cleanup')
          await req('DELETE', '/' + row.id)
        }
      }
    }
    return [
      ...writes.map(([method, , body]) => [method, body.type]),
      ...extra.map((row) => ['DELETE', row.type])
    ]
  }
