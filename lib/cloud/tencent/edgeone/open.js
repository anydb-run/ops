import { teo } from 'tencentcloud-sdk-nodejs-teo'
import { configLoad } from 'lib/conf.js'

export const clientOpen = async (file) => {
    const {
      default: [secretId, secretKey]
    } = await configLoad(file)
    return new teo.v20220901.Client({
      credential: { secretId, secretKey },
      region: '',
      profile: { httpProfile: { reqTimeout: 20 } }
    })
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
  zoneOpen = async (file, zone) => {
    const client = await clientOpen(file)
    return [client, await zoneGet(client, zone)]
  }
