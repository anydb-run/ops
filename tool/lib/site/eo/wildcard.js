import { zoneOpen } from 'lib/cloud/tencent/edgeone/open.js'
import redirect from 'lib/cloud/tencent/edgeone/redirect.js'

export default async (file, zone, req, apply) => {
  const [client, ZoneId] = await zoneOpen(file, zone),
    name = '*.' + zone,
    { AccelerationDomains: hosts, TotalCount } =
      await client.DescribeAccelerationDomains({ ZoneId }),
    wild = hosts.find((row) => row.DomainName === name),
    { recordsets, metadata } = await req('GET', '?limit=500')
  if (
    hosts.length !== TotalCount ||
    metadata?.total_count > recordsets.length ||
    recordsets.length === 500
  )
    throw Error('Incomplete wildcard configuration')
  if (
    !wild?.Cname ||
    wild.DomainStatus !== 'online' ||
    !wild.Certificate?.List?.some(
      (item) =>
        item.Status === 'deployed' && Date.parse(item.ExpireTime) > Date.now()
    )
  )
    throw Error('Check EdgeOne wildcard hostname and certificate')
  const except = new Set(hosts.map((row) => row.DomainName))
  for (const row of recordsets)
    if (['A', 'AAAA', 'CNAME'].includes(row.type))
      except.add(row.name.replace(/\.$/, ''))
  except.delete(name)
  except.delete(zone)
  await redirect([client, ZoneId], zone, apply, [...except])
  return wild.Cname
}
