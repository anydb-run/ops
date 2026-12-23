import domainMatch from 'lib/dns/domainMatch.js'
import list, { CAS_HOST, CAS_VER } from './list.js'

const isBoundErr = (err) => {
  const code = String(err?.code ?? '').toLowerCase(),
    msg = String(err?.message ?? '').toLowerCase()
  return (
    code.includes('inuse') ||
    code.includes('bound') ||
    code.includes('using') ||
    msg.includes('in use') ||
    msg.includes('bound') ||
    msg.includes('using')
  )
}

export default async (callFn, now_ms = Date.now(), managed_ids, domain) => {
  let deleted = 0,
    skipped = 0
  for await (const page of list(callFn, null, managed_ids, true)) {
    for (const [id, , end_ms, bound, managed, , name] of page) {
      const cert_id = Number(id)
      if (
        !Number.isSafeInteger(cert_id) ||
        cert_id <= 0 ||
        !(end_ms > 0 && end_ms <= now_ms) ||
        bound !== false ||
        (domain &&
          (!/-\d{13}$/.test(name) ||
            !domainMatch(domain, name.slice(0, -14)))) ||
        (managed_ids && !managed)
      ) {
        ++skipped
        continue
      }
      try {
        await callFn(CAS_HOST, 'DeleteUserCertificate', CAS_VER, [
          ['CertId', cert_id]
        ])
        ++deleted
      } catch (err) {
        if (isBoundErr(err)) {
          ++skipped
          continue
        }
        throw err
      }
    }
  }
  return [deleted, skipped]
}
