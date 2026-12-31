import read from '@1-/read'
import { configLoad } from 'lib/conf.js'
import { zoneOpen } from 'lib/cloud/cloudflare/zone.js'
import cacheToken from 'lib/cloud/cloudflare/cacheToken.js'
import { CF_CACHE } from 'conf/s3dist/purge.js'

// Only the explicit provisioning command supplies save. Deployment is read-only.
export default async (file, save) => {
  const { ACCOUNT } = await configLoad(file),
    { CF_ID, CF_MAIL, CF_GLOBAL_KEY } = await configLoad(ACCOUNT),
    [, , zone] = await zoneOpen(file)
  let token
  if (!save || (await Bun.file(CF_CACHE).exists())) {
    const [expected, value] = JSON.parse(await read(CF_CACHE))
    if (expected !== zone || typeof value !== 'string' || !value)
      throw Error('Mismatched Cloudflare purge token')
    token = value
  }
  const value = await cacheToken(
    [CF_MAIL, CF_GLOBAL_KEY],
    CF_ID,
    zone,
    'ops-s3dist-purge',
    token,
    save?.bind(null, zone)
  )
  return [zone, value]
}
