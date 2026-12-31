import edgeReady from 'lib/dns/edgeReady.js'
import resolve from 'lib/dns/resolve.js'
import { clientOpen, zoneGet } from 'lib/cloud/tencent/edgeone/open.js'
import until from 'lib/retry/until.js'
import edgeCert from './edgeCert.js'
import { bucketName } from 'conf/site/_/base.js'

// Dotted buckets require path-style HTTPS to match the storage certificate.
const domainGet = async (client, ZoneId, name) => {
  const { AccelerationDomains = [], TotalCount } =
    await client.DescribeAccelerationDomains({
      ZoneId,
      Filters: [{ Name: 'domain-name', Values: [name] }]
    })
  if (
    TotalCount !== AccelerationDomains.length ||
    TotalCount > 1 ||
    (TotalCount === 1 && AccelerationDomains[0].DomainName !== name)
  )
    throw Error('Unexpected EdgeOne hostname response')
  return AccelerationDomains[0]
}

export const originHost = (endpoint, name) => {
    const { hostname, pathname } = new URL(endpoint),
      bucket = pathname.slice(1)
    if (bucket === bucketName(name)) return hostname
    if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket))
      throw Error('EdgeOne HTTPS requires a DNS-compatible bucket without dots')
    return bucket + '.' + hostname
  },
  edgeHost = async (client, zone, name, endpoint, apply, req, wait, entry) => {
    const ZoneId = await zoneGet(client, zone),
      origin = originHost(endpoint, name),
      certificateReady = edgeCert(client, ZoneId, name, zone, req, apply)
    let row = await domainGet(client, ZoneId, name)
    if (!row) {
      console.log('EdgeOne create HTTPS origin')
      if (!apply) return
      await client.CreateAccelerationDomain({
        ZoneId,
        DomainName: name,
        OriginProtocol: 'HTTPS',
        HttpsOriginPort: 443,
        OriginInfo: {
          OriginType: 'IP_DOMAIN',
          Origin: origin,
          HostHeader: origin
        }
      })
      row = await domainGet(client, ZoneId, name)
    }
    const read = async () => {
      const current = row ?? (await domainGet(client, ZoneId, name))
      row = null
      if (!current) return null
      if (
        !['online', 'process'].includes(current.DomainStatus) ||
        current.ComplianceRestrictions?.length
      ) {
        console.warn(
          current.ComplianceRestrictions?.some(
            (x) => x.Reason === 'ICP_RECORD_REQUIRED'
          )
            ? 'EdgeOne requires ICP registration'
            : 'EdgeOne hostname unavailable, keeping default routing'
        )
        return
      }
      const detail = current.OriginDetail
      if (
        detail?.OriginType !== 'IP_DOMAIN' ||
        detail.Origin !== origin ||
        detail.HostHeader !== origin ||
        current.OriginProtocol !== 'HTTPS' ||
        current.HttpsOriginPort !== 443 ||
        detail.BackupOrigin
      )
        throw Error('Conflicting EdgeOne origin')
      if (
        !(await certificateReady(current.Certificate)) ||
        current.DomainStatus !== 'online' ||
        current.IdentificationStatus !== 'finished'
      ) {
        return null
      }
      if (
        !current.Cname ||
        current.Cname === name ||
        !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(
          current.Cname
        )
      )
        throw Error('Invalid EdgeOne CNAME')
      return current.Cname
    }
    const sync = async (target) => {
      if (target && (entry || origin === new URL(endpoint).hostname)) {
        const { default: configure } = await import('./eo/rule_li.js')
        await configure(client, ZoneId, name, name !== zone, apply, entry)
      }
      return target
    }
    if (wait && apply)
      return sync(
        await until(
          read,
          (result) => result !== null,
          'EdgeOne pending, default route retained',
          true
        )
      )
    const result = await read()
    if (result === null) console.warn('EdgeOne certificate pending')
    return sync(result ?? undefined)
  }

export default async (
  file,
  zone,
  name,
  endpoint,
  apply,
  req,
  wait,
  entry = '',
  subnet = ''
) => {
  const client = await clientOpen(file),
    safe_msg_set = new Set([
      'Conflicting EdgeOne origin',
      'Invalid EdgeOne CNAME',
      'EdgeOne HTTPS not ready',
      'Check EdgeOne certificate status',
      'Preserving conflicting EdgeOne validation record',
      'Unexpected EdgeOne hostname response',
      'EdgeOne HTTPS requires a DNS-compatible bucket without dots'
    ])
  try {
    const target = await edgeHost(
      client,
      zone,
      name,
      endpoint,
      apply,
      req,
      wait,
      entry
    )
    if (target && apply) {
      const [hosts] = subnet
        ? await resolve(target, subnet, AbortSignal.timeout(10000))
        : [[target]]
      const check = async () => {
        const result = await Promise.all(
          hosts.map((host) => edgeReady(host, name, name !== zone))
        )
        return result.length > 0 && result.every(Boolean)
      }
      if (wait) await until(check, Boolean, 'EdgeOne HTTPS not ready')
      else if (!(await check())) throw Error('EdgeOne HTTPS not ready')
    }
    return target
  } catch (e) {
    if (e?.code && /ICP/i.test(e.code)) {
      console.warn('EdgeOne requires ICP registration, keeping default routing')
      return
    }
    if (safe_msg_set.has(e?.message)) throw e
    // SDK errors can contain full signed request details. Never print them.
    const code = e?.code
    throw Error(
      typeof code === 'string' && /^[A-Za-z]+(?:[.][A-Za-z]+)+$/.test(code)
        ? 'EdgeOne request failed (' + code + ')'
        : 'Check EdgeOne origin, verification and TLS settings'
    )
  }
}
