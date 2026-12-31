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
  lineSelect = (row_li, name, line, target) => {
    const found = row_li.filter(
      (row) =>
        row.name.toLowerCase() === name &&
        (row.line ?? LINE_DEFAULT) === line &&
        [A, AAAA, CNAME].includes(row.type)
    )
    for (const row of found) rowCheck(row, target)
    return found.sort((a, b) => a.id.localeCompare(b.id))
  },
  unchanged = (row, prev) =>
    row.id === prev.id &&
    row.line === prev.line &&
    row.type === prev.type &&
    row.description === prev.description &&
    row.ttl === prev.ttl &&
    row.weight === prev.weight &&
    row.records.toSorted().join() === prev.records.toSorted().join(),
  lineCheck = (snapshot, fresh, name, [line, target]) => {
    const prev_li = lineSelect(snapshot, name, line, target),
      row_li = lineSelect(fresh, name, line, target)
    if (
      row_li.length !== prev_li.length ||
      row_li.some((row, i) => !unchanged(row, prev_li[i]))
    )
      throw Error('DNS changed during verification')
  },
  same = (row, type, ip_li) =>
    row?.type === type &&
    row.ttl === TTL &&
    row.records.length === ip_li.length &&
    row.records
      .map((ip) => ipClean(ip, type === AAAA))
      .sort()
      .every((ip, i) => ip === ip_li[i]),
  plan = (
    snapshot,
    name,
    [line, target, [v4, v6], missing6],
    add,
    update,
    replace
  ) => {
    if (!v4.length) throw Error('Missing IPv4')
    const select = (row_li) => lineSelect(row_li, name, line, target),
      row_li = select(snapshot),
      alias_li = row_li.filter((r) => r.type === CNAME),
      a = row_li.find((r) => r.type === A) ?? alias_li[0],
      aaaa = row_li.find((r) => r.type === AAAA),
      // One empty answer cannot authorize deletion of any IPv6 record.
      extra_li = row_li.filter((r) => {
        if (r.type !== AAAA) return r !== a
        return v6.length ? r !== aaaa : missing6
      }),
      write = (row, type, records) => {
        if (!row) add(type, { line, ttl: TTL, records })
        else if (row.type === CNAME)
          replace(row.id, {
            name,
            line,
            type,
            records,
            ttl: TTL,
            description: OWNER
          })
        else
          update({
            id: row.id,
            weight: row.weight ?? null,
            ttl: TTL,
            records,
            description: OWNER
          })
      }
    if (alias_li.length > 1) throw Error('Multiple CNAME records')
    const change4 = !same(a, A, v4),
      change6 = v6.length && !same(aaaa, AAAA, v6)
    if (change4) write(a, A, v4)
    if (change6) write(aaaa, AAAA, v6)
    if (!change4 && !change6 && !extra_li.length) return

    // Recheck both the replacement and every deletion against the same fresh read.
    return (fresh) => {
      const check = select(fresh)
      if (
        !check.some((r) => (!a || r.id === a.id) && same(r, A, v4)) ||
        (v6.length &&
          !check.some((r) => (!aaaa || r.id === aaaa.id) && same(r, AAAA, v6)))
      )
        throw Error('DNS update pending')
      const allowed = new Set(check),
        id_li = []
      for (const row of extra_li) {
        const found = fresh.find((r) => r.id === row.id)
        if (!found) continue
        rowCheck(found, target)
        if (!allowed.has(found) || !unchanged(found, row))
          throw Error('DNS changed during cleanup')
        id_li.push(row.id)
      }
      return id_li
    }
  },
  changeCheck = async (beforeWrite, pair) => {
    let cause
    try {
      if ((await beforeWrite(pair)) === true) return
    } catch (error) {
      cause = error
    }
    const error = Error('HTTPS validation failed', { cause })
    error.code = UNVERIFIED
    throw error
  },
  flatRead = async (req, domain) => {
    const { recordsets: row_li, metadata } = await req(
      'GET',
      '?search_mode=equal&name=' +
        encodeURIComponent(domain + '.') +
        '&limit=' +
        MAX_ROW
    )
    if (
      !Array.isArray(row_li) ||
      metadata?.total_count > row_li.length ||
      row_li.length >= MAX_ROW
    )
      throw Error('Incomplete record list')
    return row_li
  }

// Only the exact apex and line may be changed. Replace a CNAME in place.
export const UNVERIFIED = 3,
  flatOpen = async ([ak, sk, endpoint], domain, signal) => {
    const zone = await hwZoneId(ak, sk, domain, endpoint, signal),
      base = '/v2.1/zones/' + zone + '/recordsets'
    return (method, path, body) =>
      hwDnsReq(ak, sk, method, base + path, body, endpoint, signal)
  },
  flatSync = async (req, domain, entry_li, beforeWrite, settle = 1200) => {
    const name = domain + '.',
      snapshot = await flatRead(req, domain),
      error_li = entry_li.map(() => null),
      create = new Map(),
      update_li = [],
      replace_li = [],
      delete_li = [],
      verify_li = entry_li.map((entry, i) => {
        try {
          return plan(
            snapshot,
            name,
            entry,
            (type, body) => {
              if (!create.has(type)) create.set(type, [])
              create.get(type).push([i, body])
            },
            (body) => update_li.push([i, body]),
            (id, body) => replace_li.push([i, id, body])
          )
        } catch (error) {
          error_li[i] = error
        }
      }),
      ready = ([i]) => !!verify_li[i] && !error_li[i],
      readFailure = (error) =>
        error_li.map((cause, i) => cause ?? (verify_li[i] ? error : null)),
      send = async (item_li, limit, method, path, body) => {
        const pending_li = item_li.filter(ready)
        for (let start = 0; start < pending_li.length; start += limit) {
          const batch_li = pending_li.slice(start, start + limit)
          try {
            await req(method, path, body(batch_li.map(([, value]) => value)))
          } catch (error) {
            for (const [i] of batch_li) error_li[i] = error
          }
        }
      }

    // Gate creation, replacement, batch updates and duplicate cleanup together.
    for (const [i, verify] of verify_li.entries()) {
      if (!verify) continue
      try {
        const [, , pair] = entry_li[i]
        await changeCheck(beforeWrite, pair)
      } catch (error) {
        error_li[i] = error
        verify_li[i] = undefined
      }
    }
    // A probe may take seconds. Revalidate ownership once per zone before PUT/POST.
    const writing =
      replace_li.some(ready) ||
      update_li.some(ready) ||
      [...create.values()].some((item_li) => item_li.some(ready))
    if (writing) {
      let fresh
      try {
        fresh = await flatRead(req, domain)
      } catch (error) {
        return readFailure(error)
      }
      verify_li.forEach((verify, i) => {
        if (!verify) return
        try {
          lineCheck(snapshot, fresh, name, entry_li[i])
        } catch (error) {
          error_li[i] = error
        }
      })
    }
    // Batch updates cannot change a record's type. Convert managed aliases first.
    for (const [i, id, body] of replace_li) {
      if (!verify_li[i] || error_li[i]) continue
      try {
        await req('PUT', '/' + id, body)
      } catch (error) {
        error_li[i] = error
      }
    }
    await send(update_li, 50, 'PUT', '', (recordsets) => ({ recordsets }))
    for (const [type, item_li] of create)
      await send(item_li, 50, 'POST', '/batch/lines', (lines) => ({
        name,
        type,
        description: OWNER,
        lines
      }))
    if (!verify_li.some((verify, i) => verify && !error_li[i])) return error_li
    if (settle && writing)
      await new Promise((resolve) => setTimeout(resolve, settle))
    let fresh
    try {
      fresh = await flatRead(req, domain)
    } catch (error) {
      return readFailure(error)
    }
    verify_li.forEach((verify, i) => {
      if (!verify || error_li[i]) return
      try {
        for (const id of verify(fresh)) delete_li.push([i, id])
      } catch (error) {
        error_li[i] = error
      }
    })
    await send(delete_li, 100, 'DELETE', '', (recordset_ids) => ({
      recordset_ids
    }))
    return error_li
  }
