import domainMatch from 'lib/dns/domainMatch.js'
import list, { CAS_HOST, CAS_VER } from './list.js'

// The CDN uploader names certificates after the exact target and timestamp.
const owned = (domains, { Name, CommonName, Sans }) => {
  if (
    typeof Name !== 'string' ||
    !/^ops-.+-\d{13}$/.test(Name) ||
    !CommonName ||
    !Sans
  )
    return false
  const host = Name.slice(4, -14),
    names = [CommonName, ...Sans.split(',').map((s) => s.trim())]
  for (const domain of domains)
    if (
      domainMatch(domain, host) &&
      names.includes(domain) &&
      names.includes('*.' + domain) &&
      names.every((name) => name === domain || name === '*.' + domain)
    )
      return true
  return false
}

export default async (call, domains) => {
  if (!domains?.size) return
  for await (const page of list(call)) {
    for (const row of page) {
      if (!owned(domains, row)) continue
      try {
        await call(CAS_HOST, 'DeleteUserCertificate', CAS_VER, [
          ['CertId', row.CertificateId]
        ])
      } catch (err) {
        if (err.code !== 'CertInUse')
          console.warn('CAS deletion request failed')
      }
    }
  }
}
