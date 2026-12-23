import list from './list.js'

// Require a working replacement for the exact managed hostname.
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
        c.CertId && c.Status === 'deployed' && Date.parse(c.ExpireTime) > now_ms
    )
  )
    return
  return new Set(Certificate.List.map((c) => c.CertId))
}

export default async (client, now_ms, { domain, zone }) => {
  const active = await deployed(client, zone, domain, now_ms)
  if (!active) return
  const eligible = ([id, , end, bound, , , alias, expired, names, source]) =>
    id &&
    !active.has(id) &&
    expired &&
    end > 0 &&
    end <= now_ms &&
    bound !== true &&
    names.length &&
    names.every((name) => name === domain) &&
    (alias === 'ops-' + domain || source === 'edgeone')
  for await (const page of list(client, undefined, undefined, true, {
    SearchKey: domain,
    CertificateStatus: [3]
  })) {
    for (const row of page) {
      if (!eligible(row)) continue
      const [id] = row,
        { value: fresh } = await list(client, undefined, undefined, false, {
          CertIds: [id]
        }).next()
      if (fresh?.length !== 1 || fresh[0][0] !== id || !eligible(fresh[0]))
        continue
      // Ask SSL to enforce resource binding checks. Never persist or poll its task ID.
      await client.DeleteCertificate({
        CertificateId: id,
        IsCheckResource: true
      })
    }
  }
}
