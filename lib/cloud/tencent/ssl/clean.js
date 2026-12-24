import list from './list.js'
import api from '../api.js'

const zoneId = async (client, zone) => {
    const { Zones, TotalCount } = await client.DescribeZones({
      Filters: [{ Name: 'zone-name', Values: [zone] }]
    })
    if (
      TotalCount !== 1 ||
      Zones?.length !== 1 ||
      Zones[0].ZoneName !== zone ||
      !Zones[0].ZoneId
    )
      throw Error('Ambiguous EdgeOne zone')
    return Zones[0].ZoneId
  },
  deployed = async (client, ZoneId, domain, now_ms) => {
    const { AccelerationDomains: rows, TotalCount } =
      await client.DescribeAccelerationDomains({
        ZoneId,
        Filters: [{ Name: 'domain-name', Values: [domain] }]
      })
    if (TotalCount !== 1 || rows?.length !== 1 || rows[0].DomainName !== domain)
      return
    const {
      DomainStatus,
      IdentificationStatus,
      Certificate,
      ComplianceRestrictions
    } = rows[0]
    if (
      DomainStatus !== 'online' ||
      IdentificationStatus !== 'finished' ||
      ComplianceRestrictions?.length ||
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
  candidate = ([id, end, bound, domain], time) => {
    if (id && domain && end > 0 && end <= time && bound !== true) return domain
  },
  cleanAccount = async (client, time, domains) => {
    const zones = new Map(),
      active = new Map()
    for await (const page of list(client)) {
      for (const row of page) {
        const domain = candidate(row, time),
          zone = domains.get(domain)
        if (!zone) continue
        try {
          if (!zones.has(zone)) zones.set(zone, await zoneId(client, zone))
          if (!active.has(domain))
            active.set(
              domain,
              await deployed(client, zones.get(zone), domain, time)
            )
          const ids = active.get(domain),
            [id] = row
          if (!ids || ids.has(id)) continue
          const { value: fresh } = await list(client, id).next()
          if (
            fresh?.length !== 1 ||
            fresh[0][0] !== id ||
            candidate(fresh[0], time) !== domain
          )
            continue
          // SSL checks all cloud bindings asynchronously. Never disable the check.
          await client.DeleteCertificate({
            CertificateId: id,
            IsCheckResource: true
          })
        } catch {
          console.warn('SSL candidate check or deletion failed')
        }
      }
    }
  }

export default async (time, [accounts, scopes], connect = api) => {
  const groups = new Map()
  for (const [index, zone, domain] of scopes) {
    if (!groups.has(index)) groups.set(index, new Map())
    groups.get(index).set(domain, zone)
  }
  for (const [index, domains] of groups) {
    try {
      await cleanAccount(connect(...accounts[index]), time, domains)
    } catch {
      console.warn('SSL inventory failed')
    }
  }
}
