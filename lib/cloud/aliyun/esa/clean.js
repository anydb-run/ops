import esaSite from '../esaSite.js'
import list, { normalize } from './list.js'

// ESA selects a certificate by name coverage. Never rely on a missing binding flag.
export default async (call, now_ms, domain) => {
  const { SiteId, Status } = await esaSite(call, domain)
  if (Status !== 'active') throw Error('ESA site inactive')
  const name = 'ops-' + domain,
    wildcard = '*.' + domain,
    eligible = ([id, fp, label, status, names, , end]) =>
      id &&
      label === name &&
      status === 'Expired' &&
      end > 0 &&
      end <= now_ms &&
      /^[a-f0-9]{64}$/.test(fp) &&
      names.includes(domain) &&
      names.includes(wildcard) &&
      names.every((host) => host === domain || host === wildcard),
    detail = async (id) => {
      const { SiteId: site, Result } = await call(
        'GetCertificate',
        [
          ['SiteId', SiteId],
          ['Id', id]
        ],
        'POST'
      )
      if (site !== SiteId || Result?.Id !== id)
        throw Error('ESA certificate changed')
      return normalize(Result)
    },
    ready = ([id, fp, label, status, names, start, end]) =>
      ['OK', 'Expiring'].includes(status) &&
      id &&
      label === name &&
      /^[a-f0-9]{64}$/.test(fp) &&
      start > 0 &&
      start <= now_ms &&
      end > now_ms &&
      names.includes(domain) &&
      names.includes(wildcard)
  let current
  const candidates = [],
    limit = 10
  for await (const page of list(call, SiteId)) {
    for (const row of page) {
      if (ready(row)) current = row
      if (candidates.length < limit && eligible(row)) candidates.push(row)
    }
  }
  if (!current || !candidates.length) return
  const replacement = await detail(current[0])
  if (!ready(replacement) || replacement[1] !== current[1]) return
  for (const [id, fp] of candidates) {
    if (id === replacement[0] || fp === replacement[1]) continue
    try {
      const candidate = await detail(id)
      if (!eligible(candidate) || candidate[1] !== fp) continue
      await call(
        'DeleteCertificate',
        [
          ['SiteId', SiteId],
          ['Id', id]
        ],
        'GET'
      )
    } catch {
      console.warn('ESA candidate check or deletion failed')
    }
  }
}
