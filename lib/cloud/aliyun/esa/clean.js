import esaSite from '../esaSite.js'
import list, { normalize } from './list.js'

// ESA selects a certificate by name coverage. Never rely on a missing binding flag.
export default async (call, now_ms, { domain }) => {
  const { SiteId, Status } = await esaSite(call, domain)
  if (Status !== 'active') throw Error('ESA site inactive')
  const name = 'ops-' + domain,
    wildcard = '*.' + domain,
    eligible = ([id, fp, end, , , , label, expired, names]) =>
      id &&
      label === name &&
      expired &&
      end > 0 &&
      end <= now_ms &&
      /^[a-f0-9]{64}$/.test(fp) &&
      names.length &&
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
    ready = ([id, fp, end, , , names, label, , , start]) =>
      id &&
      label === name &&
      /^[a-f0-9]{64}$/.test(fp) &&
      start > 0 &&
      start <= now_ms &&
      end > now_ms &&
      names.includes(domain) &&
      names.includes(wildcard)
  let current,
    old,
    count = 0
  for await (const page of list(call, SiteId)) {
    for (const row of page) {
      ++count
      if (ready(row)) current = row
      if (!old && eligible(row)) old = row
    }
  }
  if (!current || !old || current[0] === old[0] || current[1] === old[1])
    return [0, count]
  const replacement = await detail(current[0]),
    candidate = await detail(old[0])
  if (
    !ready(replacement) ||
    replacement[1] !== current[1] ||
    !eligible(candidate) ||
    candidate[1] !== old[1]
  )
    return [0, count]
  const result = await call(
    'DeleteCertificate',
    [
      ['SiteId', SiteId],
      ['Id', old[0]]
    ],
    'GET'
  )
  if (result.SiteId !== SiteId || result.Id !== old[0])
    throw Error('Unexpected ESA deletion response')
  return [1, count - 1]
}
