import list from './list.js'

// Remember only certificates actually deployed by the managed EdgeOne route.
const deployed = async (client, zone, domain, now_ms) => {
    const { Zones, TotalCount } = await client.DescribeZones({
      Filters: [{ Name: 'zone-name', Values: [zone] }]
    })
    if (TotalCount === 0) return
    if (
      TotalCount !== 1 ||
      Zones?.length !== 1 ||
      Zones[0].ZoneName !== zone ||
      !Zones[0].ZoneId
    )
      throw Error('Ambiguous EdgeOne zone')
    const { AccelerationDomains: rows, TotalCount: count } =
      await client.DescribeAccelerationDomains({
        ZoneId: Zones[0].ZoneId,
        Filters: [{ Name: 'domain-name', Values: [domain] }]
      })
    if (count === 0) return
    if (count !== 1 || rows?.length !== 1 || rows[0].DomainName !== domain)
      throw Error('Ambiguous EdgeOne domain')
    const { DomainStatus, IdentificationStatus, Certificate } = rows[0]
    if (
      DomainStatus !== 'online' ||
      IdentificationStatus !== 'finished' ||
      rows[0].ComplianceRestrictions?.length ||
      !['eofreecert', 'eofreecert_manual'].includes(Certificate?.Mode) ||
      !Certificate.List?.length ||
      !Certificate.List.every(
        (c) =>
          c.CertId &&
          c.Status === 'deployed' &&
          Date.parse(c.ExpireTime) > now_ms
      )
    )
      return
    return new Set(Certificate.List.map((c) => c.CertId))
  },
  poll = async (client, tracked, pending) => {
    const [id, task] = pending,
      { DeleteTaskResult: rows } =
        await client.DescribeDeleteCertificatesTaskResult({ TaskIds: [task] })
    if (rows?.length !== 1 || rows[0].TaskId !== task || rows[0].CertId !== id)
      throw Error('Unexpected Tencent deletion result')
    const { Status } = rows[0]
    if (Status === 0) return [0, 0, tracked, pending]
    if (Status === 1) return [1, 0, tracked.filter((x) => x !== id), null]
    if (![2, 3, 4, 5].includes(Status))
      throw Error('Unknown Tencent deletion status')
    return [0, 1, tracked, null, Status]
  }

// One in-flight deletion per host. A pending task is always polled before scanning.
export default async (
  client,
  now_ms,
  { domain, zone, tracked = [], pending }
) => {
  if (pending) return poll(client, tracked, pending)
  const active = await deployed(client, zone, domain, now_ms)
  if (!active) return [0, 0, tracked, null]
  const retired = tracked.filter((id) => !active.has(id)),
    known = new Set(retired),
    eligible = ([id, , end, bound, managed, , , expired, names]) =>
      known.has(id) &&
      managed &&
      expired &&
      bound !== true &&
      end > 0 &&
      end <= now_ms &&
      names.length &&
      names.every((x) => x === domain),
    retained = new Set(active)
  let candidate
  for (let i = 0; i < retired.length; i += 20) {
    const ids = retired.slice(i, i + 20)
    for await (const page of list(client, undefined, known, false, ids)) {
      for (const row of page) {
        if (!ids.includes(row[0])) throw Error('Unexpected Tencent certificate')
        retained.add(row[0])
        if (!candidate && eligible(row)) candidate = row
      }
    }
  }
  const state = [...retained]
  if (!candidate) return [0, retired.length, state, null]
  const [id, , end] = candidate,
    { value: rows } = await list(client, undefined, known, false, [id]).next()
  if (
    rows?.length !== 1 ||
    rows[0][0] !== id ||
    rows[0][2] !== end ||
    !eligible(rows[0])
  )
    return [0, retired.length, state, null]
  // BoundResource can be absent. The service must enforce the final binding check.
  const { TaskId } = await client.DeleteCertificate({
    CertificateId: id,
    IsCheckResource: true
  })
  if (!TaskId) throw Error('Missing Tencent deletion task')
  return [0, retired.length - 1, state, [id, TaskId]]
}
