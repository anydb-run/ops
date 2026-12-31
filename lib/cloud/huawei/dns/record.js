import { isIPv4, isIPv6 } from 'node:net'
import { isDeepStrictEqual } from 'node:util'
import { hwDnsReq, hwZoneId } from 'lib/cloud/huawei/dnsFetch.js'
import {
  domainClean,
  dotEnsure,
  txtFormat,
  valueFormat
} from 'lib/dns/record.js'
import { LINE_DEFAULT, LINE_LI } from 'conf/cloud/huawei/dns.js'
import order from 'lib/dns/order.js'
import until from 'lib/retry/until.js'

const MANAGED = 'ops-site',
  MANAGED_MAIL = 'ops-mail',
  SET_TYPE_LI = ['A', 'AAAA', 'CNAME', 'MX', 'NS', 'TXT'],
  managed = (row, owner = MANAGED) =>
    row.description === MANAGED ||
    row.description === 'ops-esa' ||
    row.description === MANAGED_MAIL ||
    row.description === owner,
  ipv4Norm = (raw) => {
    const ip = String(raw).trim()
    if (!isIPv4(ip)) throw new Error('Invalid IPv4 address: ' + raw)
    return ip
  },
  ipv6Norm = (raw) => {
    const ip = String(raw).trim()
    if (!isIPv6(ip)) throw new Error('Invalid IPv6 address: ' + raw)
    return new URL('https://[' + ip + ']/').hostname.slice(1, -1)
  },
  itemNorm = (type, raw) => {
    if (type === 'TXT') return txtFormat(raw)
    if (type === 'CNAME' || type === 'NS') return domainClean(raw)
    if (type === 'MX') return valueFormat('MX', raw).toLowerCase()
    if (type === 'A') return String(raw).trim()
    if (type === 'AAAA') {
      const ip = String(raw).trim()
      return isIPv6(ip) ? ipv6Norm(ip) : ip.toLowerCase()
    }
    return String(raw).trim()
  },
  desiredList = (type, value_or_li) => {
    const raw_li = Array.isArray(value_or_li)
      ? value_or_li
      : value_or_li !== undefined && value_or_li !== ''
        ? [value_or_li]
        : []
    if (!raw_li.length) return []
    if (type === 'TXT') return [...new Set(raw_li.map(txtFormat))]
    if (type === 'CNAME') {
      if (raw_li.length > 1) throw new Error('CNAME supports a single target')
      return [dotEnsure(raw_li[0])]
    }
    if (type === 'NS') return [...new Set(raw_li.map(dotEnsure))]
    if (type === 'MX')
      return [...new Set(raw_li.map((v) => valueFormat('MX', v)))]
    if (type === 'A') return [...new Set(raw_li.map(ipv4Norm))]
    if (type === 'AAAA') return [...new Set(raw_li.map(ipv6Norm))]
    throw new Error('Unsupported DNS record type: ' + type)
  },
  recordRead = async (req, fqdn, line = LINE_DEFAULT) => {
    const { recordsets: row_li, metadata } = await req(
      'GET',
      '?search_mode=equal&name=' + encodeURIComponent(fqdn) + '&limit=500'
    )
    if (metadata?.total_count > row_li.length || row_li.length === 500)
      throw new Error('Incomplete DNS response')
    return row_li.filter(
      (row) =>
        row.name.toLowerCase() === fqdn && (row.line ?? LINE_DEFAULT) === line
    )
  },
  recordCheck = (row_li, origin) => {
    if (
      row_li.some(
        (row) =>
          row.default ||
          row.status !== 'ACTIVE' ||
          (row.weight != null &&
            !(
              row.weight === 1 &&
              row_li.length === 1 &&
              (managed(row) ||
                (origin && row.type === 'CNAME' && cnameMatch(row, origin)))
            )) ||
          row.health_check_id ||
          row.alias_target ||
          !row.records?.length
      )
    )
      throw new Error('Conflicting or pending DNS record')
  },
  userRecord = async (req, fqdn, type, line) =>
    (await recordRead(req, fqdn, line)).filter((row) => {
      if (row.type === type) return true
      if (
        row.type === 'CNAME' ||
        (type === 'CNAME' && !['NS', 'SOA', 'MX', 'TXT'].includes(row.type))
      )
        throw new Error('Conflicting DNS record type')
      return false
    }),
  cnameMatch = (row, target) =>
    row.records.every((item) => domainClean(item) === target),
  cnameKeep = (row_li, target, origin) => {
    let keep
    for (const row of row_li) {
      if (cnameMatch(row, target)) {
        if (!keep || (!managed(keep) && managed(row))) keep = row
      } else if (!managed(row) && !(origin && cnameMatch(row, origin)))
        throw new Error('Unmanaged DNS target')
    }
    return keep ?? row_li[0]
  },
  // Require the full set of values before removing any sibling.
  valueMatch = (row, desired_li) => {
    if (!row || row.records.length !== desired_li.length) return false
    if (row.type === 'CNAME') return cnameMatch(row, domainClean(desired_li[0]))
    const found = new Set(row.records.map((item) => itemNorm(row.type, item)))
    return desired_li.every((item) => found.has(itemNorm(row.type, item)))
  },
  duplicateClean = async (req, fqdn, row, extra_li, desired_li) => {
    const current_li = await until(
      userRecord.bind(null, req, fqdn, row.type, row.line),
      (list) => {
        const kept = list.find((item) => item.id === row.id)
        return kept?.status === 'ACTIVE' && valueMatch(kept, desired_li)
      },
      'DNS update pending'
    )
    recordCheck(current_li)
    const current_map = new Map(current_li.map((item) => [item.id, item])),
      pending_li = extra_li.filter((item) => current_map.has(item.id))
    if (
      current_map.size !== current_li.length ||
      pending_li.some(
        (item) => !isDeepStrictEqual(current_map.get(item.id), item)
      )
    )
      throw new Error('DNS record changed during cleanup')
    for (const item of pending_li) await req('DELETE', '/' + item.id)
  },
  recordPlan = async (req, name, type, value, origin, line = LINE_DEFAULT) => {
    const fqdn = dotEnsure(name),
      row_li = await userRecord(req, fqdn, type, line)
    recordCheck(row_li, origin)
    order(row_li, 'id')
    const txt = type === 'TXT',
      row = txt ? row_li[0] : cnameKeep(row_li, domainClean(value), origin),
      extra_li = row_li.filter((item) => item !== row),
      desired_li = txt
        ? [
            ...new Set([
              ...row_li.flatMap((item) => item.records.map(txtFormat)),
              txtFormat(value)
            ])
          ]
        : [dotEnsure(value)],
      changed = !valueMatch(row, desired_li)
    if (!changed && !extra_li.length) return
    if (
      extra_li.some(
        (item) =>
          item.tags?.length ||
          (item.description &&
            !managed(item) &&
            item.description !== row.description)
      )
    )
      throw new Error('Conflicting DNS metadata')
    return async () => {
      if (changed) {
        const body = {
          name: fqdn,
          line,
          type,
          ttl: row?.ttl ?? 300,
          records: desired_li,
          description: txt && row ? row.description : MANAGED
        }
        if (row) await req('PUT', '/' + row.id, body)
        else await req('POST', '', body)
      }
      if (extra_li.length)
        await duplicateClean(req, fqdn, row, extra_li, desired_li)
    }
  },
  recordSetPlan = async (
    req,
    name,
    type,
    value_or_li,
    line = LINE_DEFAULT,
    opts = {}
  ) => {
    const owner = opts.owner ?? MANAGED_MAIL,
      fqdn = dotEnsure(domainClean(name)),
      desired_li = desiredList(type, value_or_li),
      row_li = await userRecord(req, fqdn, type, line)
    recordCheck(row_li)
    order(row_li, 'id')
    if (!desired_li.length) {
      if (!row_li.length) return
      if (
        row_li.some(
          (item) =>
            item.tags?.length || (item.description && !managed(item, owner))
        )
      )
        throw new Error('Conflicting DNS metadata')
      return async () => {
        for (const item of row_li) await req('DELETE', '/' + item.id)
      }
    }
    const row = row_li[0],
      extra_li = row_li.slice(1),
      ttl = opts.ttl ?? row?.ttl ?? 300,
      changed =
        !valueMatch(row, desired_li) || (opts.ttl != null && row?.ttl !== ttl)
    if (!changed && !extra_li.length) return
    if (
      (changed &&
        row &&
        (row.tags?.length || (row.description && !managed(row, owner)))) ||
      extra_li.some(
        (item) =>
          item.tags?.length ||
          (item.description &&
            !managed(item, owner) &&
            item.description !== row?.description)
      )
    )
      throw new Error('Conflicting DNS metadata')
    return async () => {
      if (changed) {
        const body = {
          name: fqdn,
          line,
          type,
          ttl,
          records: desired_li,
          description: owner
        }
        if (row) await req('PUT', '/' + row.id, body)
        else await req('POST', '', body)
      }
      if (extra_li.length)
        await duplicateClean(req, fqdn, row, extra_li, desired_li)
    }
  }

export const dnsLineEmpty = async (req, name, line) => {
    const rows = await recordRead(req, dotEnsure(name), line)
    if (rows.some((row) => ['A', 'AAAA', 'CNAME'].includes(row.type)))
      throw Error('Check existing DNS records before disabling this line')
  },
  dnsOpen = async (domain, acct) => {
    const ak = acct[0],
      sk = acct[1],
      zone = await hwZoneId(ak, sk, domain, acct[2])
    return (method, path, body) =>
      hwDnsReq(
        ak,
        sk,
        method,
        '/v2.1/zones/' + zone + '/recordsets' + path,
        body,
        acct[2]
      )
  },
  dnsSync = async (req, record_li, apply, origin) => {
    const name_set = new Set(
      record_li.map(([name, , , line = LINE_DEFAULT]) => {
        if (!LINE_LI.includes(line)) throw new Error('Invalid DNS line')
        return domainClean(name) + '/' + line
      })
    )
    if (name_set.size !== record_li.length)
      throw new Error('Duplicate DNS target')
    const plan_li = (
      await Promise.all(
        record_li.map(([name, type, value, line]) =>
          recordPlan(req, name, type, value, origin, line)
        )
      )
    ).filter(Boolean)
    if (plan_li.length) console.log('DNS changes: ' + plan_li.length)
    if (apply) for (const write of plan_li) await write()
    return plan_li.length
  },
  dnsRecordSync = async (req, record_li, apply, opts = {}) => {
    const key_set = new Set(
      record_li.map(([name, raw_type, , line = LINE_DEFAULT]) => {
        const type = String(raw_type).trim().toUpperCase()
        if (!SET_TYPE_LI.includes(type))
          throw new Error('Unsupported DNS record type: ' + raw_type)
        if (!LINE_LI.includes(line)) throw new Error('Invalid DNS line')
        return domainClean(name) + '\0' + type + '\0' + line
      })
    )
    if (key_set.size !== record_li.length)
      throw new Error('Duplicate DNS target')
    const plan_li = (
      await Promise.all(
        record_li.map(([name, raw_type, value_or_li, line = LINE_DEFAULT]) =>
          recordSetPlan(
            req,
            name,
            String(raw_type).trim().toUpperCase(),
            value_or_li,
            line,
            opts
          )
        )
      )
    ).filter(Boolean)
    if (plan_li.length) console.log('DNS changes: ' + plan_li.length)
    if (apply) for (const write of plan_li) await write()
    return plan_li.length
  }
