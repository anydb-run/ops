import { certFingerprint } from 'lib/acme/x509.js'
import esaSite from './esaSite.js'

const fpNorm = (value) => value?.replaceAll(':', '').toLowerCase()

export const certList = async (call, site_id) => {
    const out_li = []
    for (let page = 1; ; ++page) {
      const { Result: row_li = [], TotalCount: count } = await call(
        'ListCertificates',
        [
          ['SiteId', site_id],
          ['PageNumber', page],
          ['PageSize', 20]
        ]
      )
      out_li.push(...row_li)
      if (out_li.length === count) return out_li
      if (!row_li.length || !(out_li.length < count))
        throw new Error('Incomplete certificate list')
    }
  },
  certSync = async (call, domain, crt, key) => {
    const { SiteId: site_id, Status: status } = await esaSite(call, domain)
    if (status !== 'active') throw new Error('ESA site inactive')
    const name = 'ops-' + domain,
      fp = await certFingerprint(crt),
      row_li = await certList(call, site_id),
      owned_li = row_li.filter(
        (row) => row.Name === name && row.Type === 'upload'
      )
    if (row_li.some((row) => fpNorm(row.FingerprintSha256) === fp))
      return [0, 0, 1]
    if (owned_li.length > 1 || (owned_li.length && !owned_li[0].Id))
      throw new Error('Ambiguous ESA certificate')
    await call(
      'SetCertificate',
      [
        ['SiteId', site_id],
        ['Type', 'upload'],
        ['Name', name],
        ['Id', owned_li[0]?.Id],
        ['Certificate', crt],
        ['PrivateKey', key]
      ],
      'FORM'
    )
    return [1, 0, 0]
  }
