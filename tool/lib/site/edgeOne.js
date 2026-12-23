import { connect } from 'node:tls'
import { teo } from 'tencentcloud-sdk-nodejs-teo'
import until from '../esa/until.js'
import edgeCert from './edgeCert.js'
import { configLoad } from './load.js'

// A virtual-hosted S3 origin preserves object paths without a shared rewrite rule.
const originHost = (endpoint) => {
    const { hostname, pathname } = new URL(endpoint),
      bucket = pathname.slice(1)
    if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket))
      throw Error('EdgeOne HTTPS requires a DNS-compatible bucket without dots')
    return bucket + '.' + hostname
  },
  zoneGet = async (client, zone) => {
    const { Zones, TotalCount } = await client.DescribeZones({
      Filters: [{ Name: 'zone-name', Values: [zone] }]
    })
    const [site] = Zones
    if (
      TotalCount !== 1 ||
      site.ZoneName !== zone ||
      site.Type !== 'partial' ||
      site.CnameStatus !== 'finished' ||
      site.ActiveStatus !== 'active' ||
      site.Paused ||
      !['global', 'mainland'].includes(site.Area)
    )
      throw Error('Expected one verified mainland EdgeOne zone')
    return site.ZoneId
  },
  domainGet = async (client, ZoneId, name) => {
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

export const edgeHost = async (
  client,
  zone,
  name,
  endpoint,
  apply,
  req,
  wait
) => {
  const ZoneId = await zoneGet(client, zone),
    origin = originHost(endpoint),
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
  if (wait && apply)
    return until(
      read,
      (result) => result !== null,
      'EdgeOne pending, default route retained',
      true
    )
  const result = await read()
  if (result === null) console.warn('EdgeOne certificate pending')
  return result ?? undefined
}

// Check the edge directly with the customer SNI before changing the mainland route.
const edgeTls = (host, servername) =>
  new Promise((resolve) => {
    const finish = (ok) => {
        socket.destroy()
        resolve(ok)
      },
      socket = connect(
        { host, servername, port: 443, rejectUnauthorized: true },
        () => finish(socket.authorized)
      )
    socket.once('error', () => finish(false))
    socket.setTimeout(8000, () => finish(false))
  })

export default async (file, zone, name, endpoint, apply, req, wait) => {
  const {
      default: [secretId, secretKey]
    } = await configLoad(file),
    client = new teo.v20220901.Client({
      credential: { secretId, secretKey },
      region: '',
      profile: { httpProfile: { reqTimeout: 20 } }
    })
  try {
    const target = await edgeHost(
      client,
      zone,
      name,
      endpoint,
      apply,
      req,
      wait
    )
    if (target && apply) {
      const check = () => edgeTls(target, name)
      if (wait) await until(check, Boolean, 'EdgeOne TLS not ready')
      else if (!(await check())) throw Error('EdgeOne TLS not ready')
    }
    return target
  } catch (e) {
    if (e?.code && /ICP/i.test(e.code)) {
      console.warn('EdgeOne requires ICP registration, keeping default routing')
      return
    }
    // SDK errors can contain full signed request details. Never print them.
    const code = e?.code
    throw Error(
      typeof code === 'string' && /^[A-Za-z]+(?:[.][A-Za-z]+)+$/.test(code)
        ? 'EdgeOne request failed (' + code + ')'
        : 'Check EdgeOne origin, verification and TLS settings'
    )
  }
}
