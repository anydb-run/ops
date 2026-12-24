import { isDeepStrictEqual } from 'node:util'
import domainClean from 'lib/dns/domainClean.js'
import order from 'lib/dns/order.js'
import until from 'lib/retry/until.js'

const POLICY = 'follow_origin_domain',
  target = (row, zone) => {
    const value = domainClean(row.RecordCname)
    if (
      !value.endsWith('.' + zone) ||
      !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(value)
    )
      throw new Error('Invalid ESA CNAME')
    return value
  },
  sourceType = (origin) =>
    origin.endsWith('.backblazeb2.com') ? 'Domain' : 'OSS',
  ready = (row) =>
    row?.Proxied === true && row.HostPolicy === POLICY && row.BizName === 'web',
  matches = (row, origin) =>
    ready(row) &&
    row.RecordSourceType === sourceType(origin) &&
    domainClean(row.Data.Value) === origin,
  content = ({
    RecordId: _id,
    CreateTime: _create,
    UpdateTime: _update,
    ...data
  }) => data,
  recordRead = async (call, site_id, name) => {
    const { Records: row_li = [], TotalCount: count } = await call(
      'ListRecords',
      [
        ['SiteId', site_id],
        ['RecordName', name],
        ['RecordMatchType', 'exact']
      ]
    )
    if (
      count !== row_li.length ||
      row_li.some(
        (row) =>
          row.SiteId !== site_id ||
          domainClean(row.RecordName) !== name ||
          row.RecordType !== 'CNAME' ||
          !(row.RecordSourceType === 'OSS'
            ? row.AuthConf?.AuthType === 'public'
            : row.RecordSourceType === 'Domain' &&
              /^f[0-9]+\.backblazeb2\.com$/.test(row.Data?.Value)) ||
          !row.Data?.Value
      )
    )
      throw new Error('Conflicting ESA record')
    return order(row_li, 'RecordId')
  },
  recordCheck = (row_li, zone) => {
    const [row, ...extra_li] = row_li
    if (row?.Proxied) target(row, zone)
    if (!extra_li.length) return
    const expected = content(row)
    if (
      !ready(row) ||
      extra_li.some((item) => !isDeepStrictEqual(content(item), expected))
    )
      throw new Error('Conflicting ESA records')
  },
  recordWrite = (call, site_id, name, origin, row) => {
    const id_li = row
      ? [['RecordId', row.RecordId]]
      : [
          ['SiteId', site_id],
          ['RecordName', name]
        ]
    return call(
      row ? 'UpdateRecord' : 'CreateRecord',
      [
        ...id_li,
        ['Type', 'CNAME'],
        ['Proxied', true],
        ['Ttl', 1],
        ['SourceType', sourceType(origin)],
        ['BizName', 'web'],
        ['Data', JSON.stringify({ Value: origin })],
        ['HostPolicy', POLICY],
        ...(sourceType(origin) === 'OSS'
          ? [['AuthConf', JSON.stringify({ AuthType: 'public' })]]
          : [])
      ],
      'POST'
    )
  },
  recordSync = async (call, site_id, name, origin, row_li, apply) => {
    const [row, ...extra_li] = row_li,
      read = recordRead.bind(null, call, site_id, name)
    let current = row
    if (extra_li.length) {
      console.log('ESA duplicate records: ' + extra_li.length)
      if (apply) {
        if (!isDeepStrictEqual(await read(), row_li))
          throw new Error('ESA records changed during cleanup')
        for (const extra of extra_li)
          await call('DeleteRecord', [['RecordId', extra.RecordId]], 'POST')
        const [kept] = await until(
          read,
          (list) => list.length === 1 && list[0].RecordId === row.RecordId,
          'ESA cleanup pending'
        )
        current = kept
      }
    }
    if (matches(current, origin)) return current
    console.log(current ? 'ESA update' : 'ESA create')
    if (!apply) return
    await recordWrite(call, site_id, name, origin, current)
    const [updated] = await until(
      read,
      (list) =>
        list.length === 1 &&
        (!row || list[0].RecordId === row.RecordId) &&
        matches(list[0], origin) &&
        list[0].RecordCname,
      'ESA record pending'
    )
    return updated
  }

export default async (call, site_id, zone, name_li, origin, apply) => {
  if (
    !zone ||
    !origin ||
    name_li.includes(origin) ||
    origin.endsWith('.' + zone)
  )
    throw new Error('Missing or invalid edge origin')
  const group_li = await Promise.all(
      name_li.map((name) => recordRead(call, site_id, name))
    ),
    record_li = []
  for (const row_li of group_li) recordCheck(row_li, zone)
  for (const [i, name] of name_li.entries()) {
    const row = await recordSync(
      call,
      site_id,
      name,
      origin,
      group_li[i],
      apply
    )
    if (row) record_li.push([name, 'CNAME', target(row, zone)])
  }
  return record_li
}
