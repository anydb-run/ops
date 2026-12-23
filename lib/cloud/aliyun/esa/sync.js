import { certFingerprint } from 'lib/acme/x509.js'
import esaSite from '../esaSite.js'
import list from './list.js'

export default async (call, domain, crt, key) => {
  const { SiteId: site_id, Status: status } = await esaSite(call, domain)
  if (status !== 'active') throw new Error('ESA site inactive')
  const name = 'ops-' + domain,
    fp = await certFingerprint(crt)
  let owned_id,
    count = 0
  for await (const page of list(call, site_id)) {
    for (const [id, fingerprint, , , , , upload_name] of page) {
      if (fingerprint === fp) return [0, 0, 1]
      if (upload_name === name) {
        ++count
        owned_id = id
      }
    }
  }
  if (count > 1 || (count && !owned_id))
    throw Error('Ambiguous ESA certificate')
  await call(
    'SetCertificate',
    [
      ['SiteId', site_id],
      ['Type', 'upload'],
      ['Name', name],
      ['Id', owned_id],
      ['Certificate', crt],
      ['PrivateKey', key]
    ],
    'FORM'
  )
  return [1, 0, 0]
}
